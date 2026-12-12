import { browserAccumulator } from "./scripts/browser-accumulator";
import { defineBuildConfig } from "unbuild";

export default defineBuildConfig({
  hooks: {
    "rollup:options"(_ctx, options) {
      options.plugins.unshift(browserAccumulator);
    },
  },
  entries: ["src/index"],
  declaration: true,
  rollup: {
    emitCJS: false,
  },
  externals: ["vue", "ai", "@ai-sdk/vue", "agents", "agents/client", "agents/chat"],
});
