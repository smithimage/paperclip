import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";
import { routeOrderedFailover } from "./policy.js";

/**
 * The plugin keeps no state. The host owns the evidence that an account is
 * out of usage and owns every move of a started task; this worker only ranks
 * the accounts the host offers.
 */
const plugin = definePlugin({
  async setup(ctx) {
    ctx.logger.info("Ordered failover AI connection router is ready");
  },

  async onRouteAiConnection(request) {
    return routeOrderedFailover(request);
  },

  async onHealth() {
    return { status: "ok", message: "Ordered failover router is running" };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
