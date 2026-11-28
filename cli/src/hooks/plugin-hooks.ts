/**
 * Plugin-contributed command hooks (`manifest.commandHooks`, `command-hooks`
 * capability) for the CLI rail. Mirrors `crates/cognia-plugin-runtime/src/command_hooks.rs`: each
 * enabled plugin's block is a hook scope of its own (`source: "plugin"`),
 * placed after every settings scope and before the built-ins by the shared
 * merge — the same settings.json `Event → HookGroup[]` shape the runner
 * already executes, so plugin handlers get identical blocking / context /
 * async semantics without a second runtime, and the merge validates each
 * entry on its own.
 *
 * Trust tier: handlers run in the hook runtime, not inside a plugin sandbox —
 * identical to user-configured hooks. Collection is therefore gated on the
 * manifest declaring the `command-hooks` capability; the field alone is inert.
 * Which roots are safe to scan is the caller's decision — a repository-owned
 * `<cwd>/.cognia/plugins` root must only be passed in once the folder is
 * trusted (see `resolve-hooks-config.ts`).
 */
import path from "node:path"

import {
  bindPluginRootInShellCommand,
  hostHookCommandShell,
  replacePluginRootTokens,
  type HookCommandShell,
} from "@/lib/plugin/utils/plugin-root-tokens"

import type { HookLayer } from "@cognia/hooks-kernel"

import type { FileReader } from "./load-hooks"

/** Lists directory entry names; missing/unreadable dirs yield `[]`. */
export type DirLister = (dir: string) => string[]

export interface ResolvePluginHooksDeps {
  /**
   * Plugin install roots, scanned as `<dir>/<plugin-id>/{manifest,plugin}.json` —
   * i.e. `<root>/.cognia/plugins` directories already expanded by the caller.
   */
  pluginDirs: readonly string[]
  /** Ids the user disabled in `plugin-state.json`. */
  disabled?: ReadonlySet<string>
  readDir: DirLister
  readFile: FileReader
  /** The shell command hooks run through; this platform's by default. */
  shell?: HookCommandShell
}

/**
 * Manifest filenames an installed plugin may carry, probed in this order. The
 * plugin runtime installs write `manifest.json`
 * (`crates/cognia-plugin-runtime/src/lifecycle.rs`); `plugin.json` is the
 * CLI/source-layout alias `discover-plugins.ts` scans for.
 */
const MANIFEST_FILES = ["manifest.json", "plugin.json"] as const

interface ManifestHookContribution {
  id: string
  dir: string
  /** The raw `commandHooks` object; the merge validates each entry. */
  hooks: Record<string, unknown>
}

/**
 * Parse one installed plugin's manifest and extract its `commandHooks` block.
 * Returns `null` for a manifest that cannot be read or is not gated — a broken
 * plugin manifest must never take the hook pipeline down with it.
 */
function readPluginHooks(dir: string, readFile: FileReader): ManifestHookContribution | null {
  let text: string | null = null
  for (const name of MANIFEST_FILES) {
    try {
      text = readFile(path.join(dir, name))
    } catch {
      return null
    }
    if (text != null) break
  }
  if (text == null) return null
  let manifest: Record<string, unknown>
  try {
    manifest = JSON.parse(text) as Record<string, unknown>
  } catch {
    return null
  }
  if (typeof manifest.id !== "string" || !manifest.id) return null
  const capabilities = Array.isArray(manifest.capabilities) ? manifest.capabilities : []
  if (!capabilities.includes("command-hooks")) return null
  const hooks = manifest.commandHooks
  if (hooks === null || typeof hooks !== "object" || Array.isArray(hooks)) return null
  return { id: manifest.id, dir, hooks: hooks as Record<string, unknown> }
}

/**
 * Bind the plugin root inside one group: a `command` string gets it written for
 * the shell and the quotes around each token, every other string raw.
 */
function bindGroup(group: unknown, dir: string, shell: HookCommandShell): unknown {
  if (group === null || typeof group !== "object" || Array.isArray(group)) return group
  const record = group as Record<string, unknown>
  const handlers = Array.isArray(record.hooks)
    ? record.hooks.map((handler) => {
        const h = handler as Record<string, unknown> | null
        return h && h.type === "command" && typeof h.command === "string"
          ? { ...h, command: bindPluginRootInShellCommand(h.command, dir, shell) }
          : handler
      })
    : record.hooks
  // Every other string field (matchers, webhook urls) keeps the raw expansion.
  return replacePluginRootTokens({ ...record, hooks: handlers }, dir)
}

/**
 * Every enabled plugin's `commandHooks` block as its own hook scope. Plugins
 * come in sorted directory order, and earlier `pluginDirs` roots first — so
 * the merged order is deterministic across processes. A plugin id wins on
 * first sight across roots (the same first-id-wins contract
 * `discover-plugins.ts` uses), so a project-scope copy of an installed plugin
 * cannot stack a second set of hooks under the same id. Plugin-root tokens
 * bind to each plugin's own install dir, written for the shell in `command`
 * strings and raw elsewhere.
 */
export function resolvePluginHookLayers(deps: ResolvePluginHooksDeps): HookLayer[] {
  const layers: HookLayer[] = []
  const seen = new Set<string>()
  const shell = deps.shell ?? hostHookCommandShell()
  for (const pluginsDir of deps.pluginDirs) {
    for (const entry of deps.readDir(pluginsDir).sort()) {
      const contribution = readPluginHooks(path.join(pluginsDir, entry), deps.readFile)
      if (!contribution) continue
      if (deps.disabled?.has(contribution.id)) continue
      if (seen.has(contribution.id)) continue
      seen.add(contribution.id)
      const hooks: Record<string, unknown> = {}
      for (const [event, groups] of Object.entries(contribution.hooks)) {
        hooks[event] = Array.isArray(groups)
          ? groups.map((group) => bindGroup(group, contribution.dir, shell))
          : groups
      }
      layers.push({ source: "plugin", origin: contribution.id, settings: { hooks } })
    }
  }
  return layers
}
