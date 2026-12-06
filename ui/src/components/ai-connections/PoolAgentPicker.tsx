import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { isAiConnectionCompatible, type Agent, type AiConnectionList, type AiConnectionPool } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { AgentIdentity } from "@/components/AgentIdentity";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useToast } from "@/context/ToastContext";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { agentConnection, agentDefaultModel, bulkAgentHarness, bulkConnectionName, mapBulkAgents } from "@/lib/bulk-agent-settings";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

export function PoolAgentPicker({ pool, pools, agents, accounts, canAdd, onClose }: {
  pool: AiConnectionPool;
  pools: AiConnectionPool[];
  agents: Agent[];
  accounts?: AiConnectionList;
  canAdd: boolean;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const { pushToast } = useToast();
  const [search, setSearch] = useState("");
  const [changes, setChanges] = useState<Record<string, boolean>>({});
  const [failures, setFailures] = useState<Array<{ agent: string; message: string }>>([]);
  const [saving, setSaving] = useState(false);
  const rows = agents.filter(agent => agent.status !== "terminated" && agent.status !== "pending_approval").map(agent => {
    const binding = agentConnection(agent);
    const assigned = binding?.mode === "router" && binding.connectionId === pool.id;
    const connection = binding?.mode === "router" ? pools.find(item => item.id === binding.connectionId)?.name ?? "Connection pool" : bulkConnectionName(binding, accounts);
    const compatible = pool.members.some(member => isAiConnectionCompatible(member.binding, agent.adapterType,
      member.profile.model, member.profile.provider, member.profile.acpxAgent));
    const hostCredentials = agent.adapterType === "paperclip_runner" && agent.adapterConfig.homeMode === "preconfigured";
    const disabledReason = assigned ? null : hostCredentials ? "Uses host credentials"
      : !compatible ? "No compatible connection in this pool" : !canAdd ? "Enable the pool to add agents" : null;
    return { agent, binding, assigned, connection, disabledReason, selected: changes[agent.id] ?? assigned };
  }).sort((a, b) => a.agent.name.localeCompare(b.agent.name));
  const pending = rows.filter(row => row.selected !== row.assigned);
  const visible = rows.filter(row => row.agent.name.toLowerCase().includes(search.trim().toLowerCase()));

  async function save() {
    if (saving || !pending.length || pending.some(row => row.disabledReason)) return;
    setSaving(true);
    setFailures([]);
    try {
      const results = await mapBulkAgents(pending, ({ agent, binding, selected }) =>
        agentsApi.updateRuntimeSettings(agent.id, {
          harness: bulkAgentHarness(agent),
          expected: { model: agentDefaultModel(agent), aiConnection: binding ?? null },
          poolAssignment: { poolId: pool.id, assigned: selected },
        }, pool.companyId));
      const saved = new Map<string, Agent>();
      const errors: typeof failures = [];
      results.forEach((result, index) => {
        if (result.status === "fulfilled") saved.set(result.value.id, result.value);
        else errors.push({ agent: pending[index]!.agent.name, message: describeError(result.reason).body });
      });
      client.setQueryData<Agent[]>(queryKeys.agents.list(pool.companyId), current => current?.map(agent => saved.get(agent.id) ?? agent));
      await Promise.all([
        client.invalidateQueries({ queryKey: queryKeys.agents.list(pool.companyId) }),
        ...Array.from(saved.values()).flatMap(agent => [
          client.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.id) }),
          client.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.urlKey) }),
          client.invalidateQueries({ queryKey: queryKeys.agents.configRevisions(agent.id) }),
        ]),
      ]);
      setFailures(errors);
      if (errors.length === 0) {
        pushToast({ title: "Pool agents updated", tone: "success" });
        onClose();
      }
    } finally { setSaving(false); }
  }

  return <Dialog open onOpenChange={open => { if (!open && !saving) onClose(); }}>
    <DialogContent className={cn("sm:max-w-xl", ANALYTICS_MASK_CLASS)}>
      <DialogHeader>
        <DialogTitle>Manage agents</DialogTitle>
        <DialogDescription>Selected agents use {pool.name} as their AI connection. Selecting an agent here replaces its current connection.</DialogDescription>
      </DialogHeader>
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-3 size-4 text-muted-foreground" />
        <Input aria-label="Search agents" placeholder="Search agents…" value={search} onChange={event => setSearch(event.target.value)} className="pl-9" />
      </div>
      <div className="max-h-80 divide-y divide-border overflow-y-auto rounded-lg border border-border">
        {visible.map(({ agent, selected, assigned, connection, disabledReason }) =>
          <label key={agent.id} className="flex items-center gap-3 px-4 py-3 hover:bg-accent/50">
            <Checkbox aria-label={agent.name} checked={selected} disabled={saving || Boolean(disabledReason)}
              onCheckedChange={value => setChanges(current => ({ ...current, [agent.id]: value === true }))} />
            <span className="min-w-0 flex-1"><AgentIdentity agent={agent} size="sm" /></span>
            <span className="text-right text-xs text-muted-foreground">{disabledReason ?? (assigned ? "In this pool" : connection)}</span>
          </label>
        )}
        {visible.length === 0 && <p className="px-4 py-6 text-sm text-muted-foreground">{rows.length ? "No matching agents." : "No agents available."}</p>}
      </div>
      {pending.some(row => !row.selected) && <p className="text-sm text-muted-foreground">Removed agents return to their configured harness and local credentials.</p>}
      {failures.length > 0 && <div role="alert" className="space-y-1 text-sm text-destructive">
        {failures.map(({ agent, message }) => <p key={agent}>{agent}: {message}</p>)}
      </div>}
      <div className="flex justify-between gap-3">
        <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>Cancel</Button>
        <Button type="button" disabled={saving || pending.length === 0 || pending.some(row => row.disabledReason)} onClick={() => void save()}>{saving ? "Saving…" : "Save agent selection"}</Button>
      </div>
    </DialogContent>
  </Dialog>;
}
