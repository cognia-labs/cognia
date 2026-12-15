import { existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parse } from "jsonc-parser"

import { cliEsbuildOptions, cliRuntimeDependencies, loadEsbuild } from "../build/esbuild-shared.mjs"
import { ensureModuleRegistries } from "../build/gen-module-registry.mjs"
import { tsIsReexportOnly } from "./check-colocated-tests.mjs"

// The host keeps source-compatible paths for extracted plugin contract types.
// Do not turn the whole types tree into entries: a file with its own behavior
// or without a corresponding contract must still have a real consumer.
export function contractFacades(root) {
  const owner = join(root, "packages/plugin-contract/src")
  return globSync("types/**/*.ts", { cwd: owner })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => {
      const host = join(root, file)
      if (!existsSync(host)) return false
      const source = readFileSync(host, "utf8")
      const target = "@cognia/plugin-contract/" + file.slice(0, -3)
      return tsIsReexportOnly(source) && source.includes(`export * from "${target}"`)
    })
}

// Knip attributes shared host imports to the root package. The shipped CLI
// must install every external used by its own esbuild output, even if the
// original import belongs to lib/ or a lazily loaded workspace package.
async function cliEntry(root) {
  ensureModuleRegistries(root)
  const entry = join(root, "cli/src/cli/entry.ts")
  const outdir = join(root, "cli/.cache")
  const esbuild = await loadEsbuild()
  const { metafile } = await esbuild.build({
    ...cliEsbuildOptions({ root, entry, outdir, entryNames: "cognia-agent" }),
    write: false,
    metafile: true,
    logLevel: "warning",
  })
  const imports = cliRuntimeDependencies(metafile).map((name) => `import ${JSON.stringify(name)}`)
  mkdirSync(outdir, { recursive: true })
  writeFileSync(join(outdir, "knip-runtime.mjs"), imports.join("\n") + "\n")
  return ".cache/knip-runtime.mjs"
}

export default async function knipConfig() {
  const root = join(import.meta.dirname, "../..")
  const errors = []
  const config = parse(readFileSync(join(root, "knip.jsonc"), "utf8"), errors, {
    allowTrailingComma: true,
  })
  if (errors.length) throw new Error(`Invalid knip.jsonc at offset ${errors[0].offset}`)
  config.workspaces["."].entry.push(...contractFacades(root))
  config.workspaces.cli.entry.push(await cliEntry(root))
  return config
}
