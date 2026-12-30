/**
 * The IO edge of the Pi package system.
 *
 * Everything else in `lib/pi-packages/` is pure. This module is the one place
 * that touches a shell or a file, and it exists so the rules never have to:
 * `planPiMutation` decides *what* to run, this decides *how* to run it, and the
 * two are tested separately.
 *
 * The CLI is preferred over editing `settings.json` for a reason that is easy
 * to miss: `pi install` also downloads the package. Editing the array only
 * records intent, and Pi resolves it on next launch. That makes the fallback
 * genuinely weaker rather than merely different, so it is reported as degraded
 * instead of being presented as an equivalent path.
 */

import { loggers } from "@cognia/logging"

import { executeShell, type ShellResult } from "@/lib/shell/exec"
import { detectOsFamily } from "@/lib/platform/os"
import { isTauri } from "@/lib/tauri"
import { piPackageIdentity } from "./identity"
import {
  applyPiMutationToList,
  planPiMutation,
  setPiPackageAutoload,
  shellQuote,
  type PiCliAvailability,
  type PiMutationPlan,
  type PiMutationRequest,
} from "./mutate"
import {
  readProjectPiPackages,
  readUserPiPackages,
  updateProjectPiPackages,
  updateUserPiPackages,
  type PiPackagesChange,
  type PiPackagesRead,
} from "./settings-io"
import { piPackageSourceString, type PiPackageScope } from "./types"

const log = loggers.ui

/** Pi's own CLI is quick, but an npm install behind it is not. */
const CLI_TIMEOUT_SECS = 180
const VERSION_TIMEOUT_SECS = 15
const CLI_CACHE_TTL_MS = 60_000

let cachedCliAvailability: { result: Promise<PiCliAvailability>; expiresAt: number } | null = null

/** Clear the cached `detectPiCli()` probe so the next read re-probes `pi --version`. */
export function invalidatePiCliCache(): void {
  cachedCliAvailability = null
}

export interface PiHostDeps {
  exec: (cmd: string, cwd: string, timeoutSecs?: number) => Promise<ShellResult>
  readUser: () => Promise<PiPackagesRead>
  readProject: (cwd: string) => Promise<PiPackagesRead>
  updateUser: (change: PiPackagesChange) => Promise<{ path: string }>
  updateProject: (cwd: string, change: PiPackagesChange) => Promise<{ path: string }>
  /** Resolved `$PI_CODING_AGENT_DIR` / `~/.pi/agent`, or null when unknown. */
  piAgentDir: () => Promise<string | null>
  /** User home directory, used to distinguish default `~/.pi/agent` from relocated dirs. */
  homeDir?: () => Promise<string | null>
  isDesktop: () => boolean
}

function defaultDeps(): PiHostDeps {
  return {
    exec: executeShell,
    readUser: () => readUserPiPackages(),
    readProject: (cwd) => readProjectPiPackages(cwd),
    updateUser: (change) => updateUserPiPackages(change),
    updateProject: (cwd, change) => updateProjectPiPackages(cwd, change),
    piAgentDir: async () => {
      const { resolveVendorRoots } = await import("@/lib/agent-roots")
      return (await resolveVendorRoots()).piAgentDir || null
    },
    homeDir: async () => {
      const { resolveHome } = await import("@/lib/memory/external/home")
      return (await resolveHome()) || null
    },
    isDesktop: isTauri,
  }
}

function normalizePathForCompare(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "")
}

/**
 * Is `pi` reachable, and at what version?
 *
 * A non-zero exit is treated as "not available" rather than an error: the only
 * consequence is that mutations take the settings-edit path, which works
 * without Pi. Throwing here would break the whole pane over a missing binary
 * that the pane is specifically designed to cope with.
 */
