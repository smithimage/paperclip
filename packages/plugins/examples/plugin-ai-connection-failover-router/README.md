# Ordered failover AI connection router

An open-source router for [experimental AI connection pools](../../../../doc/connections/AI-CONNECTION-ROUTERS.md).
It uses the accounts of a pool in the order you arranged them:

1. A new task starts on the first account that is available.
2. When that account reaches its provider usage limit, the task continues on the
   next account.
3. When the first account's limit resets, the task returns to it.
4. When every account is out of usage, work waits for the earliest reset.

Steps 2 to 4 need the pool's **Move started tasks to the next connection at a
usage limit** setting (`failover: true`). Without it, this router only picks the
account for new tasks, and a started task waits on its own account.

## What the plugin decides, and what the host decides

The plugin only ranks the accounts that the host offers. The host:

- offers only accounts that the task's responsible user and agent may use;
- removes every account for which it holds provider usage-limit evidence;
- decides when a started task may move, and records each move in the activity log.

So the plugin keeps no state, reads no credentials, and needs only the
`ai.connections.route` capability.

In a **usage aware** pool (Advanced → Skip connections near their usage limit)
the plugin also skips an account whose provider-reported account-wide usage is at
or over the pool's threshold, unless the account has usable overage.

## Install on a self-hosted instance

```sh
# 1. Build the plugin (from the repository root, after `pnpm install`)
pnpm --dir packages/plugins/examples/plugin-ai-connection-failover-router build

# 2. Install it from its folder
pnpm paperclipai plugin install ./packages/plugins/examples/plugin-ai-connection-failover-router

# 3. Enable experimental AI connection routing (instance admin)
curl -X PATCH "$PAPERCLIP_URL/api/instance/settings/experimental" \
  -H "Content-Type: application/json" \
  -d '{"enableAiConnectionRouters": true}'
```

Step 3 needs an instance admin. A `local_trusted` instance accepts the request
as shown. An authenticated instance needs your board session or API key on the
request.

Then, in the board:

1. Add your AI accounts under **Connectors**, for example a Claude subscription
   and a ChatGPT subscription.
2. **Connectors → AI connection pool (ordered failover) → Add connection pool**.
   Select the accounts and put them in priority order.
3. Open the pool. Select **Enable this pool** and, under **Advanced**, **Move
   started tasks to the next connection at a usage limit**.
4. In each agent's runtime settings, select the pool as its AI connection.

Failover between providers, for example Claude to ChatGPT and back, needs an
agent on Paperclip Runner (**Upgrade to Paperclip Runner** in the agent's
settings). A legacy `claude_local` or `codex_local` agent runs one provider's
harness, so it can use only the accounts of its own provider. The agent's
settings and the run details show a warning in that case.

## Develop

```sh
pnpm --dir packages/plugins/examples/plugin-ai-connection-failover-router test
pnpm --dir packages/plugins/examples/plugin-ai-connection-failover-router typecheck
```

The package is not a member of the pnpm workspace, so it adds nothing to the
root `pnpm-lock.yaml`. The root `postinstall` links `@paperclipai/plugin-sdk`
into it, and it uses the repository's own `esbuild`, `typescript`, and `vitest`.

The host tests that drive this policy are in
`server/src/__tests__/ai-connection-pool-failover.test.ts`.
