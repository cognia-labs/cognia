/**
 * Reading and writing Pi's `packages` array.
 *
 * Three rules this module exists to enforce:
 *
 *   1. **Key allowlist.** `settings.json` is Pi's whole preference file. This
 *      module parses `packages` (and nothing else that reaches a caller), and
 *      the rest of the parsed object is dropped on the floor rather than
 *      returned, logged, or attached to telemetry. Pi keeps credentials in a
 *      separate mode-600 `auth.json`, so this is defence rather than
 *      necessity — but a custom-provider block could carry a key, and a reader
 *      that hands the whole object to its caller is one refactor away from
 *      leaking it into a support report.
 *   2. **Two scopes, read separately.** Never a merged view: Pi's generic
 *      settings merge treats arrays as replace, so a merged read would report
 *      the user's packages as gone whenever a repo declares one. See
 *      `resolve.ts`.
 *   3. **Never clobber an unparseable file.** If `settings.json` exists but
 *      does not parse, writing would serialize `{}` over every preference the
 *      user has. The write refuses instead. This mirrors the guard in
 *      `lib/mcp/agent-config-sync.ts`, which exists because of exactly that bug class.
 *
 * A change is therefore one read, a pure function of what that read returned,
 * and one write conditional on the file still being that content. The
 * display reads (`read*PiPackages`) report a failed read as an empty list with
 * a warning, so they must never be the base of a write.
 */

import type { AgentReadResult } from "@/lib/native/agent-config"
import type { WorkspaceFileWritePrecondition } from "@/lib/files/workspace-fs"
import { isRecord } from "@/lib/utils/guards"
import { sha256String } from "@/lib/utils/hash"
import type { PiPackageSource } from "./types"

/** The only key this module ever reads out of Pi's settings file. */
const PACKAGES_KEY = "packages"
const FILTER_KEYS = ["extensions", "skills", "prompts", "themes"] as const
const PACKAGE_FIELDS = new Set(["source", "autoload", ...FILTER_KEYS])

/** Pi's project settings file, relative to the project directory. */
const PROJECT_SETTINGS = ".pi/settings.json"

/** Just enough of {@link AgentReadResult} to decide read/write safety. */
type PiConfigRead = Pick<AgentReadResult, "parsed" | "exists" | "parseError" | "raw">

export interface PiSettingsIoDeps {
  readAgentConfig: (agent: "pi") => Promise<PiConfigRead>
  writeAgentConfig: (
    agent: "pi",
    value: unknown,
    expectedRaw?: string,
    options?: { expectAbsent?: boolean }
  ) => Promise<{ path: string; backupPath?: string }>
  readTextFile: (path: string) => Promise<string>
  /** Write `.pi/settings.json` under `cwd` only while `precondition` still holds. */
  writeProjectSettings: (
    cwd: string,
    contents: string,
    precondition: WorkspaceFileWritePrecondition
  ) => Promise<unknown>
  exists: (path: string) => Promise<boolean>
}

/**
 * "The file is there but we could not understand it" — the state in which a
 * write must refuse. `parseError` is the authoritative signal; a `null`
 * `parsed` on an existing file is treated the same way because serializing
 * over it would still discard whatever the file really held.
 */
function isUnparseable(result: PiConfigRead): boolean {
  return result.exists && (result.parseError !== undefined || result.parsed === null)
}

async function defaultDeps(): Promise<PiSettingsIoDeps> {
  const [agentConfig, files, workspaceFs] = await Promise.all([
    import("@/lib/native/agent-config"),
    import("@/lib/file/file-operations"),
    import("@/lib/files/workspace-fs"),
  ])
  return {
    readAgentConfig: (agent) => agentConfig.readAgentConfig(agent),
    writeAgentConfig: (agent, value, expectedRaw, options) =>
      agentConfig.writeAgentConfig(agent, value, expectedRaw, options),
    readTextFile: files.readTextFile,
    writeProjectSettings: (cwd, contents, precondition) =>
      workspaceFs.writeWorkspaceFileChecked(cwd, PROJECT_SETTINGS, contents, precondition),
    exists: files.exists,
  }
}

/** A validated `packages` array; anything malformed is dropped with a note. */
export interface PiPackagesRead {
  packages: PiPackageSource[]
  /** True when the file exists but could not be parsed — writes must refuse. */
  unparseable: boolean
  /** True when the file is absent (a fresh Pi install, or Pi not installed). */
  missing: boolean
  warnings: string[]
}

const EMPTY_READ: PiPackagesRead = {
  packages: [],
  unparseable: false,
  missing: true,
  warnings: [],
}

function isFilter(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string")
}

function isPackageSource(entry: unknown): entry is PiPackageSource {
  return (
    typeof entry === "string" ||
    (isRecord(entry) &&
      typeof entry.source === "string" &&
      (entry.autoload === undefined || typeof entry.autoload === "boolean") &&
      FILTER_KEYS.every((key) => entry[key] === undefined || isFilter(entry[key])))
  )
}

/**
 * Pull `packages` out of an already-parsed settings object, validating each
 * entry against Pi's `PackageSource` shape. Pure — this is the allowlist.
 */
