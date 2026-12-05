import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { AI_CONNECTION_POOL_WAIT_RETRY_REASON } from "../../modules/run-dispatch/index.js";
import { parseObject } from "../../adapters/utils.js";
import { aiConnectionRouterService } from "../ai-connection-router.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { readHeartbeatRunErrorFamily } from "./retries.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;

/** Wake reason of a retry that continues a task on another pool account. */
export const AI_CONNECTION_POOL_FAILOVER_WAKE_REASON = "ai_connection_pool_failover";
/** Long enough for the failed run to settle; the next account has no limit to wait for. */
const FAILOVER_RETRY_DELAY_MS = 1_000;

export type PoolFailoverOutlook = {
  poolId: string;
  /** Another permitted account of the pool has no known usage limit. */
  available: boolean;
  /** The earliest reset among the pool's limited accounts. */
  nextResetAt: Date | null;
};

type RetryOptions = { now?: Date; retryReason?: string; wakeReason?: string; maxAttempts?: number; delayMs?: number };

export interface PoolFailoverDependencies<Result extends { outcome: string }> {
  pluginWorkerManager?: PluginWorkerManager;
  scheduleBoundedRetryForRun: (run: HeartbeatRun, agent: Agent, opts?: RetryOptions) => Promise<Result>;
  appendRunEvent: (run: HeartbeatRun, event: {
    eventType: string; stream: "system"; level: "info" | "warn"; message: string; payload: Record<string, unknown>;
  }) => Promise<unknown>;
}

/**
 * What follows a run that a provider usage limit ended, when its agent uses a
 * connection pool with failover on. The pool's router service decides which
 * account is next when the retry starts; this module only decides when to retry.
 */
export function createPoolFailover<Result extends { outcome: string }>(db: Db, deps: PoolFailoverDependencies<Result>) {
  const { scheduleBoundedRetryForRun, appendRunEvent } = deps;

  /** Null when the run used no failover pool or the host holds no limit evidence for its account. */
  async function outlookForRun(run: HeartbeatRun, agent?: Agent | null): Promise<PoolFailoverOutlook | null> {
    const context = parseObject(run.contextSnapshot);
    if (typeof parseObject(context.aiRouterSelection).poolId !== "string") return null;
    const owner = agent ?? (await db.select().from(agents).where(and(eq(agents.companyId, run.companyId), eq(agents.id, run.agentId))))[0];
    if (!owner) return null;
    const userId = run.responsibleUserId ?? (typeof context.responsibleUserId === "string" ? context.responsibleUserId : null);
    return aiConnectionRouterService(db, deps.pluginWorkerManager).failoverOutlook({
      companyId: run.companyId, agentId: run.agentId, userId, adapterType: owner.adapterType, contextSnapshot: context,
    });
  }

  /**
   * Schedules the automatic retry of a failed run. A provider usage limit on a
   * failover pool retries at once when another account can take the task, and
   * at the pool's earliest reset when none can. Every other failure, and every
   * caller that names its own retry, keeps the ordinary schedule.
   */
  async function scheduleRetryForRun(run: HeartbeatRun, agent: Agent, opts?: RetryOptions): Promise<Result> {
    if (opts === undefined && readHeartbeatRunErrorFamily(run) === "provider_quota") {
      // Failover only improves the schedule. A failed read must not lose the ordinary retry.
      const outlook = await outlookForRun(run, agent).catch((error: unknown) => {
        logger.warn({ err: error, runId: run.id }, "pool failover outlook failed; keeping the ordinary retry");
        return null;
      });
      if (outlook && (outlook.available || outlook.nextResetAt)) {
        const now = new Date();
        const delayMs = outlook.available ? FAILOVER_RETRY_DELAY_MS
          : Math.max(FAILOVER_RETRY_DELAY_MS, outlook.nextResetAt!.getTime() - now.getTime());
        const scheduled = await scheduleBoundedRetryForRun(run, agent, {
          now, retryReason: AI_CONNECTION_POOL_WAIT_RETRY_REASON,
          wakeReason: outlook.available ? AI_CONNECTION_POOL_FAILOVER_WAKE_REASON : "ai_connection_pool_retry",
          maxAttempts: (run.scheduledRetryAttempt ?? 0) + 1, delayMs,
        });
        if (scheduled.outcome === "scheduled") {
          await appendRunEvent(run, { eventType: "lifecycle", stream: "system", level: "warn",
            message: outlook.available
              ? "Provider usage limit reached; retrying on another pool account"
              : "Provider usage limit reached on every pool account; waiting for the earliest reset",
            payload: { poolId: outlook.poolId, failoverAvailable: outlook.available,
              nextResetAt: outlook.nextResetAt?.toISOString() ?? null } });
          return scheduled;
        }
      }
    }
    return scheduleBoundedRetryForRun(run, agent, opts);
  }

  return { outlookForRun, scheduleRetryForRun };
}
