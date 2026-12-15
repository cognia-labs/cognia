/**
 * Reads the hook scopes the CLI runs (ADR-0040, 2026-11-24 amendment, D03),
 * each file as one scope (`HookLayer`) for the kernel's `mergeHookLayers`:
 *
 *   managed  Claude Code's OS path — `managed-settings.json`, then each
 *            `managed-settings.d/*.json` in file-name order
 *   user     the cognia config (`<home>/config.json`) and
 *            `~/.claude/settings.json` (minus the fleet monitor's own groups)
 *   project  for a TRUSTED folder: `<cwd>/.cognia/config.json` and
 *            `<cwd>/.claude/settings.json`
 *   local    for a trusted folder: `<cwd>/.claude/settings.local.json`
 *
 * The TypeScript twin of `crates/cognia-hooks/src/sources.rs`'s readers. A
 * managed file the current user can change is marked writable, which the
 * merge reads with user authority: any process running as that user — the
 * agent included — could otherwise declare its own entries managed.
 */
import fs from "node:fs"
import path from "node:path"

import type { HookLayer, HookLayerFailure, HookLayerSource } from "@cognia/hooks-kernel"

import { isFleetHookHandler } from "@/lib/fleet/claude-code-hooks"

/** Reads a file's text, or returns `null` when it does not exist; throws otherwise. */
export type FileReader = (absPath: string) => string | null

/** What the readers need from the file system; injected for tests. */
export interface SettingsFs {
  readFile: FileReader
  /** A directory's entry names; throws (with `code`) when it cannot be listed. */
  listDir: (dir: string) => string[]
  isFile: (file: string) => boolean
  /** Whether the current user can write `target`, a file or a directory. */
  canWrite: (target: string) => boolean
}

