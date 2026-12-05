import { AI_CONNECTION_CAPABILITIES, type AiConnectionRouterSelection, type AiProvider } from "@paperclipai/shared";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn, formatDateTime } from "@/lib/utils";

const providerName = (provider: string) => AI_CONNECTION_CAPABILITIES[provider as AiProvider]?.name ?? provider;

export function AiConnectionPoolRunDetails({ context }: { context: Record<string, unknown> | null }) {
  const selection = context?.aiRouterSelection as AiConnectionRouterSelection | undefined;
  if (!selection) return null;
  const account = context?.aiConnection as { accountName?: string; connectionId?: string } | undefined;
  const config = selection.runtimeConfig;
  const effort = config.modelReasoningEffort ?? config.reasoningEffort ?? config.effort ?? config.variant;
  const { transition, failover } = selection;
  return <div className="rounded-lg border p-4 text-sm space-y-1">
    <p className={cn("font-medium", ANALYTICS_MASK_CLASS)}>Task-pinned pool account · {account?.accountName ?? account?.connectionId ?? "Selected account"}</p>
    <p>{[selection.binding.provider, config.provider, config.acpxAgent, config.model, effort].filter(Boolean).map(String).join(" · ")}</p>
    {selection.notes.length > 0 && <p className="text-muted-foreground">{selection.notes.join(" ")}</p>}
    {transition?.kind === "failover" && <p className="font-medium">Failover · {providerName(transition.fromProvider)} reached its usage limit, so this run continued the task on {providerName(transition.toProvider)} in a fresh session.</p>}
    {transition?.kind === "failback" && <p className="font-medium">Failback · The usage limit reset, so this run returned the task to its first account in a fresh session.</p>}
    {failover && <p className="text-muted-foreground">Running on a fallback account. The task returns to its first account after its usage limit resets, {failover.resetReported ? "" : "estimated "}{formatDateTime(failover.resetAt)}.</p>}
  </div>;
}
