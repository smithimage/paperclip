import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { activityLog, agentWakeupRequests, agents, aiConnectionPools, aiConnectionTaskPins, issueRecoveryActions, authUsers, closeRegisteredClients, companies, companyMemberships, createDb, heartbeatRunEvents, heartbeatRuns, issues, plugins } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db/test-embedded-postgres";
import type { AiConnectionPoolMember, AiConnectionRouterRequest } from "@paperclipai/shared";
import { classifyClaudeTerminalSessionFailure } from "@paperclipai/adapter-claude-local/server";
import { createIsolatedTestHome } from "./helpers/isolated-test-home.js";
import { AiConnectionPoolExhausted, aiConnectionRouterService, legacyRunnerFailoverNote } from "../services/ai-connection-router.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { heartbeatService } from "../services/heartbeat.js";
import { requestProviderLimitResumeRetry } from "../services/native-runtime/provider-limit-resume.js";
import { createPoolFailover } from "../services/heartbeat/pool-failover.js";
import { getServerAdapter, registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { waitForPendingRunFailureReports } from "../services/run-failure-report.js";
import { acpxProviderFailure } from "../../../packages/paperclip-runner/src/drivers/acpx/provider-failure.js";
import { routeOrderedFailover } from "../../../packages/plugins/examples/plugin-ai-connection-failover-router/src/policy.js";
import manifest from "../../../packages/plugins/examples/plugin-ai-connection-failover-router/src/manifest.js";

// The pool's policy is the ordered failover plugin's own policy function. The
// accounts are subscription sign-ins. The adapter is a fake: no provider is
// called and no live quota is used.
const HOUR_MS = 60 * 60_000;
let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
const externalTestDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL?.trim();
let db: ReturnType<typeof createDb>;
let isolatedHome: ReturnType<typeof createIsolatedTestHome>;
/** Pool order: the Claude subscription first, then the ChatGPT subscription. */
let claude: AiConnectionPoolMember, codex: AiConnectionPoolMember;
/** A subscription only bob may use. */
let bobsCodex: AiConnectionPoolMember;
/** A paid Claude API key: the last resort after a Claude subscription. */
let claudeApiKey: AiConnectionPoolMember;
const companyId = randomUUID(), pluginId = randomUUID();
const routeCalls: AiConnectionRouterRequest[] = [];
const worker = {
  isRunning: () => true,
  call: async (_id: string, method: string, params: AiConnectionRouterRequest) => {
    if (method !== "routeAiConnection") throw new Error(`Unexpected worker method ${method}`);
    routeCalls.push(params);
    return routeOrderedFailover(params);
  },
} as unknown as PluginWorkerManager;
const service = () => aiConnectionRouterService(db, worker);
const makePool = (config: { failover?: boolean; members?: AiConnectionPoolMember[] } = {}) => service().save(manifest.id, { companyId,
  config: { name: randomUUID(), enabled: true, mode: "round_robin", thresholdPercent: 90, members: [claude, codex], failover: true, ...config } }, "alice");

/** A Paperclip Runner agent by default: each pool member then chooses its own harness. */
async function makeAgent(name: string, poolId?: string, adapter: { adapterType: string; adapterConfig: Record<string, unknown> } = {
  adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-5", cwd: isolatedHome.home } }) {
  const [agent] = await db.insert(agents).values({ companyId, name, status: "idle", ...adapter,
    runtimeConfig: { ...(poolId ? { aiConnection: { mode: "router", connectionId: poolId } } : {}), heartbeat: { enabled: false, wakeOnDemand: true } } }).returning();
  return agent!;
}
const resolveFor = (agentId: string, poolId: string, taskKey: string, extra: { userId?: string } = {}) =>
  service().resolve({ companyId, poolId, agentId, userId: "alice", adapterType: "paperclip_runner", taskKey, ...extra });

/** A finished run of the agent on one member's account, as the heartbeat records it. */
async function recordRun(agentId: string, member: AiConnectionPoolMember, outcome: Partial<typeof heartbeatRuns.$inferInsert>) {
  const finishedAt = new Date(Date.now() - 60_000);
  const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "assignment", triggerDetail: "system",
    status: "failed", startedAt: new Date(finishedAt.getTime() - 60_000), finishedAt,
    contextSnapshot: { aiConnection: { grantId: member.binding.grantId, connectionId: member.binding.connectionId } }, ...outcome }).returning();
  return run!;
}
/** The existing provider_quota classification, with the reset the adapter parsed. */
const usageLimit = (agentId: string, member: AiConnectionPoolMember, resetAt: Date | null) => recordRun(agentId, member, {
  errorCode: "provider_quota", error: "You've hit your usage limit.",
  resultJson: { errorFamily: "provider_quota", ...(resetAt ? { retryNotBefore: resetAt.toISOString(), providerQuotaRetryNotBefore: resetAt.toISOString() } : {}) } });
const endLimit = (runId: string) => db.update(heartbeatRuns).set({ resultJson: { errorFamily: "provider_quota",
  retryNotBefore: new Date(Date.now() - 1000).toISOString() } }).where(eq(heartbeatRuns.id, runId));
const moves = (agentId: string) => db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.agentId, agentId),
  inArray(activityLog.action, ["ai_connection.pool_failover", "ai_connection.pool_failback"]))).orderBy(activityLog.createdAt);

