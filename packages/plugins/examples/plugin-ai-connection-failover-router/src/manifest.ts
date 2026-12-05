import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

const manifest: PaperclipPluginManifestV1 = {
  id: "paperclipai.plugin-ai-connection-failover-router",
  apiVersion: 1,
  version: "0.1.0",
  displayName: "Ordered failover AI connection router",
  description: "Open-source router for AI connection pools: use the first account in the pool's order, and the next one when an account is out of usage.",
  author: "Paperclip",
  categories: ["connector"],
  capabilities: ["ai.connections.route"],
  aiConnectionRouter: {
    name: "AI connection pool (ordered failover)",
    description: "Use saved AI accounts in a fixed order. When an account reaches its usage limit, work continues on the next one and returns after the reset.",
  },
  entrypoints: { worker: "./dist/worker.js" },
};

export default manifest;
