import { createRequire } from "node:module";
import { rollup } from "rollup";

// The agents/chat barrel initializes Node's AsyncLocalStorage. Tree-shake the
// public re-export in isolation so browsers load only the chunk builder.
export const browserAccumulator = {
  name: "browser-accumulator",
  async load(id: string) {
    if (!id.endsWith("/src/stream-accumulator.ts")) return;
    const require = createRequire(import.meta.url);
    const bundle = await rollup({
      input: id,
      treeshake: { moduleSideEffects: false },
      external: (source) => !source.startsWith(".") && !source.startsWith("/") && source !== "agents/chat",
      plugins: [{
        name: "resolve-chat",
        resolveId: (source) => source === "agents/chat" ? require.resolve(source) : null,
      }],
    });
    try {
      const { output: [chunk] } = await bundle.generate({ format: "es" });
      if (chunk.imports.length) throw new Error(`Unexpected accumulator dependencies: ${chunk.imports.join(", ")}`);
      return chunk.code;
    } finally {
      await bundle.close();
    }
  },
};
