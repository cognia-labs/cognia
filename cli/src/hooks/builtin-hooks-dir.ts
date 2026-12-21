/**
 * Where the CLI finds the product's built-in hook scripts, and how it runs them
 * (ADR-0040, 2026-11-24 amendment).
 *
 * The scripts are product code, so they resolve only from locations the
 * install owns. Never the process cwd, and never a directory found by walking
 * up from it: a project could otherwise ship a `hooks/builtin/` of its own and
 * have it run as the product's guard. Every layout keeps them at
 * `<install root>/hooks/builtin/`:
 *
 *   - a standalone binary (Bun or pkg): the executable's directory;
 *   - a bundled `cli.mjs` / `cognia-agent.mjs` (the headless Node backend layout, the
 *     npm dist): the bundle's own directory, which is either this module's
 *     directory or its parent when code-split into `<install root>/chunks/`;
 *   - a source checkout: the repo root, when this module still sits at
 *     `<repo>/cli/src/hooks/`.
 *
 * The scripts run with the CLI's own runtime rather than a `node` looked up on
 * PATH: a standalone binary re-executes itself in {@link BUILTIN_HOOK_FLAG}
 * mode, and a Node process runs them with its own executable.
 */

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { builtinHookScripts } from "../../../lib/ai/agent/execution/hooks/builtin-hooks"
import { BUILTIN_HOOK_FLAG } from "../cli/role"
import { isPackaged } from "../runtime/packaged"

export { BUILTIN_HOOK_FLAG }

export interface BuiltinHooksDirOptions {
  /** Running executable; defaults to `process.execPath`. */
  execPath?: string
  /** Whether this process is a standalone binary; defaults to {@link isPackaged}. */
  packaged?: boolean
  /** Directory of the module doing the lookup; defaults to this module's. */
  moduleDir?: string
  /** File probe; defaults to `fs.existsSync`. */
  exists?: (file: string) => boolean
}

function moduleDirectory(): string {
  try {
    return path.dirname(fileURLToPath(import.meta.url))
  } catch {
    // CJS (ts-jest) — the module still has a real path.
    return typeof __dirname === "string" ? __dirname : ""
  }
}

/**
 * The install-owned directories that may hold the scripts, most specific
 * first. Pure apart from the defaults it fills in.
 */
export function builtinHooksDirCandidates(options: BuiltinHooksDirOptions = {}): string[] {
  const packaged = options.packaged ?? isPackaged()
  const moduleDir = options.moduleDir ?? moduleDirectory()
  const candidates: string[] = []
  const pushUnique = (candidate: string) => {
    if (!candidates.includes(candidate)) candidates.push(candidate)
  }
  if (packaged) {
    pushUnique(path.resolve(path.dirname(options.execPath ?? process.execPath), "hooks", "builtin"))
  }
  if (moduleDir) {
    const resolvedModuleDir = path.resolve(moduleDir)
    const sourceSuffix = path.join("cli", "src", "hooks")
    if (resolvedModuleDir.endsWith(path.sep + sourceSuffix)) {
      pushUnique(path.resolve(resolvedModuleDir, "..", "..", "..", "hooks", "builtin"))
    } else if (path.basename(resolvedModuleDir) === "chunks") {
      // Code-split ESM CLI layouts (`build-cli-binary.mjs` with `splitting: true`)
      // emit dynamic chunks under `<install root>/chunks/*.mjs` while staging
      // built-in hooks at `<install root>/hooks/builtin/`.
      pushUnique(path.resolve(resolvedModuleDir, "..", "hooks", "builtin"))
      pushUnique(path.join(resolvedModuleDir, "hooks", "builtin"))
    } else {
      pushUnique(path.join(resolvedModuleDir, "hooks", "builtin"))
    }
  }
  return candidates
}

export interface BuiltinHooksDirResolution {
  /** The first candidate holding every registry script, if any. */
  dir: string | null
  /**
   * Where the scripts were expected: `dir` when found, else the first
   * candidate, so hooks still point at the install and a missing script fails
   * loudly when it runs instead of the guard silently disappearing. `null`
   * only when there is no install location at all.
   */
  expected: string | null
}

/** Locate the built-in hook script directory of this install. */
export function resolveBuiltinHooksDir(
  options: BuiltinHooksDirOptions = {}
): BuiltinHooksDirResolution {
  const exists = options.exists ?? fs.existsSync
  const candidates = builtinHooksDirCandidates(options)
  const scripts = builtinHookScripts()
  const dir =
    candidates.find((candidate) =>
      scripts.every((script) => exists(path.join(candidate, script)))
    ) ?? null
  return { dir, expected: dir ?? candidates[0] ?? null }
}

/**
 * The argv prefix that runs one built-in script with this process's own
 * runtime; the script path is appended after it.
 */
export function builtinHookLauncher(options: BuiltinHooksDirOptions = {}): string[] {
  const execPath = options.execPath ?? process.execPath
  return (options.packaged ?? isPackaged()) ? [execPath, BUILTIN_HOOK_FLAG] : [execPath]
}

/**
 * Run one built-in script in this process: the standalone binary's
 * {@link BUILTIN_HOOK_FLAG} mode. Only a registry script inside this install's
 * resolved directory runs, so the flag is not a general script runner. The
 * script owns the exit code (0 allow, 2 block); a refusal here exits 1, a hook
 * error rather than a decision.
 */
export async function runBuiltinHookScript(
  script: string | undefined,
  options: BuiltinHooksDirOptions & {
    importModule?: (url: string) => Promise<unknown>
    fail?: (message: string) => never
  } = {}
): Promise<void> {
  const fail =
    options.fail ??
    ((message: string): never => {
      process.stderr.write(`${message}\n`)
      process.exit(1)
    })
  const { dir, expected } = resolveBuiltinHooksDir(options)
  if (!script) fail(`${BUILTIN_HOOK_FLAG} needs a script path`)
  if (!dir) {
    fail(`Built-in hook scripts are not installed (expected under ${expected ?? "the install"}).`)
  }
  const target = path.resolve(script as string)
  const name = path.basename(target)
  if (!builtinHookScripts().includes(name) || target !== path.resolve(dir as string, name)) {
    fail(`${target} is not a built-in hook script of this install.`)
  }
  const importModule = options.importModule ?? ((url: string) => import(url))
  const { pathToFileURL } = await import("node:url")
  await importModule(pathToFileURL(target).href)
}
