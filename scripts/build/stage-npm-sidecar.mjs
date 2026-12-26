#!/usr/bin/env node
/**
 * Put the sidecar into the npm package `@cognia/agent-cli`.
 *
 * In this repository `cli/dist` finds the live `sidecar/` by walking up. An
 * installed package has no repository above it, so it carries a bundled host in
 * `dist/sidecar/`. It is there only while the package is packed: `prepack` runs
 * this script and `postpack` runs it with `--clean`, because a copy left behind
 * would be found before the live sidecar and freeze every local run at the date
 * of the last pack.
 *
 * What cannot be bundled (native addons, the Claude runtime, the AST search
 * binary) is a dependency of the package, so npm installs the build that fits
 * the machine. `NPM_SIDECAR_PACKAGES` is that list and `cli/package.json` has to
 * declare all of it.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import {
  bundleSidecarEntries,
  stageCodeGraphFiles,
  stageSandboxChild,
  stageWebcloneRunner,
} from "./lib/bundle-sidecar.mjs"
import { pruneSidecarResidue } from "./lib/prune-sidecar-residue.mjs"

/** Imports the bundled host keeps; npm resolves them from the package. */
export const NPM_SIDECAR_EXTERNALS = [
  "@anthropic-ai/claude-agent-sdk",
  "better-sqlite3",
  "node-pty",
  "pdfjs-dist",
  "web-tree-sitter",
]

/** Every package the host needs at run time: its imports, their peers and the AST search binary. */
export const NPM_SIDECAR_PACKAGES = [
  ...NPM_SIDECAR_EXTERNALS,
  "@anthropic-ai/sdk",
  "@modelcontextprotocol/sdk",
  "zod",
  "@ast-grep/cli",
]

/** Packages the host needs that the published manifest would not install. */
export function undeclaredSidecarPackages(manifest) {
  const declared = { ...manifest.dependencies, ...manifest.optionalDependencies }
  return NPM_SIDECAR_PACKAGES.filter((name) => !Object.hasOwn(declared, name))
}

export async function stageNpmSidecar({
  root,
  outDir = path.join(root, "cli/dist"),
  manifest = JSON.parse(fs.readFileSync(path.join(root, "cli/package.json"), "utf8")),
}) {
  const undeclared = undeclaredSidecarPackages(manifest)
  if (undeclared.length > 0) {
    throw new Error(`cli/package.json does not declare ${undeclared.join(", ")}, which the sidecar needs`)
  }
  if (!fs.existsSync(path.join(outDir, "cognia-agent.mjs"))) {
    throw new Error(`${path.relative(root, outDir)} has no CLI bundle, run pnpm cli:build`)
  }
  pruneSidecarResidue({ outDir })
  const sidecar = path.join(outDir, "sidecar")
  fs.mkdirSync(sidecar, { recursive: true })
  await bundleSidecarEntries({ root, outDir: sidecar, external: NPM_SIDECAR_EXTERNALS })
  await stageSandboxChild({ root, outDir: sidecar })
  await stageWebcloneRunner({ root, outDir: sidecar })
  if (stageCodeGraphFiles({ root, outDir: sidecar }).length === 0) {
    throw new Error("no code graph grammars, run node scripts/build/copy-codegraph-grammars.mjs")
  }
  return sidecar
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
  if (process.argv.includes("--clean")) {
    pruneSidecarResidue({ outDir: path.join(root, "cli/dist") })
  } else {
    const dir = await stageNpmSidecar({ root })
    console.error(`stage-npm-sidecar: wrote ${path.relative(root, dir)}`)
  }
}