export async function detectPiCli(deps?: Partial<PiHostDeps>): Promise<PiCliAvailability> {
  const resolved = { ...defaultDeps(), ...deps }
  if (!resolved.isDesktop()) return { available: false }
  if (deps) return probePiCli(resolved)
  if (cachedCliAvailability && cachedCliAvailability.expiresAt > Date.now()) {
    return cachedCliAvailability.result
  }
  const entry = { result: probePiCli(resolved), expiresAt: Infinity }
  cachedCliAvailability = entry
  const result = await entry.result
  entry.expiresAt = Date.now() + CLI_CACHE_TTL_MS
  return result
}

async function probePiCli(resolved: PiHostDeps): Promise<PiCliAvailability> {
  try {
    const result = await resolved.exec("pi --version", ".", VERSION_TIMEOUT_SECS)
    if (result.exitCode !== 0) return { available: false }
    // Pi prints a bare semver; tolerate a `pi 0.84.1` prefix either way.
    const version = /\d+\.\d+\.\d+[\w.-]*/.exec(result.stdout)?.[0]
    return { available: true, version }
  } catch (error) {
    log.debug("pi cli probe failed", { error: String(error) })
    return { available: false }
  }
}

/** Both scopes, read separately. Never a merged view — see `resolve.ts`. */
export interface PiPackagesSnapshot {
  user: PiPackagesRead
  project: PiPackagesRead
  cli: PiCliAvailability
  /** Absolute path the project scope was read from, when a workspace is open. */
  projectCwd: string | null
  /**
   * Pi's agent dir, which is the base a *user-scope* relative local spec
   * resolves against. Needed for identity: `./ext` in the user file and `./ext`
   * in a project file are two different packages, and collapsing them would
   * make one disappear from the list.
   */
  userBaseDir: string | null
  /** True when `userBaseDir` is relocated away from `<home>/.pi/agent`. */
  userAgentDirRelocated?: boolean
}

export async function loadPiPackages(
  cwd: string | null,
  deps?: Partial<PiHostDeps>
): Promise<PiPackagesSnapshot> {
  const resolved = { ...defaultDeps(), ...deps }
  const [user, project, cli, userBaseDir, home] = await Promise.all([
    resolved.readUser(),
    cwd
      ? resolved.readProject(cwd)
      : Promise.resolve({ packages: [], unparseable: false, missing: true, warnings: [] }),
    deps ? detectPiCli(deps) : detectPiCli(),
    resolved.piAgentDir(),
    resolved.homeDir ? resolved.homeDir().catch(() => null) : Promise.resolve(null),
  ])
  const userAgentDirRelocated = Boolean(
    userBaseDir &&
    home &&
    normalizePathForCompare(userBaseDir) !==
      normalizePathForCompare(`${home.replace(/[\\/]+$/, "")}/.pi/agent`)
  )
  return { user, project, cli, projectCwd: cwd, userBaseDir, userAgentDirRelocated }
}

export interface PiMutationOutcome {
  ok: boolean
  plan: PiMutationPlan
  /** Combined stdout+stderr when the CLI ran, for the details disclosure. */
  output?: string
  error?: string
}

/**
 * Carry out one mutation.
 *
 * The settings-edit fallback writes only over the content it read; a file that
 * cannot be read or parsed, or that changed meanwhile, is left as it is and
 * the outcome carries the reason.
 */
