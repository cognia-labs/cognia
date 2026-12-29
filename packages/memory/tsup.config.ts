import { defineConfig } from "tsup"

// @cognia/memory is a truly-standalone core: after extraction it has ZERO `@/`
// app imports (the DB/LLM/settings couplings stay app-side and are passed in via
// the existing deps interfaces). The only externals are the compiled sibling
// `@cognia/*` packages. Source-only primitives are bundled.
// A green build here is the invariant that
// guards against a future `@/` leak sneaking back in.
export default defineConfig({
  // The public entries, and nothing else.
  entry: ["src/index.ts", "src/{types,retrieve,write,lifecycle,eval}/index.ts"],
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  target: "es2017",
  external: [/^@cognia\/(?!primitives(?:\/|$))/],
  noExternal: ["@cognia/primitives"],
})
