import { and, asc, desc, eq, gt, inArray, isNull, like, or, sql } from "drizzle-orm";
import {
  agentWakeupRequests,
  heartbeatRunEvents,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  type Db,
} from "@paperclipai/db";
import { readProviderFailure, type ProviderFailure } from "@paperclipai/shared";
import { HttpError } from "../../errors.js";
import { persistActivity, publishActivity } from "../activity-log.js";
import { logger } from "../../middleware/logger.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import { isProvenTurnSettlement, TURN_SETTLED_EVENTS, TURN_STARTED_EVENTS } from "../heartbeat/restart-interrupted-turn.js";
import { parseProviderQuotaClockReset } from "../provider-quota-reset.js";
import { registerScopedDeadlineWork } from "../scoped-deadline-work.js";
import { PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS } from "../system-recovery-state.js";
import { requestTaskRetry } from "../task-retry.js";

/**
 * Whether a run's connection pool can continue its task on another account
 * now (see heartbeat/pool-failover.ts). Null when failover does not apply.
 */
export type PoolFailoverOutlookReader = (run: typeof heartbeatRuns.$inferSelect) =>
  Promise<{ available: boolean; nextResetAt: Date | null } | null>;

/** The chat service's Retry callback, which a connected conversation's Retry needs. */
export type PrepareChatRetry = NonNullable<Parameters<typeof requestTaskRetry>[0]["prepareChatRetry"]>;

/**
 * A native run whose provider ended its turn because the account's usage limit
 * ran out. When the provider reported when the limit resets, Paperclip asks for
 * the task's Retry itself at that time, as the accountable user would. Retry
 * admission keeps every gate (stop proof, saved work, action reconciliation),
 * so this never starts work a user's own Retry could not.
 */
export const NATIVE_PROVIDER_USAGE_LIMIT = "native_provider_usage_limit";
/** Longer than a weekly limit's reset, so the reset is the only wait. */
export const PROVIDER_LIMIT_RESUME_MAX_WAIT_MS = 8 * 24 * 60 * 60_000;
/** A reset older than this belongs to an incident nobody is waiting on. */
const STALE_RESET_MS = 24 * 60 * 60_000;
/** Automatic Retries in a row without a successful run between them. */
const MAX_AUTOMATIC_RESUMES = 3;
export const PROVIDER_LIMIT_RESUME_KEY_PREFIX = "provider-limit-reset:";
const LIMIT_CATEGORIES = ["rate_limit", "quota_exhausted"];

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** The provider-reported failure on a settled turn event, raw or PRP-wrapped. */
function providerFailureOf(payload: unknown) {
  const direct = asRecord(asRecord(payload).error).providerFailure;
  const wrapped = asRecord(asRecord(asRecord(asRecord(payload).prpEvent).payload).error).providerFailure;
  return readProviderFailure(direct) ?? readProviderFailure(wrapped);
}

export type ProviderLimitReset = {
  resetAt: Date; observedAt: Date;
  /** False for a reset further out than Paperclip waits by itself (a monthly limit). */
  withinAutomaticWait: boolean;
  /** True when the provider reported no reset and Paperclip waits its default cooldown. */
  estimated?: true;
};

/** A provider limit that refused the session before any turn started. */
export type StartupProviderLimit = { failure: ProviderFailure; observedAt: Date };

/**
 * The startup refusal a hold saved when it was created. A same-run retry keeps
 * the run's first saved failure, so only the hold names the refusal that ended it.
 */
function holdStartupLimit(evidence: Record<string, unknown> | null | undefined): StartupProviderLimit | undefined {
  const saved = asRecord(asRecord(evidence).providerLimitStartup);
  const failure = readProviderFailure(saved.failure);
  const observedAt = typeof saved.observedAt === "string" ? new Date(saved.observedAt) : null;
  return failure?.phase === "startup" && observedAt && Number.isFinite(observedAt.getTime()) ? { failure, observedAt } : undefined;
}

