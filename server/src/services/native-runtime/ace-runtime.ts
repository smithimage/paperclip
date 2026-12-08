import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { logger } from "../../middleware/logger.js";
import { authorizationService, issueReadSqlCondition, type AuthorizationActor } from "../authorization.js";
import { issueService } from "../issues.js";

const absolutePath = z.string().refine(isAbsolute);
const configSchema = z.object({
  companyId: z.uuid(), curatorAgentId: z.uuid(), routineIds: z.array(z.uuid()).min(1),
  store: absolutePath, selector: absolutePath, skillbook: absolutePath,
}).strict();
type AceConfig = z.infer<typeof configSchema>;
type AceIssue = { id: string; companyId: string; identifier: string | null; title: string; description: string | null;
  projectId: string | null; originKind: string; originId: string | null };

export function readAceConfig(companyId: string): AceConfig | null {
  try {
    const config = configSchema.parse(JSON.parse(readFileSync(join(resolvePaperclipInstanceRoot(), "ace-runtime.json"), "utf8")));
    return config.companyId === companyId ? config : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") logger.warn("Invalid ACE runtime configuration");
    return null;
  }
}

export function isAceRoutine(config: AceConfig | null, agentId: string, issue: Pick<AceIssue, "companyId" | "originKind" | "originId">) {
  return !!config && config.companyId === issue.companyId && config.curatorAgentId === agentId
    && issue.originKind === "routine_execution" && config.routineIds.includes(issue.originId ?? "");
}

const CAPTURE_BYTES = 64 * 1024;
function runAceScript(script: string, args: string[], input: string, environment: NodeJS.ProcessEnv, timeout: number) {
  return new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: homedir(), ...environment },
      windowsHide: true,
    });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("ACE command timed out")); }, timeout);
    const collect = (stream: NodeJS.ReadableStream) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      stream.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= CAPTURE_BYTES) chunks.push(chunk);
        else { child.kill("SIGKILL"); reject(new Error("ACE command output exceeded its limit")); }
      });
      return () => Buffer.concat(chunks).toString("utf8");
    };
    const stdout = collect(child.stdout), stderr = collect(child.stderr);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => { clearTimeout(timer); resolve({ stdout: stdout(), stderr: stderr(), code }); });
    child.stdin.on("error", () => { /* Close reports an early child exit. */ });
    child.stdin.end(input);
  });
}

export const ACE_REFLECTION_GUIDANCE = [
  "Run this ACE routine through the Paperclip ace_skillbook tool. It runs Skillbook on the trusted host with this run's company, agent, and task identity and the persistent company store.",
  'Translate each Skillbook CLI invocation in the task and its assigned skill into tool arguments. For example, `skillbook shown --limit 10` is {"command":"shown","options":{"limit":"10"}}, and `skillbook discover --board yes --limit 10` is {"command":"discover","options":{"board":"yes","limit":"10"}}. Use the `input` object for commands that read JSON from stdin.',
  "Use these tool results for the reflection. The provider shell does not need Paperclip credentials or a path to the host store.",
].join("\n");

export async function prepareAceTurn(config: AceConfig, issue: AceIssue, agent: { id: string; role: string }, provider: "claude" | "codex") {
  if (issue.companyId !== config.companyId) return "";
  let temporary: string | undefined;
  let lessons = "";
  try {
    temporary = await mkdtemp(join(tmpdir(), "paperclip-ace-"));
    const contextFiles = temporary;
    await Promise.all([
      writeFile(join(contextFiles, "issue.json"), JSON.stringify({ ...issue, description: issue.description?.slice(0, 6000) ?? null }), { mode: 0o600 }),
      writeFile(join(contextFiles, "agent.json"), JSON.stringify({ ...agent, companyId: issue.companyId }), { mode: 0o600 }),
    ]);
    // The existing selector's file reader supplies this run's verified context.
    // Codex uses the same cached or deterministic selection even if Claude is exhausted.
    const result = await runAceScript(config.selector, [], "{}", {
      ACE_HOOK_DIR: join(config.store, "hook"), CEO_ACE_STORE: config.store, ACE_HOOK_FAKE: contextFiles,
      ...(provider === "claude" ? { ACE_HOOK_FAKE_REAL_HAIKU: "1" } : {}),
      PAPERCLIP_COMPANY_ID: issue.companyId, PAPERCLIP_TASK_ID: issue.id, PAPERCLIP_AGENT_ID: agent.id,
    }, 24_000);
    if (result.code === 0) lessons = result.stdout.trim().slice(0, 16_000);
    else logger.warn({ issueId: issue.id, exitCode: result.code }, "ACE lesson selector failed");
  } catch {
    logger.warn({ issueId: issue.id }, "ACE lesson selector unavailable");
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
  }
  return [lessons, isAceRoutine(config, agent.id, issue) ? ACE_REFLECTION_GUIDANCE : ""].filter(Boolean).join("\n\n");
}

