/**
 * Installing, removing and pinning Pi packages.
 *
 * Pi owns a complete package CLI — `pi install <source> [-l]`,
 * `pi remove`/`pi uninstall`, `pi list`, `pi update --extension <source>` —
 * so the preferred path is to let Pi mutate its own file. Cognia only edits
 * `settings.json` directly when Pi is not reachable (Windows, or a machine
 * being configured for another one), which is the case the desktop-three-
 * platform decision requires.
 *
 * The command/fallback choice is a **pure function** (`planPiMutation`),
 * deliberately split from execution, so the rule lives in one testable place
 * instead of being re-derived inside a Tauri command and a Node backend where
 * the two could drift. That split is the pattern `dsh-runtime-install.ts`
 * already establishes in this repo.
 *
 * `pi install` also performs the npm download, so the fallback is genuinely
 * weaker, not merely different: it records intent and Pi resolves the package
 * on its next launch. The plan says so explicitly rather than pretending the
 * two paths are equivalent.
 */

import { parsePiSource, piPackageIdentity } from "./identity"
import { piPackageSourceString, type PiPackageScope, type PiPackageSource } from "./types"

export type PiMutationKind = "install" | "remove" | "update"

/** How a mutation will be carried out. */
export type PiMutationStrategy =
  /** Shell out to Pi's own CLI — installs/downloads as well as recording. */
  | "pi-cli"
  /** Edit `settings.json` directly; Pi resolves the package on next launch. */
  | "settings-edit"

export interface PiMutationRequest {
  kind: PiMutationKind
  /** Full spec, e.g. `npm:@aliou/pi-guardrails@0.17.0`. */
  spec: string
  scope: PiPackageScope
}

export interface PiMutationPlan {
  strategy: PiMutationStrategy
  /** The exact argv Pi would be invoked with, when strategy is `pi-cli`. */
  command?: string
  /**
   * Set when the chosen strategy is materially weaker than the alternative,
   * so the UI can say so before the user commits.
   */
  degradedReason?: "pi-unavailable"
}

export interface PiCliAvailability {
  /** `pi` resolves on PATH. */
  available: boolean
  /** Reported `pi --version`, when known. */
  version?: string
}

/**
 * Decide how to carry out a mutation. Pure.
 *
 * Pi 1.10.0 CLI rules:
 * - `-l`/`--local` is only valid for `install` and `remove` (never `update`);
 *   project-scope commands run non-interactively also pass `--approve` so Pi
 *   does not fail on an untrusted project's `.pi/settings.json`.
 * - `pi update --extension <spec>` skips exact-pinned npm specs, so updating
 *   a pinned npm package uses `pi install <spec>` instead.
 */
/** `--agent-dir` was introduced in Pi 1.7.0; avoid emitting it on older CLIs. */
function supportsAgentDirFlag(version: string | undefined): boolean {
  if (!version) return true
  const match = /^(\d+)\.(\d+)/.exec(version.trim().replace(/^v/, ""))
  if (!match) return true
  const major = Number.parseInt(match[1]!, 10)
  const minor = Number.parseInt(match[2]!, 10)
  return major > 1 || (major === 1 && minor >= 7)
}

export function planPiMutation(
  request: PiMutationRequest,
  cli: PiCliAvailability,
  osFamily?: string,
  options?: { agentDir?: string }
): PiMutationPlan {
  if (!cli.available) {
    return { strategy: "settings-edit", degradedReason: "pi-unavailable" }
  }

  const agentDirFlag =
    options?.agentDir && supportsAgentDirFlag(cli.version)
      ? ` --agent-dir ${shellQuote(options.agentDir, osFamily)}`
      : ""
  const pi = `pi${agentDirFlag}`
  const localFlags = request.scope === "project" ? " -l --approve" : ""
  const approveFlag = request.scope === "project" ? " --approve" : ""
  const spec = shellQuote(request.spec, osFamily)

  switch (request.kind) {
    case "install":
      return { strategy: "pi-cli", command: `${pi} install ${spec}${localFlags}` }
    case "remove":
      return { strategy: "pi-cli", command: `${pi} remove ${spec}${localFlags}` }
    case "update": {
      const parsed = parsePiSource(request.spec)
      // Pi's `update --extension` skips exact-pinned npm specs (and rejects
      // `-l`). Moving a pinned npm spec to a new version uses `pi install`.
      if (parsed.kind === "npm" && parsed.version) {
        return { strategy: "pi-cli", command: `${pi} install ${spec}${localFlags}` }
      }
      return { strategy: "pi-cli", command: `${pi} update --extension ${spec}${approveFlag}` }
    }
  }
}

/**
 * Quote a spec for the shell. Pi specs are npm/git/path strings, but they can
 * contain `@`, `/` and (for local paths) spaces, and this string is handed to
 * a shell. On Windows (`cmd /C`), single quotes are literal characters, so
 * double-quoting is used instead.
 */
export function shellQuote(value: string, osFamily?: string): string {
  if (/^[A-Za-z0-9@._:/-]+$/.test(value)) return value
  if (osFamily === "windows") {
    return `"${value.replace(/"/g, '\\"')}"`
  }
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Apply a mutation to a package array without touching disk. Pure, so the
 * fallback path's result can be asserted independently of any IO.
 *
 * Matching is by Pi's identity rule, so re-installing at a new pin replaces
 * the existing entry rather than adding a duplicate.
 */
export function applyPiMutationToList(
  packages: readonly PiPackageSource[],
  request: PiMutationRequest,
  baseDir?: string
): PiPackageSource[] {
  const targetIdentity = piPackageIdentity(request.spec, baseDir)
  const sameIdentity = (pkg: PiPackageSource) =>
    piPackageIdentity(piPackageSourceString(pkg), baseDir) === targetIdentity

  if (request.kind === "remove") return packages.filter((pkg) => !sameIdentity(pkg))

  const index = packages.findIndex(sameIdentity)
  if (index === -1) return [...packages, request.spec]

  // Replace in place so ordering — which Pi treats as meaningful for resource
  // collisions — is preserved across a version bump.
  const next = [...packages]
  const existing = next[index]
  next[index] = typeof existing === "string" ? request.spec : { ...existing, source: request.spec }
  return next
}

/**
 * Toggle a package between autoloaded and inert.
 *
 * Pi has no `enabled` field: "installed but inert" is `autoload: false`, which
 * is exactly what `pi config` writes. Using Pi's own representation keeps the
 * TUI and Cognia agreeing on one source of truth instead of Cognia keeping a
 * private list that `pi list` cannot see.
 */
export function setPiPackageAutoload(
  packages: readonly PiPackageSource[],
  spec: string,
  autoload: boolean,
  baseDir?: string
): PiPackageSource[] {
  const targetIdentity = piPackageIdentity(spec, baseDir)
  return packages.map((pkg) => {
    if (piPackageIdentity(piPackageSourceString(pkg), baseDir) !== targetIdentity) return pkg
    const entry = typeof pkg === "string" ? { source: pkg } : { ...pkg }
    if (autoload) {
      // Omit the field entirely rather than writing `autoload: true`; that is
      // Pi's default and a redundant key would show up as noise in a diff of
      // a version-controlled project settings file.
      delete entry.autoload
      return Object.keys(entry).length === 1 ? entry.source : entry
    }
    entry.autoload = false
    return entry
  })
}
