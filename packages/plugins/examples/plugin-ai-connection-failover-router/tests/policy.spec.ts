import { describe, expect, it } from "vitest";
import type { AiConnectionRouterRequest } from "@paperclipai/plugin-sdk";
import { DEFAULT_RECHECK_MS, routeOrderedFailover } from "../src/policy.js";

type Candidate = AiConnectionRouterRequest["candidates"][number];
const NOW = "2026-12-05T10:00:00.000Z";
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

function candidate(n: number, provider: "anthropic" | "openai", usedPercent?: number, resetsAt: string | null = null): Candidate {
  const binding = { mode: "delegated" as const, provider, method: "subscription" as const, connectionId: id(n), grantId: id(n) };
  return {
    member: { id: id(n), binding, profile: provider === "openai" ? { provider: "codex", model: "gpt-5.6-sol" } : { provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-5" } },
    runtimeConfig: {}, notes: [],
    ...(usedPercent === undefined ? {} : { usage: {
      connectionId: id(n), grantId: id(n), provider, method: "subscription" as const, status: "ok" as const, checkedAt: NOW, source: null, planType: null, overage: null,
      limits: [{ id: "week", label: "Weekly", scope: null, windowDurationSeconds: null, resetsAt, usedPercent, remainingPercent: 100 - usedPercent,
        used: null, limit: null, remaining: null, unit: null, limitReached: usedPercent >= 100, allowed: null }],
    } }),
  };
}

function request(candidates: Candidate[], extra: Partial<AiConnectionRouterRequest> = {}): AiConnectionRouterRequest {
  const members = candidates.map(entry => entry.member);
  return {
    companyId: id(9), agentId: id(8), taskKey: "task", lastMemberId: null, cursorVersion: 0, now: NOW,
    pool: { id: id(7), companyId: id(9), pluginKey: "test", revision: 1, name: "Pool", enabled: true, mode: "round_robin", thresholdPercent: 90, failover: true, members },
    memberOrder: members.map(member => member.id), candidates, ...extra,
  };
}

describe("ordered failover policy", () => {
  it("uses the first account in the pool's order, whatever order the host lists the candidates in", () => {
    const claude = candidate(1, "anthropic"), codex = candidate(2, "openai");
    expect(routeOrderedFailover(request([codex, claude], { memberOrder: [claude.member.id, codex.member.id] })))
      .toMatchObject({ kind: "selected", memberId: claude.member.id });
  });

  it("uses the next account when the host no longer offers the first one", () => {
    // The host removes an account with a known provider usage limit before it asks.
    const claude = candidate(1, "anthropic"), codex = candidate(2, "openai");
    expect(routeOrderedFailover(request([codex], { memberOrder: [claude.member.id, codex.member.id],
      failover: { kind: "failover", homeMemberId: claude.member.id, fromMemberId: claude.member.id } })))
      .toMatchObject({ kind: "selected", memberId: codex.member.id });
  });

  it("keeps a started task on its account", () => {
    const claude = candidate(1, "anthropic"), codex = candidate(2, "openai");
    expect(routeOrderedFailover(request([claude, codex], { pinnedMemberId: codex.member.id })))
      .toEqual({ kind: "selected", memberId: codex.member.id });
  });

  it("ignores reported usage unless the pool is usage aware", () => {
    const claude = candidate(1, "anthropic", 100), codex = candidate(2, "openai", 10);
    expect(routeOrderedFailover(request([claude, codex]))).toMatchObject({ kind: "selected", memberId: claude.member.id });
  });

  it("skips an account at the pool's usage threshold in a usage aware pool", () => {
    const claude = candidate(1, "anthropic", 95, "2026-12-05T15:00:00.000Z"), codex = candidate(2, "openai", 10);
    const pool = { ...request([claude, codex]).pool, mode: "usage_aware" as const };
    expect(routeOrderedFailover(request([claude, codex], { pool })))
      .toEqual({ kind: "selected", memberId: codex.member.id, skipped: { [claude.member.id]: "usage_limit" } });
  });

  it("reports the earliest reset when every account is over its limit", () => {
    const claude = candidate(1, "anthropic", 100, "2026-12-05T15:00:00.000Z"), codex = candidate(2, "openai", 100, "2026-12-05T12:00:00.000Z");
    const pool = { ...request([claude, codex]).pool, mode: "usage_aware" as const };
    expect(routeOrderedFailover(request([claude, codex], { pool }))).toEqual({
      kind: "exhausted", retryAt: "2026-12-05T12:00:00.000Z",
      skipped: { [claude.member.id]: "usage_limit", [codex.member.id]: "usage_limit" },
    });
  });

  it("waits a default time when no account reports a reset", () => {
    const claude = candidate(1, "anthropic", 100);
    const pool = { ...request([claude]).pool, mode: "usage_aware" as const };
    expect(routeOrderedFailover(request([claude], { pool, pinnedMemberId: claude.member.id })))
      .toMatchObject({ kind: "exhausted", retryAt: new Date(Date.parse(NOW) + DEFAULT_RECHECK_MS).toISOString() });
  });

  it("does not skip an account that has usable overage", () => {
    const claude = candidate(1, "anthropic", 100);
    claude.usage!.overage = { enabled: true, available: true, unlimited: null, used: null, limit: null, remaining: null, balance: null, unit: null };
    const pool = { ...request([claude]).pool, mode: "usage_aware" as const };
    expect(routeOrderedFailover(request([claude], { pool }))).toMatchObject({ kind: "selected", memberId: claude.member.id });
  });

  it("reports no account when the host offers none", () => {
    expect(routeOrderedFailover(request([]))).toEqual({ kind: "unavailable", skipped: {} });
  });
});
