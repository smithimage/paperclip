import { describe, expect, it } from "vitest";
import { aiConnectionPoolAccountsOutsideHarness, type AiConnectionPoolMember } from "./ai-connection-router.js";

const member = (provider: "anthropic" | "openai", index: number): AiConnectionPoolMember => ({
  id: `00000000-0000-4000-8000-00000000000${index}`,
  binding: { mode: "delegated", provider, method: "subscription",
    connectionId: `10000000-0000-4000-8000-00000000000${index}`, grantId: `20000000-0000-4000-8000-00000000000${index}` },
  profile: provider === "openai" ? { provider: "codex", model: "gpt-5.6-sol" } : { provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-5" },
});
const members = [member("anthropic", 1), member("openai", 2), member("openai", 3)];

describe("aiConnectionPoolAccountsOutsideHarness", () => {
  it("counts no account for Paperclip Runner, which selects the harness of each account", () => {
    expect(aiConnectionPoolAccountsOutsideHarness({ members, failover: true }, "paperclip_runner")).toBe(0);
  });

  it("counts the accounts of other providers for a legacy runner", () => {
    expect(aiConnectionPoolAccountsOutsideHarness({ members, failover: true }, "claude_local")).toBe(2);
    expect(aiConnectionPoolAccountsOutsideHarness({ members, failover: true }, "codex_local")).toBe(1);
  });

  it("counts no account for a pool without failover, where a task never moves", () => {
    expect(aiConnectionPoolAccountsOutsideHarness({ members }, "claude_local")).toBe(0);
  });
});