/** A committed turn or proven startup refusal that ran out, even without a reset time. */
async function readNativeUsageLimitSettlement(
  db: Pick<Db, "select">,
  run: { id: string; companyId: string; resultJson?: unknown; finishedAt?: Date | null; updatedAt?: Date },
  startup?: StartupProviderLimit,
): Promise<{ failure: ProviderFailure; observedAt: Date } | null> {
  const [lastTurn] = await db.select({ eventType: heartbeatRunEvents.eventType, payload: heartbeatRunEvents.payload,
    createdAt: heartbeatRunEvents.createdAt })
    .from(heartbeatRunEvents).where(and(
      eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id),
      inArray(heartbeatRunEvents.eventType, [...TURN_STARTED_EVENTS, ...TURN_SETTLED_EVENTS]),
    )).orderBy(desc(heartbeatRunEvents.seq)).limit(1);
  let failure: ProviderFailure | null;
  let observedAt: Date;
  if (lastTurn) {
    // An unsettled or unobserved turn may still be working: its outcome is unknown.
    if (lastTurn.eventType !== "turn.failed" || !isProvenTurnSettlement(lastTurn)) return null;
    failure = providerFailureOf(lastTurn.payload);
    observedAt = lastTurn.createdAt;
  } else {
    // No turn started, so no provider work began; only the session start's own refusal counts.
    failure = startup?.failure ?? readProviderFailure(asRecord(run.resultJson).providerFailure);
    const settledAt = startup?.observedAt ?? run.finishedAt ?? run.updatedAt;
    if (failure?.phase !== "startup" || !settledAt) return null;
    observedAt = settledAt;
  }
  if (!failure || !LIMIT_CATEGORIES.includes(failure.category)) return null;
  return { failure, observedAt };
}

function providerLimitReset(failure: ProviderFailure, observedAt: Date): ProviderLimitReset | null {
  const typed = failure.retryAt ? new Date(failure.retryAt) : null;
  const reported = typed && Number.isFinite(typed.getTime()) ? typed : parseProviderQuotaClockReset(failure.message, observedAt);
  // An exhausted allowance without a reset still needs a person; a rate limit passes by itself.
  const estimated = !reported && failure.category === "rate_limit";
  const resetAt = estimated ? new Date(observedAt.getTime() + PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS) : reported;
  if (!resetAt || resetAt.getTime() <= observedAt.getTime()) return null;
  return { resetAt, observedAt,
    withinAutomaticWait: resetAt.getTime() - observedAt.getTime() <= PROVIDER_LIMIT_RESUME_MAX_WAIT_MS,
    ...(estimated ? { estimated: true as const } : {}) };
}

/**
 * When the provider said the usage limit resets, from the run's own durable
 * evidence.
 */
export async function readNativeUsageLimitReset(
  db: Pick<Db, "select">,
  run: { id: string; companyId: string; resultJson?: unknown; finishedAt?: Date | null; updatedAt?: Date },
  startup?: StartupProviderLimit,
): Promise<ProviderLimitReset | null> {
  const settlement = await readNativeUsageLimitSettlement(db, run, startup);
  return settlement ? providerLimitReset(settlement.failure, settlement.observedAt) : null;
}

/** The user whose authority Retry uses: the requester, else the run's accountable user. */
async function accountableUser(db: Pick<Db, "select">, run: typeof heartbeatRuns.$inferSelect) {
  const [wake] = run.wakeupRequestId ? await db.select({ type: agentWakeupRequests.requestedByActorType,
    id: agentWakeupRequests.requestedByActorId }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.id, run.wakeupRequestId))) : [];
  if (wake?.type === "user" && wake.id) return wake.id;
  return run.responsibleUserId ?? null;
}

export type ProviderLimitResumePlan =
  | { automatic: true; resetAt: Date; actorId: string; estimated?: true }
  | { automatic: false; resetAt: Date | null; estimated?: true };

/** Whether this failed run's task continues by itself once the limit resets. */
export async function planProviderLimitResume(db: Pick<Db, "select">, runId: string,
  startup?: StartupProviderLimit): Promise<ProviderLimitResumePlan> {
  const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
  if (!run) return { automatic: false, resetAt: null };
  const settlement = await readNativeUsageLimitSettlement(db, run, startup);
  const reset = settlement ? providerLimitReset(settlement.failure, settlement.observedAt) : null;
  if (!reset) return { automatic: false, resetAt: null };
  // A reset beyond the bounded wait is still reported; only the automatic Retry is bounded.
  const actorId = reset.withinAutomaticWait ? await accountableUser(db, run) : null;
  const estimated = reset.estimated ? { estimated: true as const } : {};
  return actorId ? { automatic: true, resetAt: reset.resetAt, actorId, ...estimated }
    : { automatic: false, resetAt: reset.resetAt, ...estimated };
}

