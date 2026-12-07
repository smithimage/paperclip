import { and, eq, isNull } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, issueComments, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { parseObject } from "../../adapters/utils.js";
import { allowsIssueInteractionWake, deriveCommentId } from "../../modules/run-dispatch/domain/wake-context.js";
import { ISSUE_TREE_CONTROL_INTERACTION_WAKE_REASONS } from "../issue-tree-control.js";
import { verifyBlockerStallWake } from "../recovery/blocker-stall-wakeups.js";
import { readTaskRetryIntent } from "../task-retry.js";
import { NATIVE_PROVIDER_USAGE_LIMIT, PROVIDER_LIMIT_RESUME_KEY_PREFIX } from "./provider-limit-resume.js";

/** A quota Retry can continue the same bounded interaction that was admitted
 * before the provider stopped. Its receipt alone grants no dependency bypass. */
export async function verifyQuotaRetryDependencyWake(db: Db, input: {
  companyId: string;
  issueId: string;
  agentId: string;
  context: unknown;
  runId?: string;
}): Promise<boolean> {
  const requestId = parseObject(input.context).taskRetryRequestId;
  if (typeof requestId !== "string" || !isUuidLike(requestId)) return false;
  const [wake] = await db.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, input.companyId), eq(agentWakeupRequests.id, requestId),
    eq(agentWakeupRequests.agentId, input.agentId), eq(agentWakeupRequests.reason, "task_retry"),
    eq(agentWakeupRequests.requestedByActorType, "user"),
  )).limit(1);
  const retry = readTaskRetryIntent(wake?.payload);
  if (!wake || wake.runId !== (input.runId ?? null) || wake.payload?.issueId !== input.issueId
    || retry?.initiatedBy !== "provider_limit_reset" || retry.generationId !== wake.id
    || retry.actorId !== wake.requestedByActorId || retry.canonicalIntentId
    || wake.idempotencyKey !== `task-retry:${PROVIDER_LIMIT_RESUME_KEY_PREFIX}${retry.sourceRunId}`) return false;
  const [source] = await db.select({
    issueId: heartbeatRuns.issueId, nativeIssueId: heartbeatRuns.nativeIssueId, context: heartbeatRuns.contextSnapshot,
    wakeActorType: agentWakeupRequests.requestedByActorType, wakeActorId: agentWakeupRequests.requestedByActorId,
  }).from(heartbeatRuns).leftJoin(agentWakeupRequests, and(
    eq(agentWakeupRequests.companyId, heartbeatRuns.companyId), eq(agentWakeupRequests.id, heartbeatRuns.wakeupRequestId),
  )).where(and(
    eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, retry.sourceRunId),
    eq(heartbeatRuns.agentId, input.agentId), eq(heartbeatRuns.runtimeMode, "native"),
    eq(heartbeatRuns.status, "failed"), eq(heartbeatRuns.errorCode, NATIVE_PROVIDER_USAGE_LIMIT),
  )).limit(1);
  if (!source || (source.nativeIssueId ?? source.issueId ?? source.context?.issueId) !== input.issueId
    || source.context?.dependencyBlockedInteraction !== true) return false;

  if (await verifyBlockerStallWake(db, { companyId: input.companyId, issueId: input.issueId,
    contextSnapshot: source.context, requestedByActorType: source.wakeActorType })) return true;

  const commentId = deriveCommentId(source.context);
  if (source.wakeActorType !== "user" || !source.wakeActorId || !commentId || !isUuidLike(commentId)
    || !allowsIssueInteractionWake(source.context, ISSUE_TREE_CONTROL_INTERACTION_WAKE_REASONS)) return false;
  const [comment] = await db.select({ id: issueComments.id }).from(issueComments).where(and(
    eq(issueComments.companyId, input.companyId), eq(issueComments.issueId, input.issueId), eq(issueComments.id, commentId),
    eq(issueComments.authorType, "user"), eq(issueComments.authorUserId, source.wakeActorId), isNull(issueComments.deletedAt),
  )).limit(1);
  return Boolean(comment);
}