export function extractPiPackages(parsed: unknown): {
  packages: PiPackageSource[]
  warnings: string[]
} {
  const warnings: string[] = []
  if (!isRecord(parsed)) return { packages: [], warnings }
  const raw = parsed[PACKAGES_KEY]
  if (raw === undefined) return { packages: [], warnings }
  if (!Array.isArray(raw)) {
    warnings.push("`packages` is not an array — ignoring it.")
    return { packages: [], warnings }
  }

  const packages: PiPackageSource[] = []
  for (const entry of raw) {
    if (typeof entry === "string") {
      packages.push(entry)
      continue
    }
    if (isRecord(entry) && typeof entry.source === "string") {
      const known: PiPackageSource = { source: entry.source }
      if (typeof entry.autoload === "boolean") known.autoload = entry.autoload
      for (const key of FILTER_KEYS) {
        const value = entry[key]
        if (isFilter(value)) known[key] = value
      }
      const extra = Object.keys(entry).filter((key) => !PACKAGE_FIELDS.has(key))
      if (extra.length > 0) {
        warnings.push(`Entry "${known.source}" has fields Pi does not define: ${extra.join(", ")}.`)
      }
      packages.push(known)
      continue
    }
    warnings.push("Skipped a package entry that is neither a string nor a { source } object.")
  }
  return { packages, warnings }
}

/** Read the user-scope `packages` array via the agent-config IPC. */
export async function readUserPiPackages(deps?: PiSettingsIoDeps): Promise<PiPackagesRead> {
  const resolved = deps ?? (await defaultDeps())
  let result: PiConfigRead
  try {
    result = await resolved.readAgentConfig("pi")
  } catch (error) {
    // `write_agent_config` maps a missing parent dir to this message; the read
    // side surfaces the same condition as "Pi is not installed here".
    const message = error instanceof Error ? error.message : String(error)
    return { ...EMPTY_READ, warnings: [message] }
  }
  if (!result.exists) return { ...EMPTY_READ }
  if (isUnparseable(result)) {
    return { packages: [], unparseable: true, missing: false, warnings: [] }
  }
  const { packages, warnings } = extractPiPackages(result.parsed)
  return { packages, unparseable: false, missing: false, warnings }
}

/** Read a project-scope `<cwd>/.pi/settings.json`. */
export async function readProjectPiPackages(
  cwd: string,
  deps?: PiSettingsIoDeps
): Promise<PiPackagesRead> {
  const resolved = deps ?? (await defaultDeps())
  const path = projectSettingsPath(cwd)
  if (!(await resolved.exists(path).catch(() => false))) return { ...EMPTY_READ }
  let text: string
  try {
    text = await resolved.readTextFile(path)
  } catch (error) {
    return {
      ...EMPTY_READ,
      missing: false,
      warnings: [error instanceof Error ? error.message : String(error)],
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { packages: [], unparseable: true, missing: false, warnings: [] }
  }
  const { packages, warnings } = extractPiPackages(parsed)
  return { packages, unparseable: false, missing: false, warnings }
}

/** `<cwd>/.pi/settings.json` — Pi's project scope is never relocated by env. */
export function projectSettingsPath(cwd: string): string {
  return `${cwd.replace(/[\\/]+$/, "")}/${PROJECT_SETTINGS}`
}

export interface WritePiPackagesResult {
  path: string
  backupPath?: string
}

/** The new `packages` list for the one just read. Throws to write nothing. */
export type PiPackagesChange = (packages: readonly PiPackageSource[]) => readonly PiPackageSource[]

function unparseableError(path: string, reason = "could not be parsed"): Error {
  return new Error(
    `${path} exists but ${reason} — refusing to overwrite it. ` +
      "Fix the file by hand, then retry."
  )
}

function withPackages(
  path: string,
  parsed: unknown,
  change: PiPackagesChange
): Record<string, unknown> {
  if (!isRecord(parsed)) throw unparseableError(path, "is not a settings object")
  const packages = parsed[PACKAGES_KEY]
  if (packages !== undefined && (!Array.isArray(packages) || !packages.every(isPackageSource))) {
    throw unparseableError(path, "has an invalid packages list")
  }
  return { ...parsed, [PACKAGES_KEY]: change(packages ?? []) }
}

/**
 * Change the `packages` array in the user settings file, preserving every
 * other key. Rejects, writing nothing, when the file cannot be read or parsed
 * or changed since it was read.
 */
export async function updateUserPiPackages(
  change: PiPackagesChange,
  deps?: PiSettingsIoDeps
): Promise<WritePiPackagesResult> {
  const resolved = deps ?? (await defaultDeps())
  const current = await resolved.readAgentConfig("pi")
  if (isUnparseable(current)) throw unparseableError("Pi's settings.json")
  const next = withPackages("Pi's settings.json", current.exists ? current.parsed : {}, change)
  return current.exists
    ? resolved.writeAgentConfig("pi", next, current.raw)
    : resolved.writeAgentConfig("pi", next, undefined, { expectAbsent: true })
}

/**
 * Change the `packages` array in a project settings file, preserving every
 * other key, under the same guards as {@link updateUserPiPackages}.
 */
export async function updateProjectPiPackages(
  cwd: string,
  change: PiPackagesChange,
  deps?: PiSettingsIoDeps
): Promise<WritePiPackagesResult> {
  const resolved = deps ?? (await defaultDeps())
  const path = projectSettingsPath(cwd)
  let parsed: unknown = {}
  let precondition: WorkspaceFileWritePrecondition = { expectAbsent: true }
  if (await resolved.exists(path)) {
    const text = await resolved.readTextFile(path)
    try {
      parsed = JSON.parse(text)
    } catch {
      throw unparseableError(path)
    }
    precondition = { expectedSha256: await sha256String(text) }
  }
  const next = withPackages(path, parsed, change)
  await resolved.writeProjectSettings(cwd, `${JSON.stringify(next, null, 2)}\n`, precondition)
  return { path }
}