export function providerLimitNextAction(plan: ProviderLimitResumePlan) {
  if (plan.estimated && plan.resetAt) {
    const unreported = "The provider did not report when its rate limit resets.";
    return plan.automatic
      ? `${unreported} Paperclip will retry this task at ${plan.resetAt.toISOString()}; Retry starts it sooner if usage capacity is already restored.`
      : `${unreported} Retry the task after ${plan.resetAt.toISOString()}, or sooner if usage capacity is restored.`;
  }
  if (plan.automatic) {
    return `The provider usage limit resets at ${plan.resetAt.toISOString()}. Paperclip will retry this task then; Retry starts it sooner if usage capacity is already restored.`;
  }
  return plan.resetAt
    ? `The provider usage limit resets at ${plan.resetAt.toISOString()}. Retry the task after that time, or sooner if usage capacity is restored.`
    : "Restore model provider usage capacity, then retry the task. The provider did not report when its usage limit resets.";
}

type Outcome =
  | { requested: true; requestId: string }
  | { requested: false; waitUntil: Date }
  | { requested: false; reason: string };

async function settle(db: Db, actionId: string, state: Record<string, unknown>, nextAction?: string) {
  const publication = await db.transaction(async tx => {
    const [changed] = await tx.update(issueRecoveryActions).set({
      evidence: sql`coalesce(${issueRecoveryActions.evidence}, '{}'::jsonb) || jsonb_build_object('providerLimitResume', ${JSON.stringify(state)}::jsonb)`,
      ...(nextAction ? { nextAction } : {}),
      updatedAt: new Date(),
    }).where(and(eq(issueRecoveryActions.id, actionId), sql`${issueRecoveryActions.evidence}->'providerLimitResume' is null`))
      .returning({ companyId: issueRecoveryActions.companyId, taskId: issueRecoveryActions.sourceIssueId });
    if (!changed) return null;
    const result = await persistActivity(tx as unknown as Db, { companyId: changed.companyId, actorType: "system",
      actorId: "recovery", action: "issue.provider_limit_retry_settled", entityType: "issue", entityId: changed.taskId,
      details: { state: state.state, reason: state.reason ?? null } });
    return result.publication;
  });
  if (publication) publishActivity(publication);
}

/** Why Paperclip did not retry after a reset it announced; the Retry stays.
 * Every give-up reason is listed, so no give-up leaves the promise standing. */
const NOT_RETRIED = {
  source_run_mismatch: "the failed run no longer matches this hold",
  reset_unknown: "the provider's reset could no longer be read",
  task_changed: "the task changed",
  no_accountable_user: "no user is accountable for the run",
  automatic_retry_budget_used: "three automatic Retries in a row did not restore usage",
  retry_stale: "a newer run exists",
  retry_refused: "Retry was not allowed for the accountable user",
  reset_stale: "the reset passed more than a day ago",
} as const;
type NotRetriedReason = keyof typeof NOT_RETRIED;

/**
 * Requests the task's Retry for one usage-limit hold once its reset has
 * passed. Idempotent per run: the Retry key and the recorded outcome both
 * prevent a second request.
 */
