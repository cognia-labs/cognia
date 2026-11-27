/**
 * Team-files locations (ADR-0262 §7): `team:<workspace>/<path>`, where the
 * workspace is its id or its name, and the path follows the server's rules.
 *
 * Paths are checked here with the server's own limits
 * (`crates/cognia-collab-server/src/team_files.rs`, `normalize_path`) so a
 * bad path fails before a file is hashed; the server still decides.
 */

export const TEAM_LOCATION_SCHEME = "team:"

/** The longest path, in UTF-8 bytes. */
export const TEAM_PATH_MAX_BYTES = 1024
/** The longest segment, in UTF-8 bytes. */
export const TEAM_SEGMENT_MAX_BYTES = 255
/** The most segments one path may have. */
export const TEAM_PATH_MAX_DEPTH = 32

export type TeamPathProblem =
  | "empty"
  | "empty_segment"
  | "dot_segment"
  | "control_character"
  | "backslash"
  | "segment_too_long"
  | "too_long"
  | "too_deep"

export class TeamPathError extends Error {
  constructor(
    readonly problem: TeamPathProblem,
    readonly path: string
  ) {
    super(`invalid team-files path ${JSON.stringify(path)}: ${problem.replace(/_/g, " ")}`)
    this.name = "TeamPathError"
  }
}

const utf8 = new TextEncoder()
const CONTROL = /\p{Cc}/u

function byteLength(value: string): number {
  return utf8.encode(value).length
}

/**
 * Validate and normalize a file or folder path: NFC, leading and trailing
 * `/` dropped, anything else wrong refused rather than repaired.
 */
export function normalizeTeamPath(raw: string): string {
  const path = raw.replace(/^\/+|\/+$/g, "").normalize("NFC")
  if (!path) throw new TeamPathError("empty", raw)
  if (byteLength(path) > TEAM_PATH_MAX_BYTES) throw new TeamPathError("too_long", raw)
  const segments = path.split("/")
  for (const segment of segments) {
    if (!segment) throw new TeamPathError("empty_segment", raw)
    if (segment === "." || segment === "..") throw new TeamPathError("dot_segment", raw)
    if (byteLength(segment) > TEAM_SEGMENT_MAX_BYTES) {
      throw new TeamPathError("segment_too_long", raw)
    }
    if (CONTROL.test(segment)) throw new TeamPathError("control_character", raw)
    if (segment.includes("\\")) throw new TeamPathError("backslash", raw)
  }
  if (segments.length > TEAM_PATH_MAX_DEPTH) throw new TeamPathError("too_deep", raw)
  return path
}

/** A folder path, or `""` for the root. */
export function normalizeTeamFolder(raw: string): string {
  return raw.replace(/^\/+|\/+$/g, "") ? normalizeTeamPath(raw) : ""
}

/**
 * The lowercase form uniqueness is decided on, one character at a time as the
 * server folds it (no context-sensitive rules such as a final sigma).
 */
export function teamPathKey(path: string): string {
  let key = ""
  for (const character of path) key += character.toLowerCase()
  return key
}

/** Join path pieces with `/`, normalized. An all-empty join is the root. */
export function joinTeamPath(...parts: string[]): string {
  return normalizeTeamFolder(
    parts
      .map((part) => part.replace(/^\/+|\/+$/g, ""))
      .filter(Boolean)
      .join("/")
  )
}

/** The last segment of a path. */
export function teamPathName(path: string): string {
  const index = path.lastIndexOf("/")
  return index < 0 ? path : path.slice(index + 1)
}

/** A parsed location. `path` is normalized; `""` is the workspace root. */
export interface TeamLocation {
  /** The workspace as written: an id or a name. */
  workspace: string
  path: string
  /** Written with a trailing `/`: the caller means a folder. */
  folder: boolean
}

export class TeamLocationError extends Error {
  constructor(
    message: string,
    readonly input: string
  ) {
    super(message)
    this.name = "TeamLocationError"
  }
}

export function isTeamLocation(value: string): boolean {
  return value.startsWith(TEAM_LOCATION_SCHEME)
}

/** Parse `team:<workspace>[/<path>]`. */
export function parseTeamLocation(value: string): TeamLocation {
  if (!isTeamLocation(value)) {
    throw new TeamLocationError(
      `${JSON.stringify(value)} is not a team-files location (team:<workspace>/<path>)`,
      value
    )
  }
  const rest = value.slice(TEAM_LOCATION_SCHEME.length)
  const slash = rest.indexOf("/")
  const workspace = (slash < 0 ? rest : rest.slice(0, slash)).trim()
  if (!workspace) {
    throw new TeamLocationError(
      `${JSON.stringify(value)} names no workspace (team:<workspace>/<path>)`,
      value
    )
  }
  const rawPath = slash < 0 ? "" : rest.slice(slash + 1)
  let path: string
  try {
    path = normalizeTeamFolder(rawPath)
  } catch (error) {
    throw new TeamLocationError(error instanceof Error ? error.message : String(error), value)
  }
  return { workspace, path, folder: path === "" || /\/$/.test(rawPath) }
}

/** `team:<workspace>/<path>`, the form users type back. */
export function formatTeamLocation(workspace: string, path: string): string {
  return path
    ? `${TEAM_LOCATION_SCHEME}${workspace}/${path}`
    : `${TEAM_LOCATION_SCHEME}${workspace}`
}

export interface TeamWorkspaceCandidate {
  id: string
  name: string
}

export class TeamWorkspaceError extends Error {
  constructor(
    readonly problem: "unknown" | "ambiguous",
    readonly reference: string,
    readonly candidates: TeamWorkspaceCandidate[]
  ) {
    const listed = candidates.map((candidate) => `${candidate.name} (${candidate.id})`).join(", ")
    super(
      problem === "ambiguous"
        ? `workspace ${JSON.stringify(reference)} matches several: ${listed}; use its id`
        : `no workspace ${JSON.stringify(reference)}${listed ? `; you can reach: ${listed}` : ""}`
    )
    this.name = "TeamWorkspaceError"
  }
}

/**
 * The workspace a reference means: an exact id first, then a name compared
 * case-insensitively. Several names matching is an error that lists them;
 * so is none, listing what the caller can reach.
 */
export function resolveTeamWorkspace(
  reference: string,
  workspaces: readonly TeamWorkspaceCandidate[]
): TeamWorkspaceCandidate {
  const byId = workspaces.find((workspace) => workspace.id === reference)
  if (byId) return byId
  const wanted = reference.normalize("NFC").toLocaleLowerCase("en-US")
  const named = workspaces.filter(
    (workspace) => workspace.name.normalize("NFC").toLocaleLowerCase("en-US") === wanted
  )
  if (named.length === 1) return named[0]
  if (named.length > 1) throw new TeamWorkspaceError("ambiguous", reference, named)
  throw new TeamWorkspaceError("unknown", reference, [...workspaces])
}
