/**
 * The CLI's single hook-config resolver.
 *
 * Why this exists: the desktop injects the Host's hooks into `SendOptions`
 * host-side (`crates/cognia-sidecar/src/commands.rs`), so the sidecar registers
 * them as SDK-native hooks and every lifecycle event fires with full blocking +
 * context-injection semantics. The CLI's transport maps `agent_send` straight
 * to sidecar stdin (`cli/src/runtime/protocol.ts`), bypassing that injection —
 * so the CLI injects the same thing itself, read here.
 *
 * `resolveCliHooks` is the shared read used by BOTH the injection (so the
 * sidecar runs the real engine for every CLI turn, including subagents and
 * headless runs) and `hook-runner.ts` (which only covers the CLI-local events
 * the SDK cannot see). One reader means the two can never disagree about
 * which hooks are configured.
 *
 * Scopes add per event in the order managed → user → project → local →
 * plugin → built-in, through the kernel's `mergeHookLayers` — the same merge
 * the desktop runs (`crates/cognia-hooks/src/sources.rs`), pinned by
 * `hooks/source-merge-conformance.json`. Each group carries its source, which
 * decides its failure policy, and each scope is read on its own, so one
 * broken file never takes the others down.
 */

import os from "node:os"
import path from "node:path"

import {
  mergeHookLayers,
  withManagedFailure,
  type HookDiagnostic,
  type HookLayer,
  type HooksConfig as KernelHooksConfig,
} from "@cognia/hooks-kernel"

import {
  BUILTIN_HOOKS,
  buildBuiltinHookGroups,
  mergeBuiltinUnder,
} from "../../../lib/ai/agent/execution/hooks/builtin-hooks"
import { isTrusted } from "../config/trusted-folders"
import { builtinHookLauncher, resolveBuiltinHooksDir } from "./builtin-hooks-dir"
import { pluginDiscoveryRoots } from "../plugin/discover-plugins"
import { readDisabledPlugins } from "../plugin/plugin-state"
import {
  managedSettingsDir,
  nodeSettingsFs,
  readCliHookLayers,
  readManagedLayers,
  type SettingsFs,
} from "./load-hooks"
import {
  createPluginHookLayerResolver,
  resolvePluginHookLayers,
  type DirLister,
} from "./plugin-hooks"
import type { HooksConfig } from "./types"

const defaultCachedPluginHookResolver = createPluginHookLayerResolver()

export interface ResolveCliHooksDeps {
  /** Cognia config home (`~/.cognia`). */
  home: string
  /** OS home, used to locate `~/.claude`. Defaults to `os.homedir()`. */
  osHome?: string
  /**
   * Project directory. Its `.cognia/config.json`, `.claude/settings.json` and
   * `.claude/settings.local.json` scopes and its `<cwd>/.cognia/plugins`
   * plugins load only once the folder is trusted: they are
   * repository-controlled shell commands. Omitted → managed, user and the
   * user- and data-scope plugins only.
   */
  cwd?: string
  /**
   * Folder-trust predicate for the project scope (`trusted-folders.json` by
   * default). Injected for tests.
   */
  isTrustedFolder?: (home: string, cwd: string) => boolean
  /** Directory holding the built-in `*.mjs` scripts. Defaults to this
   * install's (`resolveBuiltinHooksDir`), never the process cwd. */
  builtinHooksDir?: string | null
  /** Argv prefix that runs one built-in script. Defaults to
   * `builtinHookLauncher()`: this process's own runtime. */
  builtinHookLauncher?: readonly string[]
  /** Where managed settings live; defaults to Claude Code's OS path, `null` reads none. */
  managedDir?: string | null
  /** Injected for tests. */
  settingsFs?: Partial<SettingsFs>
  /** Injected for tests; lists plugin directories (missing → `[]`). */
  readDir?: DirLister
  /** A broker can retain parsed plugin hook contributions between dispatches. */
  resolvePluginLayers?: (deps: Parameters<typeof resolvePluginHookLayers>[0]) => HookLayer[]
}

/** What the CLI runs, and why anything was skipped. */
export interface CliHooks {
  hooks: HooksConfig
  /** The built-ins that run, in registry order. */
  enabledBuiltins: string[]
  /** Merged `allowedHttpHookUrls` allowlist from managed/user settings, when declared. */
  allowedHttpHookUrls?: string[]
  diagnostics: HookDiagnostic[]
}

const defaultReadDir: DirLister = (dir) => {
  try {
    return nodeSettingsFs.listDir(dir)
  } catch {
    return []
  }
}

