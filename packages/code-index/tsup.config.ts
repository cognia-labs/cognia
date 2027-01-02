import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { defineConfig } from "tsup"

// The app, the CLI and its bundlers read `src/` through tsconfig `paths`. This build
// is for whoever runs the package from `node_modules`, where Node strips no types:
// the sidecar, which links it.
//
// A linked copy is staged without the package's own `node_modules` on Windows, so
// what is plain JavaScript is compiled in. web-tree-sitter stays an import: it finds
// its WebAssembly runtime beside itself.
export default defineConfig({
  entry: ["src/index.ts", "src/worker.ts"],
  format: ["esm"],
  splitting: true,
  noExternal: ["enhanced-resolve", "get-tsconfig", "ignore", "mdast-util-from-markdown"],
  external: ["web-tree-sitter"],
  // enhanced-resolve is CommonJS and requires Node's own modules.
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
  dts: false,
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
})
