import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "@paperclipai/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aceDiscoverOptions, aceSkillbookSchema, aceSkillbookWrites, discoverAceSkillbook, prepareAceTurn, readAceConfig, runAceSkillbook } from "./ace-runtime.js";

const { list, decide, decideReads, instanceRoot, resolveCodexCommand, withManagedAiProbe } = vi.hoisted(() => ({
  list: vi.fn(), decide: vi.fn(), decideReads: vi.fn(), instanceRoot: vi.fn(),
  resolveCodexCommand: vi.fn(), withManagedAiProbe: vi.fn(),
}));
vi.mock("../../home-paths.js", () => ({ resolvePaperclipInstanceRoot: instanceRoot }));
vi.mock("../../vendor/paperclip-runner/index.js", () => ({ resolveCodexCommand }));
vi.mock("../ai-connection-runtime.js", () => ({ withManagedAiProbe }));
vi.mock("../issues.js", () => ({ issueService: () => ({ list }) }));
vi.mock("../authorization.js", () => ({ authorizationService: () => ({ decide, decideReads }), issueReadSqlCondition: vi.fn() }));

const companyId = "10000000-0000-4000-8000-000000000001";
const agentId = "10000000-0000-4000-8000-000000000002";
const routineId = "10000000-0000-4000-8000-000000000003";
const issue = { id: "10000000-0000-4000-8000-000000000004", companyId, identifier: "ACE-1", title: "Reflection",
  description: "Current work", projectId: null, originKind: "routine_execution", originId: routineId };
const agent = { id: agentId, role: "ceo" };
const bundledSelector = fileURLToPath(new URL("../scripts/ace-select.mjs", import.meta.url));
const lunaConnection = {
  provider: "openai", method: "subscription", mode: "shared",
  connectionId: "10000000-0000-4000-8000-000000000005",
  grantId: "10000000-0000-4000-8000-000000000006",
} as const;
let root: string;
let config: { companyId: string; curatorAgentId: string; routineIds: string[]; store: string; selector: string; skillbook: string };

beforeEach(async () => {
  vi.clearAllMocks();
  withManagedAiProbe.mockReset();
  root = await mkdtemp(join(tmpdir(), "paperclip-ace-test-"));
  instanceRoot.mockReturnValue(root);
  config = { companyId, curatorAgentId: agentId, routineIds: [routineId], store: root,
    selector: join(root, "select.mjs"), skillbook: join(root, "skillbook.mjs") };
});
afterEach(async () => { await rm(root, { force: true, recursive: true }); });

describe("host ACE runtime", () => {
  it.each(["claude", "codex"] as const)("prepares lessons and the same Skillbook guidance before the first %s turn", async provider => {
    await writeFile(config.selector, `import { readFileSync } from "node:fs";
      import { join } from "node:path";
import { fileURLToPath } from "node:url";
      const task = JSON.parse(readFileSync(join(process.env.ACE_HOOK_FAKE, "issue.json"), "utf8"));
      if (process.env.PAPERCLIP_API_KEY || task.companyId !== process.env.PAPERCLIP_COMPANY_ID) process.exit(1);
      console.log("ACE lesson for " + task.identifier + " via " + (process.env.ACE_HOOK_FAKE_REAL_HAIKU ? "primary" : "fallback"));`);
    const text = await prepareAceTurn(config, issue, agent, provider);
    expect(text).toContain(`ACE lesson for ACE-1 via ${provider === "codex" ? "fallback" : "primary"}`);
    expect(text).toContain('"command":"discover"');
    expect(await prepareAceTurn(config, { ...issue, companyId: "outside" }, agent, provider)).toBe("");
  });

  it("keeps reflection guidance if the selector cannot produce lessons, and limits it to the routine", async () => {
    const reflection = await prepareAceTurn(config, issue, agent, "codex");
    expect(reflection).toContain("ace_skillbook");
    const regular = await prepareAceTurn(config, { ...issue, originKind: "manual" }, agent, "codex");
    expect(regular).toBe("");
  });

  it("runs Skillbook with the bound company and persistent store, and refuses arbitrary commands or an unrelated caller", async () => {
    await writeFile(config.skillbook, `if (process.env.PAPERCLIP_API_KEY !== "fixture-token") process.exit(2);
      console.log(JSON.stringify({ args: process.argv.slice(2), company: process.env.PAPERCLIP_COMPANY_ID, store: process.env.CEO_ACE_STORE }));`);
    const request = aceSkillbookSchema.parse({ command: "shown", options: { limit: "10" } });
    expect(await runAceSkillbook(config, issue, agentId, "http://127.0.0.1:3101", "fixture-token", request)).toEqual({
      args: ["shown", "--limit=10"], company: companyId, store: root,
    });
    await expect(runAceSkillbook(config, issue, "other-agent", "http://127.0.0.1:3101", "fixture-token", request)).rejects.toThrow("unavailable");
    expect(aceSkillbookSchema.safeParse({ command: "seed" }).success).toBe(false);
    expect(aceSkillbookSchema.safeParse({ command: "discover", options: { store: "/tmp" } }).success).toBe(false);
    expect(aceSkillbookWrites("discover")).toBe(false);
    expect(aceSkillbookWrites("vote")).toBe(true);
  });

  it("discovers readable, unindexed cases using the board participation index", async () => {
    const candidate = { ...issue, identifier: "ACE-2", originKind: "manual", visibility: "open", status: "done" };
    const alreadyIndexed = join(root, companyId, "cases", "indexed");
    await mkdir(alreadyIndexed, { recursive: true });
    await writeFile(join(alreadyIndexed, "case.json"), "{}");
    decide.mockResolvedValue({ allowed: false });
    decideReads.mockResolvedValue([{ allowed: false }, { allowed: true }]);
    list.mockResolvedValue([candidate, { ...candidate, id: "readable", identifier: "ACE-3" }, { ...candidate, id: "indexed" },
      { ...candidate, id: "private", visibility: "private" }, { ...candidate, id: "routine", originKind: "routine_execution" }]);
    const options = aceDiscoverOptions.parse({ board: "yes", limit: "10" });
    expect(await discoverAceSkillbook({} as Db, config, { type: "agent", companyId, agentId, source: "agent_jwt" }, options)).toEqual([
      { id: "readable", identifier: "ACE-3", title: candidate.title, status: "done", projectId: null },
    ]);
    expect(list).toHaveBeenCalledWith(companyId, expect.objectContaining({ listProjection: "index", touchedByUserId: "local-board",
      touchedCandidates: "participation", sortField: "updated", limit: 100 }));
  });
});