/** Read the hooks this CLI process runs, and the merge's diagnostics. */
export function resolveCliHooks(deps: ResolveCliHooksDeps): CliHooks {
  const settingsFs: SettingsFs = { ...nodeSettingsFs, ...deps.settingsFs }
  const managedDir = deps.managedDir === undefined ? managedSettingsDir() : deps.managedDir
  const osHome = deps.osHome ?? os.homedir()
  const isTrustedFolder = deps.isTrustedFolder ?? isTrusted
  const trustedCwd = deps.cwd && isTrustedFolder(deps.home, deps.cwd) ? deps.cwd : undefined

  const layers: HookLayer[] = readCliHookLayers({
    home: deps.home,
    osHome,
    trustedCwd,
    managedDir,
    settingsFs,
  })
  // Scan the same roots plugin discovery uses (`<root>/.cognia/plugins`):
  // project scope first, then the cognia home, then `COGNIA_DATA_DIR` where
  // cognia-server installs remote plugins. The project root contributes only
  // for a trusted folder; the home/data roots are user- or server-managed.
  const projectRoot = deps.cwd ? path.resolve(deps.cwd) : null
  const pluginDirs = pluginDiscoveryRoots(process.env, deps.cwd ?? "", deps.home)
    .filter((root) => path.resolve(root) !== projectRoot || trustedCwd !== undefined)
    .map((root) => path.join(root, ".cognia", "plugins"))
  const useDefaultCachedResolver =
    !deps.resolvePluginLayers && !deps.readDir && !deps.settingsFs?.readFile
  layers.push(
    ...(
      deps.resolvePluginLayers ??
      (useDefaultCachedResolver ? defaultCachedPluginHookResolver : resolvePluginHookLayers)
    )({
      pluginDirs,
      disabled: readDisabledPlugins(deps.home),
      readDir: deps.readDir ?? defaultReadDir,
      readFile: settingsFs.readFile,
    })
  )

  const effective = mergeHookLayers(layers, { builtins: BUILTIN_HOOKS })
  // The kernel's records are open; every group it returns passed validation.
  let hooks: KernelHooksConfig = effective.hooks
  if (effective.enabledBuiltins.length > 0) {
    const install = deps.builtinHooksDir === undefined ? resolveBuiltinHooksDir() : undefined
    hooks = mergeBuiltinUnder(
      hooks as unknown as HooksConfig,
      buildBuiltinHookGroups({
        baseDir: deps.builtinHooksDir ?? install?.expected ?? null,
        ...(install?.dir === null ? { scriptExists: settingsFs.isFile } : {}),
        onDiagnostic: (diagnostic) => effective.diagnostics.push(diagnostic),
        enabled: effective.enabledBuiltins,
        launcher: deps.builtinHookLauncher ?? builtinHookLauncher(),
      })
    )
  }
  return {
    hooks: withManagedFailure(hooks, effective.managedFailure) as unknown as HooksConfig,
    enabledBuiltins: effective.enabledBuiltins,
    ...(effective.allowedHttpHookUrls !== undefined
      ? { allowedHttpHookUrls: effective.allowedHttpHookUrls }
      : {}),
    diagnostics: effective.diagnostics,
  }
}

/**
 * Keep the executable groups and their HTTP policy from the same read.
 * Each scope already fails on its own. This guards only against a defect
 * in the resolver itself, which must not stop
 * the agent — unless managed settings exist, whose guards a crash would
 * otherwise silently drop, so every action they could have guarded blocks.
 */
export function resolveCliHooksConfig(
  deps: ResolveCliHooksDeps
): Pick<CliHooks, "hooks" | "allowedHttpHookUrls"> {
  try {
    const { hooks, allowedHttpHookUrls } = resolveCliHooks(deps)
    return { hooks, allowedHttpHookUrls }
  } catch (error) {
    const managedDir = deps.managedDir === undefined ? managedSettingsDir() : deps.managedDir
    const settingsFs: SettingsFs = { ...nodeSettingsFs, ...deps.settingsFs }
    let managed = false
    try {
      managed = managedDir !== null && readManagedLayers(managedDir, settingsFs).length > 0
    } catch {
      managed = true
    }
    if (!managed) return { hooks: {} }
    const reason =
      `Hook settings could not be resolved (${error instanceof Error ? error.message : String(error)}); ` +
      "tool calls and prompts stay blocked while managed settings are present."
    return { hooks: withManagedFailure({}, reason) as unknown as HooksConfig }
  }
}

/** True when the config has at least one group on at least one event. */
export function hasAnyHookGroup(config: HooksConfig | null | undefined): boolean {
  if (!config) return false
  return Object.values(config).some((groups) => Array.isArray(groups) && groups.length > 0)
}
