import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { aceSkillbookSchema, aceSkillbookWrites, prepareAceTurn, runAceSkillbook } from "./ace-runtime.js";

const companyId = "10000000-0000-4000-8000-000000000001";
const agentId = "10000000-0000-4000-8000-000000000002";
const routineId = "10000000-0000-4000-8000-000000000003";
const issue = { id: "10000000-0000-4000-8000-000000000004", companyId, identifier: "ACE-1", title: "Reflection",
  description: "Current work", projectId: null, originKind: "routine_execution", originId: routineId };
const agent = { id: agentId, role: "ceo" };
let root: string;
let config: { companyId: string; curatorAgentId: string; routineIds: string[]; store: string; selector: string; skillbook: string };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "paperclip-ace-test-"));
  config = { companyId, curatorAgentId: agentId, routineIds: [routineId], store: root,
    selector: join(root, "select.mjs"), skillbook: join(root, "skillbook.mjs") };
});
afterEach(async () => { await rm(root, { force: true, recursive: true }); });

describe("host ACE runtime", () => {
  it.each(["claude", "codex"] as const)("prepares lessons and the same Skillbook guidance before the first %s turn", async provider => {
    await writeFile(config.selector, `import { readFileSync } from "node:fs";
      import { join } from "node:path";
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

  it("runs discover with the bound company and persistent store, and refuses arbitrary commands or an unrelated caller", async () => {
    await writeFile(config.skillbook, `if (process.env.PAPERCLIP_API_KEY !== "fixture-token") process.exit(2);
      console.log(JSON.stringify({ args: process.argv.slice(2), company: process.env.PAPERCLIP_COMPANY_ID, store: process.env.CEO_ACE_STORE }));`);
    const request = aceSkillbookSchema.parse({ command: "discover", options: { board: "yes", limit: "10" } });
    expect(await runAceSkillbook(config, issue, agentId, "http://127.0.0.1:3101", "fixture-token", request)).toEqual({
      args: ["discover", "--board=yes", "--limit=10"], company: companyId, store: root,
    });
    await expect(runAceSkillbook(config, issue, "other-agent", "http://127.0.0.1:3101", "fixture-token", request)).rejects.toThrow("unavailable");
    expect(aceSkillbookSchema.safeParse({ command: "seed" }).success).toBe(false);
    expect(aceSkillbookSchema.safeParse({ command: "discover", options: { store: "/tmp" } }).success).toBe(false);
    expect(aceSkillbookWrites("discover")).toBe(false);
    expect(aceSkillbookWrites("vote")).toBe(true);
  });
});
