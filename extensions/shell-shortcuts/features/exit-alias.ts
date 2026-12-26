import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function exitAliasExtension(pi: ExtensionAPI) {
  pi.registerCommand("exit", {
    description: "Alias for /quit",
    handler: async (_args, ctx) => {
      // Match /quit: abort any streaming run before shutting down.
      if (!ctx.isIdle()) ctx.abort();
      ctx.shutdown();
    },
  });
}
