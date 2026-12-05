import type { AiConnectionRouterRequest, AiConnectionRouterResult } from "@paperclipai/plugin-sdk";

type Candidate = AiConnectionRouterRequest["candidates"][number];

/** How long to wait when every account is over its limit and none reports a reset. */
export const DEFAULT_RECHECK_MS = 15 * 60_000;

/**
 * The account-wide limit that puts this account over the pool's threshold, as
 * the provider itself reported it. Only a `usage_aware` pool has usage to read.
 * An account with usable overage is not over its limit.
 */
export function usageLimitOf(candidate: Candidate, thresholdPercent: number) {
  const usage = candidate.usage;
  if (!usage || usage.status !== "ok") return null;
  if (usage.overage?.available === true || usage.overage?.unlimited === true) return null;
  return usage.limits.find(limit => limit.scope === null && (
    limit.limitReached === true || limit.allowed === false
      || (typeof limit.usedPercent === "number" && limit.usedPercent >= thresholdPercent)
  )) ?? null;
}

/**
 * Ordered failover: the first account in the pool's order that is not over its
 * usage limit. The host has already removed every account it may not use and,
 * for a failover pool, every account with a known provider usage limit. So the
 * same rule serves a new task, a failover, and the return to the first account.
 */
export function routeOrderedFailover(request: AiConnectionRouterRequest): AiConnectionRouterResult {
  const position = new Map(request.memberOrder.map((id, index) => [id, index]));
  const rank = (candidate: Candidate) => position.get(candidate.member.id) ?? Number.MAX_SAFE_INTEGER;
  const ordered = [...request.candidates].sort((a, b) => rank(a) - rank(b));
  const skipped: Record<string, string> = {};
  const resets: number[] = [];
  const now = Date.parse(request.now);
  const overLimit = (candidate: Candidate) => {
    const limit = request.pool.mode === "usage_aware" ? usageLimitOf(candidate, request.pool.thresholdPercent) : null;
    if (!limit) return false;
    skipped[candidate.member.id] = "usage_limit";
    const reset = Date.parse(limit.resetsAt ?? "");
    if (Number.isFinite(reset) && reset > now) resets.push(reset);
    return true;
  };
  const exhausted = (): AiConnectionRouterResult => ({
    kind: "exhausted", skipped,
    retryAt: new Date(resets.length > 0 ? Math.min(...resets) : now + DEFAULT_RECHECK_MS).toISOString(),
  });

  // A started task stays on its account. Only the host may move it.
  const pinned = request.pinnedMemberId ? ordered.find(candidate => candidate.member.id === request.pinnedMemberId) : undefined;
  if (pinned) return overLimit(pinned) ? exhausted() : { kind: "selected", memberId: pinned.member.id };

  if (ordered.length === 0) return { kind: "unavailable", skipped };
  for (const candidate of ordered) {
    if (!overLimit(candidate)) return { kind: "selected", memberId: candidate.member.id, skipped };
  }
  return exhausted();
}