beforeAll(async () => {
  isolatedHome = createIsolatedTestHome();
  vi.stubEnv("PAPERCLIP_HOME", isolatedHome.home); vi.stubEnv("PAPERCLIP_INSTANCE_ID", "pool-failover");
  if (externalTestDatabaseUrl) db = createDb(externalTestDatabaseUrl);
  else { database = await startEmbeddedPostgresTestDatabase("paperclip-pool-failover-db-"); db = createDb(database.connectionString); }
  await db.insert(companies).values({ id: companyId, name: "Pool failover", issuePrefix: "PFO" });
  await db.insert(authUsers).values(["alice", "bob"].map(id => ({ id, name: id, email: `${id}@failover.example.test`, createdAt: new Date(), updatedAt: new Date() }))).onConflictDoNothing();
  await db.insert(companyMemberships).values(["alice", "bob"].map(principalId => ({ companyId, principalId, principalType: "user", status: "active", membershipRole: "member" })));
  await db.insert(plugins).values({ id: pluginId, pluginKey: manifest.id, packageName: "@paperclipai/plugin-ai-connection-failover-router", version: manifest.version, manifestJson: manifest, status: "ready" });
  const accounts = aiConnectionService(db);
  const subscription = async (owner: string, provider: "anthropic" | "openai", name: string): Promise<AiConnectionPoolMember> => {
    const saved = await accounts.save(companyId, owner, { provider, method: "subscription", ownership: "personal", name, loginSessionId: "fixture", agentIds: [], allAgents: true }, `fixture-${name}`);
    return { id: randomUUID(), binding: { mode: "delegated", provider, method: "subscription", ...saved },
      profile: provider === "openai" ? { provider: "codex", model: "gpt-5.6-sol" } : { provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-5" } };
  };
  claude = await subscription("alice", "anthropic", "Claude Max");
  codex = await subscription("alice", "openai", "ChatGPT Pro");
  bobsCodex = await subscription("bob", "openai", "Bob ChatGPT");
  const apiKey = await accounts.save(companyId, "alice", { provider: "anthropic", method: "api_key", ownership: "personal", name: "Claude API", apiKey: "fixture", agentIds: [], allAgents: true }, "fixture-claude-api");
  claudeApiKey = { id: randomUUID(), binding: { mode: "delegated", provider: "anthropic", method: "api_key", ...apiKey }, profile: { provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-5" } };
  await instanceSettingsService(db).updateExperimental({ enableAiConnectionRouters: true, enableWorktreeRunExecution: true });
}, 90_000);

afterAll(async () => {
  await waitForPendingRunFailureReports();
  if (externalTestDatabaseUrl) await closeRegisteredClients(externalTestDatabaseUrl);
  await db?.$client.end();
  await database?.cleanup(); vi.unstubAllEnvs(); isolatedHome?.cleanup();
});

describe("AI connection pool failover: account selection", () => {
  it("is off unless the pool opts in: a started task waits on its account", async () => {
    const pool = await makePool({ failover: false });
    expect(pool.failover).toBe(false);
    const agent = await makeAgent("Opt-in");
    expect((await resolveFor(agent.id, pool.id, "task")).memberId).toBe(claude.id);
    await usageLimit(agent.id, claude, new Date(Date.now() + 5 * HOUR_MS));
    const again = await resolveFor(agent.id, pool.id, "task");
    expect(again.memberId).toBe(claude.id);
    expect(again.failover).toBeUndefined();
    expect(await moves(agent.id)).toEqual([]);
  });

  it("moves a started task to the next account on a provider usage limit, then back after the reset", async () => {
    const pool = await makePool();
    const agent = await makeAgent("Round trip");
    const [issue] = await db.insert(issues).values({ companyId, title: "Round trip", status: "todo", assigneeAgentId: agent.id, responsibleUserId: "alice", createdByUserId: "alice" }).returning();
    const resolveTask = () => service().resolve({ companyId, poolId: pool.id, agentId: agent.id, userId: "alice", adapterType: "paperclip_runner", taskKey: issue!.id, issueId: issue!.id });
    expect((await resolveTask()).memberId).toBe(claude.id);

    const resetAt = new Date(Date.now() + 5 * HOUR_MS);
    const limited = await usageLimit(agent.id, claude, resetAt);
    routeCalls.length = 0;
    const moved = await resolveTask();
    expect(moved).toMatchObject({ memberId: codex.id, binding: { provider: "openai", method: "subscription" }, runtimeConfig: { provider: "codex" },
      transition: { kind: "failover", fromMemberId: claude.id, toMemberId: codex.id, fromProvider: "anthropic", toProvider: "openai" },
      failover: { homeMemberId: claude.id, fromMemberId: claude.id, resetAt: resetAt.toISOString(), resetReported: true, sourceRunId: limited.id } });
    // The host removed the limited account before it asked the router.
    expect(routeCalls.at(-1)).toMatchObject({ failover: { kind: "failover", homeMemberId: claude.id, fromMemberId: claude.id } });
    expect(routeCalls.at(-1)!.candidates.map(candidate => candidate.member.id)).toEqual([codex.id]);
    expect(routeCalls.at(-1)!.pinnedMemberId).toBeUndefined();

    // Sticky: later runs stay on the fallback while the first account is limited, and do not move again.
    const sticky = await resolveTask();
    expect(sticky).toMatchObject({ memberId: codex.id, failover: { homeMemberId: claude.id } });
    expect(sticky.transition).toBeUndefined();

    await endLimit(limited.id);
    const returned = await resolveTask();
    expect(returned).toMatchObject({ memberId: claude.id, transition: { kind: "failback", fromMemberId: codex.id, toMemberId: claude.id } });
    expect(returned.failover).toBeUndefined();
    const home = await resolveTask();
    expect(home.memberId).toBe(claude.id);
    expect(home.transition).toBeUndefined();

    const [pin] = await db.select().from(aiConnectionTaskPins).where(and(eq(aiConnectionTaskPins.poolId, pool.id), eq(aiConnectionTaskPins.agentId, agent.id)));
    expect(pin!.selection).toMatchObject({ memberId: claude.id });
    expect(pin!.selection).not.toHaveProperty("transition");
    // One audit event per move, on the task itself.
    expect((await moves(agent.id)).map(row => ({ action: row.action, entityType: row.entityType, entityId: row.entityId, details: row.details }))).toEqual([
      { action: "ai_connection.pool_failover", entityType: "issue", entityId: issue!.id, details: expect.objectContaining({ poolId: pool.id, reason: "provider_quota",
        fromMemberId: claude.id, toMemberId: codex.id, fromProvider: "anthropic", toProvider: "openai", resetAt: resetAt.toISOString(), sourceRunId: limited.id }) },
      { action: "ai_connection.pool_failback", entityType: "issue", entityId: issue!.id, details: expect.objectContaining({ poolId: pool.id, reason: "provider_limit_reset",
        fromMemberId: codex.id, toMemberId: claude.id }) },
    ]);
  });

  it.each([
    { status: 200, expected: "claude-fable-5-2" },
    { status: 404, expected: "claude-sonnet-5" },
  ])("selects $expected after the fallback account's model lookup returns $status", async ({ status, expected }) => {
    const pool = await makePool({ members: [claude, claudeApiKey, codex] });
    const agent = await makeAgent("Prefers Fable", pool.id, {
      adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "claude", model: "claude-fable-5-2" },
    });
    const lookup = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status }));
    try {
      expect(await resolveFor(agent.id, pool.id, "task")).toMatchObject({ memberId: claude.id, runtimeConfig: { model: claude.profile.model } });
      expect(lookup).not.toHaveBeenCalled();
      const limited = await usageLimit(agent.id, claude, new Date(Date.now() + HOUR_MS));

      expect(await resolveFor(agent.id, pool.id, "task")).toMatchObject({
        memberId: claudeApiKey.id, runtimeConfig: { model: expected }, transition: { kind: "failover" },
      });
      expect(lookup).toHaveBeenCalledExactlyOnceWith("https://api.anthropic.com/v1/models/claude-fable-5-2", expect.objectContaining({
        headers: { "x-api-key": "fixture-claude-api", "anthropic-version": "2023-06-01" },
        redirect: "error",
      }));
      expect(await resolveFor(agent.id, pool.id, "task")).toMatchObject({ memberId: claudeApiKey.id, runtimeConfig: { model: expected } });
      expect(lookup).toHaveBeenCalledTimes(1);

      await endLimit(limited.id);
      expect(await resolveFor(agent.id, pool.id, "task")).toMatchObject({
        memberId: claude.id, runtimeConfig: { model: claude.profile.model }, transition: { kind: "failback" },
      });
    } finally { lookup.mockRestore(); }
  });

  it.each(["startup", "turn"] as const)("moves past the Claude API key to Codex when its credits run out during %s", async (phase) => {
    const pool = await makePool({ members: [claude, claudeApiKey, codex] });
    const agent = await makeAgent("Three-account failover", pool.id);
    const resolveTask = () => resolveFor(agent.id, pool.id, "task");
    expect((await resolveTask()).memberId).toBe(claude.id);
    await usageLimit(agent.id, claude, new Date(Date.now() + HOUR_MS));
    const apiSelection = await resolveTask();
    expect(apiSelection.memberId).toBe(claudeApiKey.id);

    const providerFailure = phase === "startup"
      ? acpxProviderFailure({ code: -32603, message: "Internal error", data: {
        details: "API error: 400 Your credit balance is too low to access the Anthropic API.",
      } }, "claude", phase)
      : acpxProviderFailure(new Error("ACP agent reported a terminal limit failure."), "claude", phase, {}, true,
        { category: "limit", title: "Credit balance is too low" });
    const failed = await recordRun(agent.id, claudeApiKey, {
      responsibleUserId: "alice",
      errorCode: phase === "startup" ? "provider_session_open_rejected" : "native_provider_terminal_failed",
      contextSnapshot: { aiRouterSelection: apiSelection, aiConnection: claudeApiKey.binding },
      resultJson: { providerFailure },
    });
    const failover = createPoolFailover(db, { pluginWorkerManager: worker,
      scheduleBoundedRetryForRun: async () => ({ outcome: "not_scheduled" }), appendRunEvent: async () => undefined });
    expect(await failover.outlookForRun(failed, agent)).toMatchObject({ available: true });
    expect(await resolveTask()).toMatchObject({
      memberId: codex.id, binding: { provider: "openai" }, runtimeConfig: { provider: "codex", model: codex.profile.model },
      transition: { kind: "failover", fromMemberId: claudeApiKey.id, toMemberId: codex.id },
      failover: { homeMemberId: claude.id },
    });
    expect((await resolveTask()).memberId).toBe(codex.id);
  });

  it("lets a task model override take priority over the agent model on fallback", async () => {
    const pool = await makePool({ members: [claude, claudeApiKey] });
    const agent = await makeAgent("Task chooses Opus", pool.id, {
      adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "claude", model: "claude-fable-5-2" },
    });
    await resolveFor(agent.id, pool.id, "task");
    await usageLimit(agent.id, claude, new Date(Date.now() + HOUR_MS));
    const lookup = vi.spyOn(globalThis, "fetch");
    try {
      expect(await service().resolve({ companyId, poolId: pool.id, agentId: agent.id, userId: "alice",
        adapterType: "paperclip_runner", taskKey: "task", overrides: { model: "claude-opus-5-5" },
      })).toMatchObject({ memberId: claudeApiKey.id, runtimeConfig: { model: "claude-opus-5-5" }, transition: { kind: "failover" } });
      expect(lookup).not.toHaveBeenCalled();
    } finally { lookup.mockRestore(); }
  });

  it("is bidirectional: the order of the pool decides the direction, not the provider", async () => {
    const pool = await makePool({ members: [codex, claude] });
    const agent = await makeAgent("Codex first");
    expect((await resolveFor(agent.id, pool.id, "task")).memberId).toBe(codex.id);
    await usageLimit(agent.id, codex, new Date(Date.now() + 2 * HOUR_MS));
    expect(await resolveFor(agent.id, pool.id, "task")).toMatchObject({ memberId: claude.id, runtimeConfig: { provider: "acpx", acpxAgent: "claude" },
      transition: { kind: "failover", fromProvider: "openai", toProvider: "anthropic" } });
  });

  it("fails over between providers on Paperclip Runner only: a legacy runner keeps its own provider and says why", async () => {
    const pool = await makePool();
    const runner = await makeAgent("Runner across providers");
    const onRunner = await resolveFor(runner.id, pool.id, "task");
    expect(onRunner.notes).toEqual([]);
    await usageLimit(runner.id, claude, new Date(Date.now() + 2 * HOUR_MS));
    expect(await resolveFor(runner.id, pool.id, "task")).toMatchObject({ memberId: codex.id, notes: [],
      transition: { kind: "failover", fromProvider: "anthropic", toProvider: "openai" } });

    const legacy = await makeAgent("Legacy Claude", pool.id, { adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-5" } });
    const asLegacy = (taskKey: string) => service().resolve({ companyId, poolId: pool.id, agentId: legacy.id, userId: "alice", adapterType: "claude_local", taskKey });
    const first = await asLegacy("task");
    expect(first.memberId).toBe(claude.id);
    expect(first.notes).toEqual([legacyRunnerFailoverNote(1)]);
    const limited = await usageLimit(legacy.id, claude, new Date(Date.now() + 2 * HOUR_MS));
    // The ChatGPT account is not offered to the Claude harness, so the task waits for the reset.
    await expect(asLegacy("task")).rejects.toMatchObject({ code: "ai_connection_pool_exhausted" });
    expect(await moves(legacy.id)).toEqual([]);
    await endLimit(limited.id);
    expect((await asLegacy("task")).memberId).toBe(claude.id);
  });

  it.each([
    ["an authentication failure", { errorCode: "claude_auth_required", error: "Please run /login", resultJson: {} }],
    ["a content refusal", { errorCode: "adapter_failed", error: "The model refused this request.", resultJson: { errorFamily: "model_refusal" } }],
    ["an ordinary transient failure", { errorCode: "adapter_failed", error: "503 upstream overloaded", resultJson: { errorFamily: "transient_upstream", retryNotBefore: new Date(Date.now() + HOUR_MS).toISOString() } }],
  ])("does not move a task after %s", async (_name, outcome) => {
    const pool = await makePool();
    const agent = await makeAgent("Not a quota failure");
    expect((await resolveFor(agent.id, pool.id, "task")).memberId).toBe(claude.id);
    await recordRun(agent.id, claude, outcome);
    const again = await resolveFor(agent.id, pool.id, "task");
    expect(again.memberId).toBe(claude.id);
    expect(again.transition).toBeUndefined();
    expect(await moves(agent.id)).toEqual([]);
  });

  it("stops moving once a later run succeeded on the limited account", async () => {
    const pool = await makePool();
    const agent = await makeAgent("Recovered early");
    await resolveFor(agent.id, pool.id, "task");
    await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, invocationSource: "assignment", triggerDetail: "system", status: "failed",
      startedAt: new Date(Date.now() - 10 * 60_000), finishedAt: new Date(Date.now() - 9 * 60_000), errorCode: "provider_quota",
      resultJson: { errorFamily: "provider_quota", retryNotBefore: new Date(Date.now() + HOUR_MS).toISOString() },
      contextSnapshot: { aiConnection: { grantId: claude.binding.grantId } } });
    await recordRun(agent.id, claude, { status: "succeeded" });
    expect((await resolveFor(agent.id, pool.id, "task")).memberId).toBe(claude.id);
  });

  it("waits for the earliest reset when every account is out of usage", async () => {
    const pool = await makePool();
    const agent = await makeAgent("All exhausted");
    await resolveFor(agent.id, pool.id, "task");
    const claudeReset = new Date(Date.now() + 5 * HOUR_MS), codexReset = new Date(Date.now() + 2 * HOUR_MS);
    await usageLimit(agent.id, claude, claudeReset);
    expect((await resolveFor(agent.id, pool.id, "task")).memberId).toBe(codex.id);
    const codexLimited = await usageLimit(agent.id, codex, codexReset);
    const exhausted = await resolveFor(agent.id, pool.id, "task").catch((error: unknown) => error);
    expect(exhausted).toBeInstanceOf(AiConnectionPoolExhausted);
    expect((exhausted as AiConnectionPoolExhausted).retryAt).toBe(codexReset.toISOString());
    // A new task of the same agent waits too: it has no account to start on.
    await expect(resolveFor(agent.id, pool.id, "another task")).rejects.toMatchObject({ code: "ai_connection_pool_exhausted", retryAt: codexReset.toISOString() });
    // The fallback resets first, so the task continues there; it returns to Claude only after Claude's reset.
    await endLimit(codexLimited.id);
    const resumed = await resolveFor(agent.id, pool.id, "task");
    expect(resumed).toMatchObject({ memberId: codex.id, failover: { homeMemberId: claude.id } });
    expect(resumed.transition).toBeUndefined();
  });

  it("starts a new task on the next account while the first one is known to be out of usage", async () => {
    const pool = await makePool();
    const agent = await makeAgent("New task");
    await usageLimit(agent.id, claude, new Date(Date.now() + HOUR_MS));
    const selected = await resolveFor(agent.id, pool.id, "fresh task");
    expect(selected.memberId).toBe(codex.id);
    // It started there, so there is nothing to return from.
    expect(selected.failover).toBeUndefined();
  });

  it("waits for a reset when the provider reported none: the default cooldown is the probe interval", async () => {
    const pool = await makePool();
    const agent = await makeAgent("Unknown reset");
    await resolveFor(agent.id, pool.id, "task");
    const limited = await usageLimit(agent.id, claude, null);
    const moved = await resolveFor(agent.id, pool.id, "task");
    expect(moved).toMatchObject({ memberId: codex.id, failover: { resetReported: false } });
    const estimated = Date.parse(moved.failover!.resetAt) - limited.finishedAt!.getTime();
    expect(estimated).toBe(HOUR_MS);
  });

  it("never moves a task to an account its responsible user may not use", async () => {
    // A pool whose second account only bob may use, as after a narrowed grant.
    const pool = await makePool();
    await db.update(aiConnectionPools).set({ config: { ...pool, members: [claude, bobsCodex] } }).where(eq(aiConnectionPools.id, pool.id));
    const agent = await makeAgent("Permission boundary");
    // Alice is responsible for this task.
    expect((await resolveFor(agent.id, pool.id, "task")).memberId).toBe(claude.id);
    const resetAt = new Date(Date.now() + 3 * HOUR_MS);
    await usageLimit(agent.id, claude, resetAt);
    // Bob's personal subscription is not hers to borrow: the task waits for Claude's reset.
    await expect(resolveFor(agent.id, pool.id, "task")).rejects.toMatchObject({ code: "ai_connection_pool_exhausted", retryAt: resetAt.toISOString() });
    expect(routeCalls.every(call => call.candidates.every(candidate => candidate.member.id !== bobsCodex.id))).toBe(true);
    expect(await moves(agent.id)).toEqual([]);
    const [pin] = await db.select().from(aiConnectionTaskPins).where(and(eq(aiConnectionTaskPins.poolId, pool.id), eq(aiConnectionTaskPins.agentId, agent.id)));
    expect(pin!.selection.memberId).toBe(claude.id);
  });

  it("reports whether a limited run can continue on another account", async () => {
    const pool = await makePool();
    const agent = await makeAgent("Outlook");
    const selection = await resolveFor(agent.id, pool.id, "task");
    const outlook = (now?: Date) => service().failoverOutlook({ companyId, agentId: agent.id, userId: "alice", adapterType: "paperclip_runner",
      contextSnapshot: { aiRouterSelection: selection }, now });
    // No host evidence for the run's own account: failover does not apply.
    expect(await outlook()).toBeNull();
    const claudeReset = new Date(Date.now() + 5 * HOUR_MS), codexReset = new Date(Date.now() + 2 * HOUR_MS);
    await usageLimit(agent.id, claude, claudeReset);
    expect(await outlook()).toEqual({ poolId: pool.id, available: true, nextResetAt: claudeReset });
    await usageLimit(agent.id, codex, codexReset);
    expect(await outlook()).toEqual({ poolId: pool.id, available: false, nextResetAt: codexReset });
    const off = await makePool({ failover: false });
    expect(await service().failoverOutlook({ companyId, agentId: agent.id, userId: "alice", adapterType: "paperclip_runner",
      contextSnapshot: { aiRouterSelection: { ...selection, poolId: off.id } } })).toBeNull();
  });
});