const nodeReadFile: FileReader = (absPath) => {
  try {
    return fs.readFileSync(absPath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

function nodeCanWrite(target: string): boolean {
  if (process.platform === "win32") {
    // `access(W_OK)` only reads the read-only attribute on Windows, not the
    // ACL. Opening a file for update modifies nothing; for a directory,
    // creating a file is the only portable test (a stale probe counts as
    // writable, which only ever demotes).
    try {
      if (fs.statSync(target).isDirectory()) {
        const probe = path.join(target, `.cognia-write-probe-${process.pid}`)
        try {
          fs.closeSync(fs.openSync(probe, "wx"))
          fs.rmSync(probe, { force: true })
          return true
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === "EEXIST"
        }
      }
      fs.closeSync(fs.openSync(target, "r+"))
      return true
    } catch {
      return false
    }
  }
  try {
    fs.accessSync(target, fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}

export const nodeSettingsFs: SettingsFs = {
  readFile: nodeReadFile,
  listDir: (dir) => fs.readdirSync(dir),
  isFile: (file) => {
    try {
      return fs.statSync(file).isFile()
    } catch {
      return false
    }
  },
  canWrite: nodeCanWrite,
}

/** Where the OS keeps managed settings — the paths Claude Code reads. */
export function managedSettingsDir(platform: string = process.platform): string {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode"
  if (platform === "win32") return "C:\\Program Files\\ClaudeCode"
  return "/etc/claude-code"
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code
}

function failedLayer(
  source: HookLayerSource,
  origin: string,
  kind: HookLayerFailure,
  detail: string
): HookLayer {
  return { source, origin, failure: { kind, detail } }
}

function deniedOrUnreadable(error: unknown): HookLayerFailure {
  const code = errorCode(error)
  return code === "EACCES" || code === "EPERM" ? "denied" : "unreadable"
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Read one settings file as a scope; `null` when it does not exist. */
export function readLayer(
  source: HookLayerSource,
  file: string,
  settingsFs: Pick<SettingsFs, "readFile">
): HookLayer | null {
  let text: string | null
  try {
    text = settingsFs.readFile(file)
  } catch (error) {
    return failedLayer(source, file, deniedOrUnreadable(error), messageOf(error))
  }
  if (text === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return failedLayer(source, file, "invalid-json", messageOf(error))
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return failedLayer(source, file, "not-object", "the file is not a JSON object")
  }
  return { source, origin: file, settings: parsed }
}

/**
 * Whether the current user can change `file`: write it, or replace it through
 * any directory from its parent up to and including `stop`.
 */
export function writableUpTo(file: string, stop: string, settingsFs: SettingsFs): boolean {
  if (settingsFs.canWrite(file)) return true
  let dir = path.dirname(file)
  for (;;) {
    if (settingsFs.canWrite(dir)) return true
    if (dir === stop) return false
    const parent = path.dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

/** Every managed scope under `dir`, each probed for writability. */
export function readManagedLayers(dir: string, settingsFs: SettingsFs): HookLayer[] {
  const files = [path.join(dir, "managed-settings.json")]
  const dropIn = path.join(dir, "managed-settings.d")
  const layers: HookLayer[] = []
  try {
    const names = settingsFs
      .listDir(dropIn)
      .filter((name) => !name.startsWith(".") && name.endsWith(".json"))
      .sort()
      .map((name) => path.join(dropIn, name))
      .filter((file) => settingsFs.isFile(file))
    files.push(...names)
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      layers.push(failedLayer("managed", dropIn, deniedOrUnreadable(error), messageOf(error)))
    }
  }
  const stop = path.dirname(dir)
  for (const file of files) {
    const layer = readLayer("managed", file, settingsFs)
    if (layer)
      layers.push({ ...layer, writableByCurrentUser: writableUpTo(file, stop, settingsFs) })
  }
  return layers
}

/**
 * Remove the fleet monitor's own groups (`lib/fleet/claude-code-hooks.ts`
 * writes them into `~/.claude/settings.json` for Claude Code) so the CLI never
 * masquerades as Claude Code. Anything malformed is left for the merge to
 * report.
 */
export function withoutFleetHookGroups(settings: unknown): unknown {
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) return settings
  const record = settings as Record<string, unknown>
  const hooks = record.hooks
  if (hooks === null || typeof hooks !== "object" || Array.isArray(hooks)) return settings
  const filtered: Record<string, unknown> = {}
  for (const [event, groups] of Object.entries(hooks as Record<string, unknown>)) {
    filtered[event] = Array.isArray(groups)
      ? groups.filter((group) => {
          const handlers = (group as { hooks?: unknown } | null)?.hooks
          return !(Array.isArray(handlers) && handlers.some((h) => isFleetHookHandler(h)))
        })
      : groups
  }
  return { ...record, hooks: filtered }
}

export interface CliHookLayerOptions {
  /** Cognia config home (`~/.cognia`). */
  home: string
  /** OS home; `~/.claude/settings.json` hangs off it. */
  osHome: string
  /** A folder that passed the trust gate, whose project and local scopes load. */
  trustedCwd?: string
  /** Where managed settings live; `null` reads none. */
  managedDir: string | null
  settingsFs: SettingsFs
}

/** Every settings scope the CLI reads, managed first. */
export function readCliHookLayers(opts: CliHookLayerOptions): HookLayer[] {
  const { settingsFs } = opts
  const layers: HookLayer[] = opts.managedDir ? readManagedLayers(opts.managedDir, settingsFs) : []
  const userFiles = [
    path.join(opts.home, "config.json"),
    path.join(opts.osHome, ".claude", "settings.json"),
  ]
  for (const [index, file] of userFiles.entries()) {
    const layer = readLayer("user", file, settingsFs)
    if (!layer) continue
    layers.push(
      index === 1 ? { ...layer, settings: withoutFleetHookGroups(layer.settings) } : layer
    )
  }
  if (opts.trustedCwd) {
    const cwd = path.resolve(opts.trustedCwd)
    const read = new Set(userFiles.map((file) => path.resolve(file)))
    const scoped: [HookLayerSource, string][] = [
      ["project", path.join(cwd, ".cognia", "config.json")],
      ["project", path.join(cwd, ".claude", "settings.json")],
      ["local", path.join(cwd, ".claude", "settings.local.json")],
    ]
    for (const [source, file] of scoped) {
      // A folder that IS the home (`cognia` run in `~`) names the user files
      // again; they already load once, with user authority.
      if (read.has(path.resolve(file))) continue
      const layer = readLayer(source, file, settingsFs)
      if (layer) layers.push(layer)
    }
  }
  return layers
}