export async function runPiMutation(
  request: PiMutationRequest,
  context: { cwd: string | null; cli: PiCliAvailability; agentDir?: string },
  deps?: Partial<PiHostDeps>
): Promise<PiMutationOutcome> {
  const resolved = { ...defaultDeps(), ...deps }
  const plan = planPiMutation(
    request,
    context.cli,
    detectOsFamily(),
    context.agentDir ? { agentDir: context.agentDir } : undefined
  )

  if (request.scope === "project" && !context.cwd) {
    return {
      ok: false,
      plan,
      error: "No workspace folder is open, so there is no project scope to write to.",
    }
  }

  if (plan.strategy === "pi-cli" && plan.command) {
    // Run in the project dir for `-l`, so Pi writes the right `.pi/`.
    const cwd = request.scope === "project" ? context.cwd! : "."
    try {
      const result = await resolved.exec(plan.command, cwd, CLI_TIMEOUT_SECS)
      const output = [result.stdout, result.stderr].filter((s) => s.trim()).join("\n")
      if (result.timedOut) {
        return { ok: false, plan, output, error: `\`${plan.command}\` timed out.` }
      }
      if (result.exitCode !== 0) {
        return {
          ok: false,
          plan,
          output,
          error: `\`${plan.command}\` exited ${result.exitCode ?? "?"}.`,
        }
      }
      return { ok: true, plan, output }
    } catch (error) {
      return { ok: false, plan, error: error instanceof Error ? error.message : String(error) }
    }
  }

  // Settings-edit fallback.
  try {
    const baseDir = await piScopeBaseDir(request.scope, context, resolved)
    const change: PiPackagesChange = (packages) => applyPiMutationToList(packages, request, baseDir)
    if (request.scope === "project") await resolved.updateProject(context.cwd!, change)
    else await resolved.updateUser(change)
    return { ok: true, plan }
  } catch (error) {
    return { ok: false, plan, error: error instanceof Error ? error.message : String(error) }
  }
}

/** The directory a relative local spec in this scope's file resolves against. */
async function piScopeBaseDir(
  scope: PiPackageScope,
  context: { cwd: string | null; agentDir?: string },
  deps: PiHostDeps
): Promise<string | undefined> {
  if (scope === "project") return `${context.cwd!.replace(/[\\/]+$/, "")}/.pi`
  return context.agentDir ?? (await deps.piAgentDir()) ?? undefined
}

/**
 * Flip a package between autoloaded and inert.
 *
 * Always the settings-edit path: `pi config` is an interactive TUI, so there is
 * no non-interactive CLI equivalent to prefer. The write is still Pi's own
 * representation (`autoload: false`), so the TUI and Cognia stay in agreement.
 */
export async function setPiPackageEnabled(
  spec: string,
  scope: PiPackageScope,
  enabled: boolean,
  context: { cwd: string | null },
  deps?: Partial<PiHostDeps>
): Promise<{ ok: boolean; error?: string }> {
  const resolved = { ...defaultDeps(), ...deps }
  if (scope === "project" && !context.cwd) {
    return { ok: false, error: "No workspace folder is open." }
  }
  try {
    const baseDir = await piScopeBaseDir(scope, context, resolved)
    const identity = piPackageIdentity(spec, baseDir)
    const change: PiPackagesChange = (packages) => {
      const present = packages.some(
        (pkg) => piPackageIdentity(piPackageSourceString(pkg), baseDir) === identity
      )
      if (!present) throw new Error(`${spec} is not declared in this scope.`)
      return setPiPackageAutoload(packages, spec, enabled, baseDir)
    }
    if (scope === "project") await resolved.updateProject(context.cwd!, change)
    else await resolved.updateUser(change)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Whether `relative` exists under `root`. `relative` must already be validated
 * as staying inside it (no `..`, not absolute, no control characters).
 *
 * Not `plugin-fs`: its scope is deny-default and does not cover the plugin
 * install directory, so `exists` there rejects for every installed package.
 */
export async function pathExistsUnder(root: string, relative: string): Promise<boolean> {
  const command =
    detectOsFamily() === "windows"
      ? `if exist "${relative.replace(/\//g, "\\").replace(/"/g, "")}" (exit 0) else (exit 1)`
      : `test -e ${shellQuote(relative)}`
  const result = await executeShell(command, root, 15)
  if (result.timedOut) throw new Error("marker probe timed out")
  if (result.exitCode === 0) return true
  if (result.exitCode === 1) return false
  throw new Error(`marker probe exited ${result.exitCode ?? "?"}`)
}