export async function requestProviderLimitResumeRetry(db: Db, input: {
  companyId: string; actionId: string; prepareChatRetry?: PrepareChatRetry; poolFailover?: PoolFailoverOutlookReader;
}, now = new Date()): Promise<Outcome> {
  const [action] = await db.select().from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, input.companyId), eq(issueRecoveryActions.id, input.actionId)));
  if (!action || action.kind !== "active_run_watchdog" || action.evidence?.providerLimitResume)
    return { requested: false, reason: "not_waiting" };
  const runId = typeof action.evidence?.runId === "string" ? action.evidence.runId : null;
  const priorDecision = asRecord(action.evidence?.automaticRecovery);
  // Older releases stored a quota terminal on a blocked task as a generic
  // no-replay hold. Offer its same guarded task Retry without reopening or
  // changing the saved decision on the failed run.
  const historicalQuota = action.cause === "native_continuation_requires_reconciliation"
    && action.status === "resolved" && action.outcome === "blocked"
    && action.createdAt.getTime() > now.getTime() - STALE_RESET_MS
    && runId !== null && action.fingerprint === `native-continuation:${runId}`
    && action.evidence?.originalFailureCode === NATIVE_PROVIDER_USAGE_LIMIT
    && priorDecision.policy === "preserve_without_replay_v1" && priorDecision.runId === runId && priorDecision.replay === "blocked"
    && !action.evidence?.executionReconciliation && !action.evidence?.explicitUserContinuation;
  if (!historicalQuota && (action.status !== "active" || action.cause !== NATIVE_PROVIDER_USAGE_LIMIT))
    return { requested: false, reason: "not_waiting" };
  const [run] = runId ? await db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, action.companyId), sql`${heartbeatRuns.id}::text = ${runId}`)) : [];
  const done = async (reason: NotRetriedReason, extra: Record<string, unknown> = {}) => {
    // Replace a promise to retry with what the user can do now.
    const nextAction = action.evidence?.providerLimitResetAt
      ? `Paperclip did not retry this task after the provider usage limit reset because ${NOT_RETRIED[reason]}. Retry the task when usage capacity is available.`
      : undefined;
    await settle(db, action.id, { state: "not_requested", reason, decidedAt: now.toISOString(), ...extra }, nextAction);
    return { requested: false as const, reason };
  };
  // The failure that created the hold may still be settling its run.
  if (run && ["queued", "running"].includes(run.status)) return { requested: false, waitUntil: new Date(now.getTime() + 60_000) };
  if (!run || run.runtimeMode !== "native" || run.status !== "failed" || run.errorCode !== NATIVE_PROVIDER_USAGE_LIMIT)
    return done("source_run_mismatch");
  if (historicalQuota && (run.nativeIssueId ?? run.issueId ?? run.contextSnapshot?.issueId) !== action.sourceIssueId)
    return done("source_run_mismatch");
  if (historicalQuota && typeof asRecord(run.contextSnapshot?.aiRouterSelection).poolId !== "string")
    return { requested: false, reason: "not_waiting" };
  const settlement = await readNativeUsageLimitSettlement(db, run, holdStartupLimit(action.evidence));
  const startupFailure = readProviderFailure(run.resultJson?.providerFailure);
  // The startup executor only sets bootstrap_retry when durable run state
  // proves no provider work began. It stores the typed rejection on that run.
  const startupObservedAt = action.evidence?.recoveryMode === "bootstrap_retry"
    && startupFailure?.phase === "startup" && startupFailure.category === "quota_exhausted"
    ? run.finishedAt : null;
  const reset = settlement ? providerLimitReset(settlement.failure, settlement.observedAt) : null;
  const observedAt = settlement?.observedAt ?? startupObservedAt;
  const canCheckPool = reset ? reset.resetAt.getTime() > now.getTime()
    : observedAt && now.getTime() - observedAt.getTime() <= STALE_RESET_MS;
  // A different account can already be available when billing must be restored by hand.
  const failover = canCheckPool && input.poolFailover
    ? await input.poolFailover(run).catch((error: unknown) => {
      logger.warn({ err: error, runId: run.id }, "pool failover outlook failed; waiting for the reset");
      return null;
    }) : null;
  if (!failover?.available && !reset) return done("reset_unknown");
  if (!failover?.available && reset && !reset.withinAutomaticWait) {
    // Too far out to wait by itself: the hold names the reset and leaves the
    // Retry to the user; it never promised an automatic one.
    await db.update(issueRecoveryActions).set({
      nextAction: providerLimitNextAction({ automatic: false, resetAt: reset.resetAt }),
      evidence: sql`coalesce(${issueRecoveryActions.evidence}, '{}'::jsonb) || jsonb_build_object('providerLimitResetAt', ${reset.resetAt.toISOString()}::text, 'providerLimitAutomatic', false)`,
      updatedAt: now,
    }).where(and(eq(issueRecoveryActions.id, action.id), eq(issueRecoveryActions.status, "active")));
    await settle(db, action.id, { state: "not_requested", reason: "reset_beyond_wait", resetAt: reset.resetAt.toISOString(),
      decidedAt: now.toISOString() });
    return { requested: false, reason: "reset_beyond_wait" };
  }
  if (!failover?.available && reset && reset.resetAt.getTime() > now.getTime()) {
    // A hold saved by an earlier release names no reset; tell its reader when work resumes.
    if (!action.evidence?.providerLimitResetAt) {
      const actorId = await accountableUser(db, run);
      await db.update(issueRecoveryActions).set({
        nextAction: providerLimitNextAction(actorId
          ? { automatic: true, resetAt: reset.resetAt, actorId, estimated: reset.estimated }
          : { automatic: false, resetAt: reset.resetAt, estimated: reset.estimated }),
        evidence: sql`coalesce(${issueRecoveryActions.evidence}, '{}'::jsonb) || jsonb_build_object('providerLimitResetAt', ${reset.resetAt.toISOString()}::text, 'providerLimitAutomatic', ${!!actorId}::boolean, 'providerLimitEstimated', ${!!reset.estimated}::boolean)`,
        updatedAt: now,
      }).where(and(eq(issueRecoveryActions.id, action.id), eq(issueRecoveryActions.status, "active")));
    }
    // Another pool account may reset first; check again then.
    const sooner = failover?.nextResetAt && failover.nextResetAt.getTime() < reset.resetAt.getTime()
      ? new Date(Math.max(failover.nextResetAt.getTime(), now.getTime() + 60_000)) : null;
    return { requested: false, waitUntil: sooner ?? reset.resetAt };
  }
  if (reset && now.getTime() - reset.resetAt.getTime() > STALE_RESET_MS) return done("reset_stale", { resetAt: reset.resetAt.toISOString() });
  const issueId = action.sourceIssueId;
  const [issue] = await db.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId }).from(issues)
    .where(and(eq(issues.companyId, run.companyId), eq(issues.id, issueId)));
  if (!issue || issue.assigneeAgentId !== run.agentId || ["done", "cancelled"].includes(issue.status)) return done("task_changed");
  const actorId = await accountableUser(db, run);
  if (!actorId) return done("no_accountable_user");
  // Bound a provider that keeps reporting resets that do not restore capacity.
  const [lastSuccess] = await db.select({ finishedAt: heartbeatRuns.finishedAt }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.agentId, run.agentId), eq(heartbeatRuns.status, "succeeded"),
    sql`coalesce(${heartbeatRuns.nativeIssueId}::text, ${heartbeatRuns.issueId}::text, ${heartbeatRuns.contextSnapshot}->>'issueId') = ${issueId}`,
  )).orderBy(desc(heartbeatRuns.finishedAt)).limit(1);
  const earlier = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.agentId, run.agentId),
    like(agentWakeupRequests.idempotencyKey, `task-retry:${PROVIDER_LIMIT_RESUME_KEY_PREFIX}%`),
    sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
    lastSuccess?.finishedAt ? gt(agentWakeupRequests.requestedAt, lastSuccess.finishedAt) : undefined,
  )).limit(MAX_AUTOMATIC_RESUMES);
  if (earlier.length >= MAX_AUTOMATIC_RESUMES) return done("automatic_retry_budget_used");
  try {
    const receipt = await requestTaskRetry({ db, companyId: run.companyId, issueId, actorId,
      actorSource: actorId === "local-board" ? "local_implicit" : "session",
      idempotencyKey: `${PROVIDER_LIMIT_RESUME_KEY_PREFIX}${run.id}`, observedRunId: run.id,
      initiatedBy: "provider_limit_reset", prepareChatRetry: input.prepareChatRetry });
    if (!receipt.accepted || !receipt.requestId) return done("retry_stale");
    await settle(db, action.id, { state: "requested", requestId: receipt.requestId,
      ...(reset ? { resetAt: reset.resetAt.toISOString() } : {}), requestedAt: now.toISOString(),
      ...(failover?.available ? { poolFailover: true } : {}) },
    !reset && failover?.available ? "Paperclip requested a new run on another AI connection in the pool." : undefined);
    return { requested: true, requestId: receipt.requestId };
  } catch (error) {
    // Authority or conversation checks refused it; the visible Retry remains.
    if (!(error instanceof HttpError)) throw error;
    logger.info({ runId: run.id, status: error.status }, "provider limit reset left for an explicit Retry");
    return done("retry_refused", { status: error.status });
  }
}