describe("AI connection pool failover: a task's runs", () => {
  // A legacy Claude agent can use Anthropic accounts only, so this chain is a
  // Claude subscription first and a paid Claude API key last. The run lifecycle
  // under test is the same for every pool; the Runner test below crosses providers.
  const claudeLocal = () => ({ adapterType: "claude_local", adapterConfig: { cwd: isolatedHome.home, engine: "cli" } });
  const accountOf = async (runId: string) => {
    const [run] = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    return (run?.contextSnapshot as { aiConnection?: { grantId?: string } } | null)?.aiConnection?.grantId ?? null;
  };
  const quotaFailure = (resetAt: Date) => ({
    exitCode: 1, signal: null, timedOut: false, errorCode: "provider_quota", errorFamily: "provider_quota" as const,
    errorMessage: "You've hit your session limit.", retryNotBefore: resetAt.toISOString(),
    resultJson: { errorFamily: "provider_quota", retryNotBefore: resetAt.toISOString(), providerQuotaRetryNotBefore: resetAt.toISOString() },
  });

  it("continues a quota-exhausted subscription run on the next account, and returns after the reset", async () => {
    const pool = await makePool({ members: [claude, claudeApiKey] });
    const agent = await makeAgent("Run lifecycle", pool.id, claudeLocal());
    const [issue] = await db.insert(issues).values({ companyId, title: "Write the launch notes", description: "Draft the notes for the next release.",
      status: "todo", assigneeAgentId: agent.id, responsibleUserId: "alice", createdByUserId: "alice" }).returning();
    const observedAt = new Date();
    const resetAt = new Date(observedAt.getTime() + 5 * HOUR_MS);
    resetAt.setUTCSeconds(0, 0);
    const resetClock = new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC", hour: "numeric", minute: "2-digit", hour12: true,
    }).format(resetAt);
    const quotaMessage = `You've hit your 5-hour limit · resets ${resetClock} (UTC)`;
    let subscriptionLimited = true;
    const executions: Array<{ runId: string; grantId: string | null; sessionId: string | null }> = [];
    registerServerAdapter({ ...getServerAdapter("claude_local"), execute: async (ctx) => {
      const grantId = await accountOf(ctx.runId);
      executions.push({ runId: ctx.runId, grantId, sessionId: ctx.runtime.sessionId });
      if (grantId === claude.binding.grantId && subscriptionLimited) {
        const failure = classifyClaudeTerminalSessionFailure({
          category: "limit", title: "ACP agent reported a terminal limit failure.", details: quotaMessage,
        }, observedAt);
        return {
          exitCode: 1, signal: null, timedOut: false, errorMessage: quotaMessage,
          errorCode: failure?.errorCode ?? "acpx_turn_failed",
          ...failure,
        };
      }
      return { exitCode: 0, signal: null, timedOut: false, summary: "Finished the task" };
    } });
    const heartbeat = heartbeatService(db, { pluginWorkerManager: worker, runtimeEnv: {} });
    const runsOfTask = () => db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agent.id))).orderBy(heartbeatRuns.createdAt);
    try {
      const first = await heartbeat.wakeup(agent.id, { source: "assignment", reason: "issue_assigned", triggerDetail: "system",
        payload: { issueId: issue!.id }, contextSnapshot: { issueId: issue!.id, wakeReason: "issue_assigned", responsibleUserId: "alice" } });
      await expect.poll(async () => (await heartbeat.getRun(first!.id))?.status, { timeout: 30_000 }).toBe("failed");
      expect(await heartbeat.getRun(first!.id)).toMatchObject({ errorCode: "provider_quota",
        contextSnapshot: { aiRouterSelection: { memberId: claude.id }, aiConnection: { provider: "anthropic", method: "subscription", accountName: "Claude Max" } } });

      // The retry does not wait five hours for the subscription's reset: it is due at once.
      await expect.poll(async () => (await runsOfTask()).some(run => run.retryOfRunId === first!.id), { timeout: 20_000 }).toBe(true);
      const retry = (await runsOfTask()).find(run => run.retryOfRunId === first!.id)!;
      expect(retry).toMatchObject({ scheduledRetryReason: "ai_connection_pool_wait", contextSnapshot: { wakeReason: "ai_connection_pool_failover", aiRouterTaskKey: issue!.id } });
      expect(retry.scheduledRetryAt!.getTime()).toBeLessThan(Date.now() + 60_000);
      await heartbeat.drainActiveRunExecutions();
      if ((await heartbeat.getRun(retry.id))?.status === "scheduled_retry") {
        expect(await heartbeat.promoteDueScheduledRetries(new Date(Date.now() + 5_000))).toMatchObject({ promoted: 1, runIds: [retry.id] });
        await heartbeat.resumeQueuedRuns();
      }
      await expect.poll(async () => (await heartbeat.getRun(retry.id))?.status, { timeout: 30_000 }).toBe("succeeded");
      expect((await heartbeat.getRun(retry.id))!.contextSnapshot).toMatchObject({
        aiConnection: { provider: "anthropic", method: "api_key", accountName: "Claude API" },
        aiRouterSelection: { memberId: claudeApiKey.id, transition: { kind: "failover", fromMemberId: claude.id, toMemberId: claudeApiKey.id },
          failover: { homeMemberId: claude.id, resetAt: resetAt.toISOString(), resetReported: true, sourceRunId: first!.id } },
      });
      // The subscription once, then the next account with no session to resume: it starts from the task's handoff.
      expect(executions).toEqual([
        { runId: first!.id, grantId: claude.binding.grantId, sessionId: null },
        { runId: retry.id, grantId: claudeApiKey.binding.grantId, sessionId: null },
      ]);
      expect((await moves(agent.id)).map(row => [row.action, row.entityType, row.entityId, row.runId])).toEqual([
        ["ai_connection.pool_failover", "issue", issue!.id, retry.id],
      ]);

      // The subscription's limit resets. The next run of the task returns to it.
      await endLimit(first!.id);
      subscriptionLimited = false;
      await heartbeat.drainActiveRunExecutions();
      await db.update(issues).set({ status: "todo" }).where(eq(issues.id, issue!.id));
      await heartbeat.wakeup(agent.id, { source: "automation", reason: "issue_commented", triggerDetail: "system",
        payload: { issueId: issue!.id }, contextSnapshot: { issueId: issue!.id, wakeReason: "issue_commented", responsibleUserId: "alice" } });
      // The wake may join a follow-up the earlier success already scheduled; either way it is the task's next run.
      const returned = () => runsOfTask().then(runs => runs.find(run =>
        (run.contextSnapshot as { aiRouterSelection?: { transition?: { kind?: string } } } | null)?.aiRouterSelection?.transition?.kind === "failback"));
      await expect.poll(async () => {
        await heartbeat.promoteDueScheduledRetries(new Date(Date.now() + 24 * HOUR_MS));
        await heartbeat.resumeQueuedRuns();
        return (await returned())?.status;
      }, { timeout: 30_000, interval: 250 }).toBe("succeeded");
      const later = (await returned())!;
      const back = later.contextSnapshot as { aiRouterSelection: Record<string, unknown> };
      expect(back).toMatchObject({ aiConnection: { method: "subscription", accountName: "Claude Max" },
        aiRouterSelection: { memberId: claude.id, transition: { kind: "failback", fromMemberId: claudeApiKey.id, toMemberId: claude.id } } });
      expect(back.aiRouterSelection.failover).toBeUndefined();
      expect(executions.find(execution => execution.runId === later.id)).toMatchObject({ grantId: claude.binding.grantId, sessionId: null });
      expect((await moves(agent.id)).map(row => row.action)).toEqual(["ai_connection.pool_failover", "ai_connection.pool_failback"]);
    } finally {
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agent.id));
      await heartbeat.drainActiveRunExecutions();
      unregisterServerAdapter("claude_local");
    }
  }, 120_000);

  it("waits for the earliest reset, as before, when the whole chain is out of usage", async () => {
    const pool = await makePool({ members: [claude, claudeApiKey] });
    const agent = await makeAgent("Chain exhausted", pool.id, claudeLocal());
    const [issue] = await db.insert(issues).values({ companyId, title: "Chain exhausted", status: "todo", assigneeAgentId: agent.id, responsibleUserId: "alice", createdByUserId: "alice" }).returning();
    const apiKeyResetAt = new Date(Date.now() + 2 * HOUR_MS), subscriptionResetAt = new Date(Date.now() + 5 * HOUR_MS);
    // The last account is already known to be out of usage for this agent.
    await usageLimit(agent.id, claudeApiKey, apiKeyResetAt);
    registerServerAdapter({ ...getServerAdapter("claude_local"), execute: async () => quotaFailure(subscriptionResetAt) });
    const heartbeat = heartbeatService(db, { pluginWorkerManager: worker, runtimeEnv: {} });
    try {
      const first = await heartbeat.wakeup(agent.id, { source: "assignment", reason: "issue_assigned", triggerDetail: "system",
        payload: { issueId: issue!.id }, contextSnapshot: { issueId: issue!.id, wakeReason: "issue_assigned", responsibleUserId: "alice" } });
      await expect.poll(async () => (await heartbeat.getRun(first!.id))?.status, { timeout: 30_000 }).toBe("failed");
      await expect.poll(() => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, first!.id)).then(rows => rows.length), { timeout: 20_000 }).toBe(1);
      const [wait] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, first!.id));
      // "Pool exhausted", due at the first reset in the chain, not at this run's own later reset.
      expect(wait).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: "ai_connection_pool_wait", contextSnapshot: { wakeReason: "ai_connection_pool_retry" } });
      expect(Math.abs(wait!.scheduledRetryAt!.getTime() - apiKeyResetAt.getTime())).toBeLessThan(5_000);
      expect(await moves(agent.id)).toEqual([]);
    } finally {
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agent.id));
      await heartbeat.drainActiveRunExecutions();
      unregisterServerAdapter("claude_local");
    }
  }, 60_000);

  it("keeps the ordinary wait for the reset when the pool has failover off", async () => {
    const pool = await makePool({ members: [claude, claudeApiKey], failover: false });
    const agent = await makeAgent("Failover off", pool.id, claudeLocal());
    const [issue] = await db.insert(issues).values({ companyId, title: "Failover off", status: "todo", assigneeAgentId: agent.id, responsibleUserId: "alice", createdByUserId: "alice" }).returning();
    const resetAt = new Date(Date.now() + 5 * HOUR_MS);
    registerServerAdapter({ ...getServerAdapter("claude_local"), execute: async () => quotaFailure(resetAt) });
    const heartbeat = heartbeatService(db, { pluginWorkerManager: worker, runtimeEnv: {} });
    try {
      const first = await heartbeat.wakeup(agent.id, { source: "assignment", reason: "issue_assigned", triggerDetail: "system",
        payload: { issueId: issue!.id }, contextSnapshot: { issueId: issue!.id, wakeReason: "issue_assigned", responsibleUserId: "alice" } });
      await expect.poll(async () => (await heartbeat.getRun(first!.id))?.status, { timeout: 30_000 }).toBe("failed");
      await expect.poll(() => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, first!.id)).then(rows => rows.length), { timeout: 20_000 }).toBe(1);
      const [wait] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, first!.id));
      expect(wait).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: "transient_failure" });
      expect(wait!.scheduledRetryAt!.toISOString()).toBe(resetAt.toISOString());
    } finally {
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agent.id));
      await heartbeat.drainActiveRunExecutions();
      unregisterServerAdapter("claude_local");
    }
  }, 60_000);
});