describe("bundled ACE selector", () => {
  it("uses the shipped selector for an existing Luna-enabled instance with the standard host hook", async () => {
    const standardHook = join(root, "hook", "ace-select.mjs");
    const filename = join(root, "ace-runtime.json");
    await writeFile(filename, JSON.stringify({ ...config, selector: standardHook, lunaConnection }));
    expect(readAceConfig(companyId)?.selector).toBe(bundledSelector);
    expect(readAceConfig(agentId)).toBeNull();

    await writeFile(filename, JSON.stringify({ ...config, selector: standardHook }));
    expect(readAceConfig(companyId)?.selector).toBe(standardHook);
    await writeFile(filename, JSON.stringify({ ...config, lunaConnection }));
    expect(readAceConfig(companyId)?.selector).toBe(config.selector);
  });

  it.skipIf(process.platform === "win32").each(["codex", "claude", "invalid-ids", "denied"] as const)(
    "delivers lessons through the native %s path",
    async (scenario) => {
      const selectorConfig = { ...config, selector: bundledSelector, lunaConnection };
      const regularIssue = { ...issue, originKind: "manual" };
      const codex = join(root, "codex");
      const claude = join(root, "claude");
      const hook = join(root, "hook");
      await mkdir(hook);
      await writeFile(join(hook, "config.json"), JSON.stringify({ enabled: true, claudeBin: claude, maxRules: 1 }));
      await writeFile(claude, "#!/usr/bin/env node\nconsole.log(JSON.stringify({ is_error: true, result: 'Login required' })); process.exitCode = 1;\n", { mode: 0o700 });
      const selectedId = scenario === "invalid-ids" ? "unknown-rule" : "luna-rule";
      await writeFile(codex, `#!/usr/bin/env node
if (!process.env.CODEX_HOME || !process.argv.includes("gpt-6-luna")) process.exit(1);
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message",
  text: JSON.stringify({ val: [{ id: "${selectedId}", skäl: "Matches the task" }] }) } }));
console.log(JSON.stringify({ type: "turn.completed" }));
`, { mode: 0o700 });
      for (const id of ["local-rule", "luna-rule"]) {
        const ruleDirectory = join(root, companyId, "rules", id);
        await mkdir(ruleDirectory, { recursive: true });
        await writeFile(join(ruleDirectory, "1.json"), JSON.stringify({ id, version: 1, state: "active",
          when: "When work starts", action: "Do the work", roles: ["ceo"], publishedAt: "2026-01-01" }));
      }
      resolveCodexCommand.mockReturnValue(codex);
      const managedAiRuntime = {
        attribution: lunaConnection,
        config: { env: { CODEX_HOME: root } },
      };
      if (scenario === "denied") withManagedAiProbe.mockRejectedValueOnce(new Error("not permitted"));
      if (scenario === "claude") withManagedAiProbe.mockImplementationOnce(async (_db, _input, use) => use(managedAiRuntime));
      const text = await prepareAceTurn(selectorConfig, regularIssue, agent, scenario === "claude" ? "claude" : "codex", {
        db: {} as Db, responsibleUserId: "local-board",
        ...(scenario === "codex" || scenario === "invalid-ids" ? { managedAiRuntime } : {}),
      });
      const local = scenario === "invalid-ids" || scenario === "denied";
      expect(text).toContain(local ? "**local-rule** (v1)" : "**luna-rule** (v1)");
      const log = JSON.parse((await readFile(join(hook, "hook.log"), "utf8")).trim());
      expect(log.selector).toBe(local ? "fallback" : "luna");
      if (scenario === "claude") expect(log.haiku[0].code).toBe(1);
      expect(withManagedAiProbe).toHaveBeenCalledTimes(scenario === "claude" || scenario === "denied" ? 1 : 0);
    },
  );
});
