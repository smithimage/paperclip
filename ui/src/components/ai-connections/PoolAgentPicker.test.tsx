// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent, AiConnectionPool } from "@paperclipai/shared";
import { expect, it, vi } from "vitest";
import { PoolAgentPicker } from "./PoolAgentPicker";

const updateRuntimeSettings = vi.hoisted(() => vi.fn());
const pushToast = vi.hoisted(() => vi.fn());
vi.mock("@/api/agents", () => ({ agentsApi: { updateRuntimeSettings } }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ pushToast }) }));

it("shows current membership and saves the selected additions and removals", async () => {
  const pool = {
    id: "9d289c9a-f0d2-48df-a04f-e52484711bcf", companyId: "company-one", name: "Team pool", enabled: true,
    members: [{ id: "member", binding: { mode: "delegated", provider: "anthropic", method: "subscription", connectionId: "account", grantId: "grant" },
      profile: { provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-5" } }],
  } as AiConnectionPool;
  const binding = { mode: "router", connectionId: pool.id } as const;
  const ceo = { id: "ceo", urlKey: "ceo", name: "CEO", status: "idle", adapterType: "claude_local",
    adapterConfig: { model: "claude-fable-5-2" }, runtimeConfig: { aiConnection: binding } } as Agent;
  const engineer = { ...ceo, id: "engineer", urlKey: "engineer", name: "Engineer", runtimeConfig: {} };
  const unsupported = { ...engineer, id: "unsupported", name: "External runner", adapterType: "process" };
  const onClose = vi.fn();
  const client = new QueryClient();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  updateRuntimeSettings.mockImplementation(async (id: string) => id === ceo.id
    ? { ...ceo, runtimeConfig: {} }
    : { ...engineer, runtimeConfig: { aiConnection: binding } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => {
      root.render(<QueryClientProvider client={client}><PoolAgentPicker
        pool={pool} pools={[pool]} agents={[ceo, engineer, unsupported]} canAdd onClose={onClose} />
      </QueryClientProvider>);
    });
    const checkbox = (name: string) => document.querySelector<HTMLButtonElement>(`[role="checkbox"][aria-label="${name}"]`)!;
    expect(checkbox("CEO").getAttribute("aria-checked")).toBe("true");
    expect(checkbox("Engineer").getAttribute("aria-checked")).toBe("false");
    expect(checkbox("External runner").disabled).toBe(true);
    await act(async () => { checkbox("CEO").click(); checkbox("Engineer").click(); });
    expect(document.body.textContent).toContain("Removed agents return to their configured harness and local credentials.");
    await act(async () => {
      Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Save agent selection")!.click();
    });
    expect(updateRuntimeSettings).toHaveBeenCalledTimes(2);
    expect(updateRuntimeSettings).toHaveBeenCalledWith("ceo", {
      harness: "claude_local", expected: { model: "claude-fable-5-2", aiConnection: binding },
      poolAssignment: { poolId: pool.id, assigned: false },
    }, pool.companyId);
    expect(updateRuntimeSettings).toHaveBeenCalledWith("engineer", {
      harness: "claude_local", expected: { model: "claude-fable-5-2", aiConnection: null },
      poolAssignment: { poolId: pool.id, assigned: true },
    }, pool.companyId);
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    client.clear();
    host.remove();
  }
});