describe("AI connection pool failover: Paperclip Runner usage-limit holds", () => {
  // A Runner run that a usage limit ends leaves a hold that asks for the task's
  // Retry at the reset. These rows are what the Runner executor saves for it.
  async function limitedRunnerTask() {
    const resetAt = new Date(Date.now() + 5 * HOUR_MS);
    resetAt.setUTCSeconds(0, 0);
    const resetClock = new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC", hour: "numeric", minute: "2-digit", hour12: true,
    }).format(resetAt);
    const providerFailure = acpxProviderFailure(
      new Error("ACP agent reported a terminal limit failure."), "claude", "turn", {}, true,
      { category: "limit", title: "You've hit your 5-hour limit · resets " + resetClock + " (UTC)" },
    );
    const pool = await makePool();
    const agent = await makeAgent(`Runner ${randomUUID().slice(0, 8)}`, pool.id);
    const [issue] = await db.insert(issues).values({ companyId, title: "Runner task", status: "blocked", assigneeAgentId: agent.id, responsibleUserId: "alice", createdByUserId: "alice" }).returning();
    const resolveTask = () => service().resolve({ companyId, poolId: pool.id, agentId: agent.id, userId: "alice", adapterType: "paperclip_runner", taskKey: issue!.id, issueId: issue!.id });
    const selection = await resolveTask();
    expect(selection).toMatchObject({ memberId: claude.id, runtimeConfig: { provider: "acpx", acpxAgent: "claude" } });
    const finishedAt = new Date(Date.now() - 60_000);
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, issueId: issue!.id, responsibleUserId: "alice", runtimeMode: "native",
      invocationSource: "assignment", triggerDetail: "system", status: "failed", errorCode: "native_provider_usage_limit",
      startedAt: new Date(finishedAt.getTime() - 60_000), finishedAt,
      contextSnapshot: { issueId: issue!.id, responsibleUserId: "alice", aiRouterTaskKey: issue!.id, aiRouterSelection: selection,
        aiConnection: { grantId: claude.binding.grantId, connectionId: claude.binding.connectionId, provider: "anthropic", method: "subscription" } },
      resultJson: { providerFailure } }).returning();
    // v2026.1202.0 reads a Runner usage limit's reset from the run's settled turn event.
    await db.insert(heartbeatRunEvents).values({ companyId, runId: run!.id, agentId: agent.id, seq: 1, eventType: "turn.failed", createdAt: finishedAt,
      payload: { status: "failed", error: { providerFailure } } });
    const [hold] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issue!.id, kind: "active_run_watchdog", status: "active",
      cause: "native_provider_usage_limit", fingerprint: `provider-limit:${run!.id}`, evidence: { runId: run!.id },
      nextAction: `The provider usage limit resets at ${resetAt.toISOString()}.` }).returning();
    const poolFailover = createPoolFailover(db, { pluginWorkerManager: worker,
      scheduleBoundedRetryForRun: async () => ({ outcome: "not_scheduled" }), appendRunEvent: async () => undefined }).outlookForRun;
    return { agent, issue: issue!, run: run!, hold: hold!, resolveTask, poolFailover, resetAt };
  }

  it("waits for the reset when the pool cannot help, exactly as without failover", async () => {
    const task = await limitedRunnerTask();
    const { resetAt } = task;
    expect(await requestProviderLimitResumeRetry(db, { companyId, actionId: task.hold.id })).toEqual({ requested: false, waitUntil: resetAt });
    // A failed outlook read never changes the wait.
    expect(await requestProviderLimitResumeRetry(db, { companyId, actionId: task.hold.id, poolFailover: async () => { throw new Error("outlook unavailable"); } }))
      .toEqual({ requested: false, waitUntil: resetAt });
    // Every other account is out of usage too, and one of them resets first: check again then.
    const codexResetAt = new Date(Date.now() + 2 * HOUR_MS);
    await usageLimit(task.agent.id, codex, codexResetAt);
    expect(await requestProviderLimitResumeRetry(db, { companyId, actionId: task.hold.id, poolFailover: task.poolFailover }))
      .toEqual({ requested: false, waitUntil: codexResetAt });
  });

  it("asks for the Retry at once when another account can take the task: Claude continues on Codex", async () => {
    const task = await limitedRunnerTask();
    const { resetAt } = task;
    const outcome = await requestProviderLimitResumeRetry(db, { companyId, actionId: task.hold.id, poolFailover: task.poolFailover });
    expect(outcome).toMatchObject({ requested: true });
    const [request] = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, task.agent.id)));
    expect(request).toMatchObject({ idempotencyKey: `task-retry:provider-limit-reset:${task.run.id}` });
    const [settled] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, task.hold.id));
    expect(settled!.evidence.providerLimitResume).toMatchObject({ state: "requested", poolFailover: true });
    // The Retry's run resolves the task's account when it starts: the ChatGPT subscription, on the Codex harness.
    expect(await task.resolveTask()).toMatchObject({ memberId: codex.id, binding: { provider: "openai", method: "subscription" }, runtimeConfig: { provider: "codex" },
      transition: { kind: "failover", fromProvider: "anthropic", toProvider: "openai" },
      failover: { homeMemberId: claude.id, resetAt: resetAt.toISOString(), sourceRunId: task.run.id } });
    expect((await moves(task.agent.id)).map(row => [row.action, row.entityId])).toEqual([["ai_connection.pool_failover", task.issue.id]]);
  });
});