const readCommands = ["shown", "discover", "pending", "taxonomy", "find-cases", "search", "proposals", "evidence", "stats"] as const;
const mutationCommands = ["track", "vote", "defer", "complete", "index-case", "missed", "propose", "publish", "prune"] as const;
const optionNames = ["workflow", "role", "query", "limit", "id", "version", "issue", "vote", "evidence", "reason", "cap",
  "grace-days", "min-shown", "board", "proposal", "project", "subject", "deliverable", "outcome"] as const;
export const ACE_SKILLBOOK = "ace_skillbook";
export const aceSkillbookSchema = z.object({
  command: z.enum([...readCommands, ...mutationCommands]),
  options: z.partialRecord(z.enum(optionNames), z.string().max(8000)).optional(),
  input: z.record(z.string(), z.unknown()).optional(),
}).strict();
export const ACE_SKILLBOOK_DEFINITION = { name: ACE_SKILLBOOK,
  description: "Run an ACE Skillbook command for this CEO routine against the persistent company Skillbook. Map CLI flags to options; use input for commands that take JSON on stdin.",
  inputSchema: z.toJSONSchema(aceSkillbookSchema) };
export function aceSkillbookWrites(command: z.infer<typeof aceSkillbookSchema>["command"]) {
  return !(readCommands as readonly string[]).includes(command);
}

export const aceDiscoverOptions = z.object({
  board: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(20).default(10),
  project: z.union([z.literal(""), z.uuid()]).optional(),
});

export async function discoverAceSkillbook(db: Db, config: AceConfig, actor: AuthorizationActor,
  options: z.infer<typeof aceDiscoverOptions>) {
  const { companyId } = config;
  const access = authorizationService(db);
  // Discovery needs the issue index only. The full HTTP list also loads run and
  // interruption details, and its general board-touched filter is unbounded here.
  const [canReadCompany, readCondition] = await Promise.all([
    access.decide({ actor, action: "company_scope:read", resource: { type: "company", companyId } }),
    issueReadSqlCondition(db, actor),
  ]);
  const rows = await issueService(db).list(companyId, {
    listProjection: "index", readCondition, projectId: options.project || undefined,
    status: options.board ? "done,in_review,blocked,in_progress,todo" : "done,in_review",
    ...(options.board ? { touchedByUserId: "local-board", touchedCandidates: "participation" as const } : {}),
    updatedSince: new Date(Date.now() - 28 * 86_400_000).toISOString(),
    sortField: "updated", sortDir: "desc", limit: 100,
  });
  const eligible = rows.filter(row => row.companyId === companyId && row.visibility === "open"
    && row.originKind !== "routine_execution" && !existsSync(join(config.store, companyId, "cases", row.id, "case.json")));
  const decisions = canReadCompany.allowed ? null : await access.decideReads(actor, eligible.map(row => ({
    type: "issue", companyId, issueId: row.id, projectId: row.projectId, parentIssueId: row.parentId,
    assigneeAgentId: row.assigneeAgentId, assigneeUserId: row.assigneeUserId, status: row.status,
  })));
  const readable = decisions ? eligible.filter((_row, index) => decisions[index]?.allowed) : eligible;
  return readable.slice(0, options.limit).map(({ id, identifier, title, status, projectId }) => ({ id, identifier, title, status, projectId }));
}

export async function runAceSkillbook(config: AceConfig, issue: Pick<AceIssue, "id" | "companyId" | "originKind" | "originId">,
  agentId: string, apiUrl: string, token: string, request: z.infer<typeof aceSkillbookSchema>) {
  if (!isAceRoutine(config, agentId, issue)) throw new Error("ACE Skillbook is unavailable to this task");
  const input = JSON.stringify(request.input ?? {});
  if (Buffer.byteLength(input) > CAPTURE_BYTES) throw new Error("ACE input exceeded its limit");
  const args = [request.command, ...Object.entries(request.options ?? {}).map(([key, value]) => `--${key}=${value}`)];
  const result = await runAceScript(config.skillbook, args, input, {
    CEO_ACE_STORE: config.store, PAPERCLIP_COMPANY_ID: issue.companyId, PAPERCLIP_TASK_ID: issue.id,
    PAPERCLIP_AGENT_ID: agentId, PAPERCLIP_API_URL: apiUrl, PAPERCLIP_API_KEY: token,
  }, 24_000);
  if (result.code !== 0) throw new Error(result.stderr.replaceAll(token, "[redacted]").trim().slice(-600) || "ACE Skillbook command failed");
  if (result.stdout.includes(token)) throw new Error("ACE Skillbook returned protected data");
  return JSON.parse(result.stdout) as unknown;
}
