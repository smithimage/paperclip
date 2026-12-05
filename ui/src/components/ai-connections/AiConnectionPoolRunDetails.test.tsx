// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { AiConnectionRouterSelection } from "@paperclipai/shared";
import { AiConnectionPoolRunDetails } from "./AiConnectionPoolRunDetails";
import { replayLeaks } from "@/lib/analytics/replay-recording.test-utils";

afterEach(() => { document.body.innerHTML = ""; });

it("masks the pinned pool account name in session replay", () => {
  document.body.innerHTML = renderToStaticMarkup(<AiConnectionPoolRunDetails context={{
    aiRouterSelection: { binding: { provider: "anthropic" }, runtimeConfig: { model: "claude-sonnet" }, notes: [] },
    aiConnection: { accountName: "Juniper Ops Pool Account", connectionId: "connection" },
  }} />);
  expect(replayLeaks("Juniper Ops Pool Account")).toEqual({ rendered: true, recorded: false });
  expect(replayLeaks("claude-sonnet")).toEqual({ rendered: true, recorded: true });
});

const selection: AiConnectionRouterSelection = {
  poolId: "pool", memberId: "codex-member", notes: [],
  binding: { mode: "delegated", provider: "openai", method: "subscription", connectionId: "connection", grantId: "grant" },
  runtimeConfig: { provider: "codex", model: "gpt-5.6-sol" },
};
const render = (aiRouterSelection: AiConnectionRouterSelection) => renderToStaticMarkup(
  <AiConnectionPoolRunDetails context={{ aiRouterSelection, aiConnection: { accountName: "Team ChatGPT" } }} />);

describe("AiConnectionPoolRunDetails", () => {
  it("shows the account a pool run used and nothing about failover for an ordinary run", () => {
    const html = render(selection);
    expect(html).toContain("Task-pinned pool account · Team ChatGPT");
    expect(html).not.toContain("Failover");
    expect(html).not.toContain("fallback account");
  });

  it("explains the run in which the task moved to another account", () => {
    const html = render({ ...selection,
      transition: { kind: "failover", fromMemberId: "claude-member", toMemberId: "codex-member", fromProvider: "anthropic", toProvider: "openai", at: "2026-12-05T10:00:00.000Z" },
      failover: { homeMemberId: "claude-member", fromMemberId: "claude-member", resetAt: "2026-12-05T15:00:00.000Z", resetReported: true, sourceRunId: null, movedAt: "2026-12-05T10:00:00.000Z" } });
    expect(html).toContain("Failover · Claude reached its usage limit, so this run continued the task on OpenAI in a fresh session.");
    expect(html).toContain("Running on a fallback account.");
    expect(html).not.toContain("estimated");
  });

  it("marks a reset the provider did not report as estimated", () => {
    const html = render({ ...selection,
      failover: { homeMemberId: "claude-member", fromMemberId: "claude-member", resetAt: "2026-12-05T11:00:00.000Z", resetReported: false, sourceRunId: null, movedAt: "2026-12-05T10:00:00.000Z" } });
    expect(html).toContain("usage limit resets, estimated ");
  });

  it("explains the run in which the task returned to its first account", () => {
    const html = render({ ...selection,
      transition: { kind: "failback", fromMemberId: "codex-member", toMemberId: "claude-member", fromProvider: "openai", toProvider: "anthropic", at: "2026-12-05T15:01:00.000Z" } });
    expect(html).toContain("Failback · The usage limit reset");
    expect(html).not.toContain("Running on a fallback account.");
  });
});
