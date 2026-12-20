/**
 * Which resource scopes a new manifest gains over the installed one.
 *
 * A held permission is only as wide as the scope the manifest attaches to it:
 * `shell:execute` runs the programs in `shellCommands`, a Node runtime reads
 * and writes the paths in `fileScope`, `network:fetch` reaches `networkAccess`.
 * An update that widens any of these under a permission the user already
 * granted needs the same review as one that adds a permission. Everything here
 * is pure, so the update preflight and its tests share one rule.
 */

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { hasNetworkAccessWidened } from "./network-allowlist"

type ScopeManifest = Pick<
  PluginManifest,
  "permissions" | "shellCommands" | "fileScope" | "networkAccess" | "wasm"
>

export interface WidenedManifestScopeDetails {
  permissions: string[]
  networkAccess: boolean
  /** Canonical snapshot of the target manifest's networkAccess when widened, bound into approvalKey. */
  networkAccessSnapshot?: PluginManifest["networkAccess"]
  shellCommands: string[]
  readPaths: string[]
  writePaths: string[]
  wasmPreopens: string[]
}

/**
 * The host's shell gate matches a command on its lowercase file stem
 * (`program_in_allowlist` in `crates/cognia-plugin-runtime/src/lib.rs`), so
 * `git`, `git.exe` and `/usr/bin/git` are one program to it and to this check.
 */
function programStem(command: string): string {
  const base = command.trim().split(/[\\/]/).pop() ?? ""
  const dot = base.lastIndexOf(".")
  return (dot > 0 ? base.slice(0, dot) : base).toLowerCase()
}

/** Programs `next` may run that `current` could not. */
export function widenedShellCommands(
  current: readonly string[] | undefined,
  next: readonly string[] | undefined
): string[] {
  const granted = new Set((current ?? []).map(programStem).filter(Boolean))
  const added = new Set<string>()
  for (const command of next ?? []) {
    const stem = programStem(command)
    if (stem && !granted.has(stem)) added.add(stem)
  }
  return [...added].sort()
}

/**
 * A path in a canonical comparable form, or `null` when it cannot be reasoned
 * about (relative, or climbing with `..`). Node's `--allow-fs-*` flags grant a
 * directory's whole subtree, so containment is by path segment.
 */
function comparablePath(path: string): string | null {
  const unified = path.trim().replace(/\\/g, "/")
  if (!unified) return null
  const absolute = unified.startsWith("/") || /^[A-Za-z]:\//.test(unified)
  if (!absolute) return null
  const segments: string[] = []
  for (const segment of unified.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") return null
    segments.push(segment)
  }
  const drive = /^[A-Za-z]:$/.test(segments[0] ?? "")
  if (drive) segments[0] = segments[0].toLowerCase()
  return `${drive ? "" : "/"}${segments.join("/")}`
}

function coveredBy(path: string, grants: readonly string[]): boolean {
  return grants.some((grant) => grant === path || grant === "/" || path.startsWith(`${grant}/`))
}

/** Paths in `next` that no path in `current` already covers. */
export function widenedPaths(
  current: readonly string[] | undefined,
  next: readonly string[] | undefined
): string[] {
  const granted = (current ?? [])
    .map(comparablePath)
    .filter((path): path is string => path !== null)
  const added = new Set<string>()
  for (const raw of next ?? []) {
    const path = comparablePath(raw)
    // A path we cannot compare is never treated as already approved.
    if (path === null || !coveredBy(path, granted)) added.add(raw.trim())
  }
  return [...added].sort()
}

/** Structured diff of every scope `next` widens over `current`. */
export function describeWidenedManifestScopes(
  current: ScopeManifest,
  next: ScopeManifest
): WidenedManifestScopeDetails {
  const held = new Set(current.permissions ?? [])
  const permissions = [
    ...new Set((next.permissions ?? []).filter((permission) => !held.has(permission))),
  ].sort()
  const networkWidened = hasNetworkAccessWidened(current.networkAccess, next.networkAccess)
  return {
    permissions,
    networkAccess: networkWidened,
    ...(networkWidened ? { networkAccessSnapshot: next.networkAccess } : {}),
    shellCommands: widenedShellCommands(current.shellCommands, next.shellCommands),
    readPaths: widenedPaths(current.fileScope?.readPaths, next.fileScope?.readPaths),
    writePaths: widenedPaths(current.fileScope?.writePaths, next.fileScope?.writePaths),
    wasmPreopens: widenedPaths(current.wasm?.fs?.preopens, next.wasm?.fs?.preopens),
  }
}

function stableJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJson)
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, stableJson(v)])
    )
  }
  return value
}

/** Deterministic key binding a user's scope approval to one target version and exact diff. */
export function widenedManifestScopeKey(
  targetVersion: string,
  details: WidenedManifestScopeDetails
): string {
  return JSON.stringify({
    version: targetVersion,
    permissions: details.permissions,
    networkAccess: details.networkAccess,
    ...(details.networkAccess
      ? { networkAccessSnapshot: stableJson(details.networkAccessSnapshot ?? null) }
      : {}),
    shellCommands: details.shellCommands,
    readPaths: details.readPaths,
    writePaths: details.writePaths,
    wasmPreopens: details.wasmPreopens,
  })
}

/**
 * Every scope `next` gains, as the review labels the update preflight reports:
 * added permission ids, then `networkAccess`, `shellCommands`,
 * `fileScope.readPaths`, `fileScope.writePaths` and `wasm.fs.preopens`. Empty
 * when the new manifest asks for nothing the installed one did not already hold.
 */
export function listWidenedManifestScopes(current: ScopeManifest, next: ScopeManifest): string[] {
  const details = describeWidenedManifestScopes(current, next)
  const scopes: string[] = [...details.permissions]
  if (details.networkAccess) scopes.push("networkAccess")
  if (details.shellCommands.length > 0) scopes.push("shellCommands")
  if (details.readPaths.length > 0) scopes.push("fileScope.readPaths")
  if (details.writePaths.length > 0) scopes.push("fileScope.writePaths")
  if (details.wasmPreopens.length > 0) scopes.push("wasm.fs.preopens")
  return scopes
}
