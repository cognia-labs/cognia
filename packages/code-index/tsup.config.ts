import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { defineConfig } from "tsup"

// The app, the CLI and its bundlers read `src/` through tsconfig `paths`. This build
// is for whoever runs the package from `node_modules`, where Node strips no types.
// It has two forms:
//
// - Plain, for the sidecar, which links the package. On Windows a linked copy is
//   staged without the package's own `node_modules`, so what is plain JavaScript is
//   compiled in. web-tree-sitter stays an import: it finds its WebAssembly runtime
//   beside itself.
// - With `--dts`, to be packed: types are written, and dependencies stay imports,
//   because npm installs them.
export default defineConfig(({ dts }) => ({
  entry: ["src/index.ts", "src/worker.ts"],
  format: ["esm"],
  splitting: true,
  external: ["web-tree-sitter"],
  ...(dts
    ? {}
    : {
        noExternal: ["enhanced-resolve", "get-tsconfig", "ignore", "mdast-util-from-markdown"],
        // enhanced-resolve is CommonJS and requires Node's own modules.
        banner: {
          js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
        },
      }),
  sourcemap: false,
  clean: true,
  target: "node24",
  platform: "node",
  // `node:sqlite` has no name without it.
  removeNodeProtocol: false,
  async onSuccess() {
    const { GRAMMAR_KEYS, grammarFile } = await import("./src/languages/index.ts")
    const wasms = path.dirname(
      createRequire(import.meta.url).resolve("tree-sitter-wasms/package.json")
    )
    fs.mkdirSync("dist/grammars", { recursive: true })
    for (const file of GRAMMAR_KEYS.map(grammarFile))
      fs.copyFileSync(path.join(wasms, "out", file), path.join("dist/grammars", file))
  },
}))