type Scope = { companyId: string };
const LOAD_PAGE_SIZE = 500;
type Entry = { id: string; companyId: string; dueAt: number };

/**
 * Deadline owner for usage-limit holds: one entry per hold, due at its
 * provider-reported reset. Holds are the durable truth; a new hold notifies
 * this queue, and startup reconstructs every waiting hold.
 */
export function registerProviderLimitResumeWork(
  db: Db,
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  owner: { resume(companyId: string, requestId: string): Promise<unknown>; schedulingSuppressed(): Promise<boolean>;
    /** Read when a Retry is requested: the chat service registers it after startup. */
    prepareChatRetry?: () => PrepareChatRetry | undefined;
    poolFailover?: PoolFailoverOutlookReader },
  canRun: () => boolean,
) {
  const cursors = new Map<string, string>();
  return registerScopedDeadlineWork<Entry, Scope>(coordinator, {
    queue: DELIVERY_QUEUES.providerLimitResume,
    decodeScope: hint => hint === "*" ? undefined : JSON.parse(hint) as Scope,
    matches: (entry, scope) => !scope || entry.companyId === scope.companyId,
    load: async scope => {
      // One bounded page per pass, resumed from a stable cursor until every
      // waiting hold is loaded: a hold left out would never retry.
      const key = scope ? JSON.stringify(scope) : "*";
      const cursor = cursors.get(key);
      const rows = await db.select({ id: issueRecoveryActions.id, companyId: issueRecoveryActions.companyId })
        .from(issueRecoveryActions).where(and(
          scope ? eq(issueRecoveryActions.companyId, scope.companyId) : undefined,
          eq(issueRecoveryActions.kind, "active_run_watchdog"),
          sql`${issueRecoveryActions.evidence}->'providerLimitResume' is null`,
          or(
            and(eq(issueRecoveryActions.status, "active"), eq(issueRecoveryActions.cause, NATIVE_PROVIDER_USAGE_LIMIT),
              isNull(issueRecoveryActions.resolvedAt)),
            and(eq(issueRecoveryActions.status, "resolved"), eq(issueRecoveryActions.outcome, "blocked"),
              eq(issueRecoveryActions.cause, "native_continuation_requires_reconciliation"),
              gt(issueRecoveryActions.createdAt, new Date(Date.now() - STALE_RESET_MS)),
              sql`${issueRecoveryActions.evidence}->>'originalFailureCode' = ${NATIVE_PROVIDER_USAGE_LIMIT}`),
          ),
          cursor ? gt(issueRecoveryActions.id, cursor) : undefined,
        )).orderBy(asc(issueRecoveryActions.id)).limit(LOAD_PAGE_SIZE);
      const complete = rows.length < LOAD_PAGE_SIZE;
      if (complete) cursors.delete(key); else cursors.set(key, rows.at(-1)!.id);
      // check() reads each hold's reset and returns its real deadline.
      return { rows: rows.map(row => ({ ...row, dueAt: 0 })), complete };
    },
    check: async entry => {
      if (await owner.schedulingSuppressed()) return { ...entry, dueAt: Date.now() + 5 * 60_000 };
      const outcome = await requestProviderLimitResumeRetry(db, { companyId: entry.companyId, actionId: entry.id,
        prepareChatRetry: owner.prepareChatRetry?.(), poolFailover: owner.poolFailover });
      if ("waitUntil" in outcome) return { ...entry, dueAt: outcome.waitUntil.getTime() };
      if (outcome.requested) await owner.resume(entry.companyId, outcome.requestId).catch((error: unknown) =>
        logger.warn({ err: error, actionId: entry.id }, "provider limit Retry remains queued"));
      return null;
    },
  }, canRun);
}
