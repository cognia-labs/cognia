// Stage the product's built-in hook scripts into a CLI layout (ADR-0040,
// 2026-11-24 amendment).
//
// Every install keeps them at `<install root>/hooks/builtin/`: the desktop
// through Tauri's resource bundle, the CLI layouts (Bun binary, Node/pkg dist,
// the headless brain image, the npm dist) through this step. The CLI resolves
// them only there (`cli/src/hooks/builtin-hooks-dir.ts`) and the headless
// `cognia-server` reads the brain layout's copy, so a layout built without this
// step runs no built-in hook at all.
//
// The script set comes from the shared lockstep table both registries are
// pinned to, so a script the registry runs but the repo lacks fails the build
// here rather than at the first hook in an installed product.

import fs from "node:fs"
import path from "node:path"

export const BUILTIN_HOOKS_RELATIVE = path.join("hooks", "builtin")

/** Each distinct script the lockstep table names, in table order. */
export function builtinHookScripts(root) {
  const table = JSON.parse(
    fs.readFileSync(path.join(root, "hooks", "builtin-hooks.lockstep.json"), "utf8")
  )
  return [...new Set(table.hooks.map((hook) => hook.script))]
}

/**
 * Copy every built-in hook script into `<outDir>/hooks/builtin/`, replacing
 * whatever an earlier build left there. Returns the staged directory.
 */
export function stageBuiltinHooks({ root, outDir }) {
  const sourceDir = path.join(root, BUILTIN_HOOKS_RELATIVE)
  const scripts = builtinHookScripts(root)
  const missing = scripts.filter((script) => !fs.existsSync(path.join(sourceDir, script)))
  if (missing.length > 0) {
    throw new Error(
      `stage-builtin-hooks: ${sourceDir} lacks ${missing.join(", ")} named by hooks/builtin-hooks.lockstep.json`
    )
  }
  const destDir = path.join(outDir, BUILTIN_HOOKS_RELATIVE)
  fs.rmSync(destDir, { recursive: true, force: true })
  fs.mkdirSync(destDir, { recursive: true })
  for (const script of scripts) {
    fs.copyFileSync(path.join(sourceDir, script), path.join(destDir, script))
  }
  return destDir
}
