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

import type { PluginManifest } from "@/types/plugin"
import { hasNetworkAccessWidened } from "./network-allowlist"

type ScopeManifest = Pick<
  PluginManifest,
  "permissions" | "shellCommands" | "fileScope" | "networkAccess"
>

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

/**
 * Every scope `next` gains, as the review labels the update preflight reports:
 * added permission ids, then `networkAccess`, `shellCommands`,
 * `fileScope.readPaths` and `fileScope.writePaths`. Empty when the new
 * manifest asks for nothing the installed one did not already hold.
 */
export function listWidenedManifestScopes(current: ScopeManifest, next: ScopeManifest): string[] {
  const held = new Set(current.permissions ?? [])
  const scopes: string[] = (next.permissions ?? [])
    .filter((permission) => !held.has(permission))
    .sort()
  if (hasNetworkAccessWidened(current.networkAccess, next.networkAccess)) {
    scopes.push("networkAccess")
  }
  if (widenedShellCommands(current.shellCommands, next.shellCommands).length > 0) {
    scopes.push("shellCommands")
  }
  if (widenedPaths(current.fileScope?.readPaths, next.fileScope?.readPaths).length > 0) {
    scopes.push("fileScope.readPaths")
  }
  if (widenedPaths(current.fileScope?.writePaths, next.fileScope?.writePaths).length > 0) {
    scopes.push("fileScope.writePaths")
  }
  return scopes
}
