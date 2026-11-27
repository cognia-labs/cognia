/**
 * Team file inputs on a chat turn (ADR-0262 S6).
 *
 * A person picks team file versions for their next message (the composer's
 * `+` menu, or Files' "Use in chat"). The turn carries them as
 * `teamFileInputs` in its send options; the Host that runs it pins each
 * version, fetches it into the run's working directory and only then starts
 * the agent, which learns the paths from the turn's context envelope
 * ({@link formatTeamFileInputsSection}).
 *
 * The field is not in the plugin contract's `SendOptions`: it is Host-only,
 * never read by a runtime, and rides Rust's `SendOptions.extra` flatten to a
 * paired Host like the other envelope fields. {@link withTeamFileInputs} sets
 * it and {@link teamFileInputsOf} reads it back, validated, because on a
 * paired Host it arrives from a client.
 *
 * Where each input lands is a pure function of the list
 * ({@link placeTeamFileInputs}), so the client that writes the envelope and
 * the Host that writes the files agree without telling each other.
 */

import type { SendOptions } from "@cognia/agent-config-types"
import { loadPort } from "@/lib/modules/ports"
import {
  isTeamFileRunInputsFailure,
  type TeamFileRunInputPlacement,
  type TeamFileRunInputsFailureCode,
  type TeamFileRunInputsPort,
} from "@/types/modules/ports/team-file-run-inputs"
import type { TeamFileRunInput } from "@/types/team-files"

/** The folder, relative to the run's working directory, that inputs land under. */
export const TEAM_INPUTS_DIR = ".cognia/team-inputs"

/** Ignores everything beside it, so the copies never reach a commit. */
export const TEAM_INPUTS_IGNORE_FILE = `${TEAM_INPUTS_DIR}/.gitignore`

/** At most this many files join one turn. */
export const TEAM_FILE_INPUTS_MAX = 20

/** Why a turn's inputs were refused or could not be made ready. */
export type TeamFileInputsErrorCode =
  | TeamFileRunInputsFailureCode
  /** The list is malformed (on a paired Host: what a client sent). */
  | "invalid"
  | "too_many"
  /** The run has no working directory to put files in. */
  | "no_folder"
  /** Nothing on this Host provides run inputs (the team files module is off). */
  | "no_provider"
  /** Anything else; the message says what. */
  | "failed"

export class TeamFileInputsError extends Error {
  constructor(
    readonly code: TeamFileInputsErrorCode,
    message: string,
    readonly path?: string
  ) {
    super(message)
    this.name = "TeamFileInputsError"
  }
}

const SHA256 = /^[0-9a-f]{64}$/

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

/** A workspace path: relative, `/`-separated, no empty, `.` or `..` segment. */
function isWorkspacePath(value: unknown): value is string {
  if (!nonEmpty(value) || value.includes("\\") || value.startsWith("/")) return false
  return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
}

function parseOne(raw: unknown): TeamFileRunInput {
  if (!raw || typeof raw !== "object") {
    throw new TeamFileInputsError("invalid", "a team file input is not an object")
  }
  const value = raw as Record<string, unknown>
  const { workspaceId, workspaceName, entryId, versionId, path, byteLength, sha256, mediaType } =
    value
  if (
    !nonEmpty(workspaceId) ||
    !nonEmpty(entryId) ||
    !nonEmpty(versionId) ||
    typeof workspaceName !== "string" ||
    !isWorkspacePath(path) ||
    typeof byteLength !== "number" ||
    !Number.isSafeInteger(byteLength) ||
    byteLength < 0 ||
    typeof sha256 !== "string" ||
    !SHA256.test(sha256) ||
    typeof mediaType !== "string"
  ) {
    throw new TeamFileInputsError(
      "invalid",
      "a team file input is missing a field or has a bad one",
      typeof path === "string" ? path : undefined
    )
  }
  return {
    workspaceId,
    workspaceName,
    entryId,
    versionId,
    path,
    byteLength,
    sha256,
    mediaType: mediaType || "application/octet-stream",
  }
}

/**
 * A list of inputs, validated. Absent means none. The same file twice (one
 * workspace, one path) keeps the first; more than
 * {@link TEAM_FILE_INPUTS_MAX} files is refused rather than cut short.
 */
export function parseTeamFileInputs(value: unknown): TeamFileRunInput[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new TeamFileInputsError("invalid", "team file inputs are not a list")
  }
  const seen = new Set<string>()
  const inputs: TeamFileRunInput[] = []
  for (const raw of value) {
    const input = parseOne(raw)
    const key = `${input.workspaceId}\u0000${input.path}`
    if (seen.has(key)) continue
    seen.add(key)
    inputs.push(input)
  }
  if (inputs.length > TEAM_FILE_INPUTS_MAX) {
    throw new TeamFileInputsError(
      "too_many",
      `at most ${TEAM_FILE_INPUTS_MAX} team files can join one turn`
    )
  }
  return inputs
}

/** The inputs a turn's send options carry, validated. */
export function teamFileInputsOf(options: SendOptions | undefined | null): TeamFileRunInput[] {
  return parseTeamFileInputs((options as Record<string, unknown> | undefined)?.teamFileInputs)
}

/**
 * The inputs a persisted user turn was sent with (`metadata.teamFileInputs`),
 * so an edit or a regenerate fetches the same versions again. Metadata is
 * persisted and synced, so a malformed value reads as none rather than
 * breaking the resend.
 */
export function teamFileInputsOfMetadata(metadata: unknown): TeamFileRunInput[] {
  if (!metadata || typeof metadata !== "object") return []
  try {
    return parseTeamFileInputs((metadata as { teamFileInputs?: unknown }).teamFileInputs)
  } catch {
    return []
  }
}

/** `options` carrying `inputs`; none removes the field. */
export function withTeamFileInputs(
  options: SendOptions,
  inputs: readonly TeamFileRunInput[]
): SendOptions {
  const next = { ...options } as SendOptions & { teamFileInputs?: TeamFileRunInput[] }
  if (inputs.length > 0) next.teamFileInputs = [...inputs]
  else delete next.teamFileInputs
  return next
}

const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/** A workspace name as one folder name that every platform accepts. */
function folderNameFor(name: string, fallback: string): string {
  const cleaned = name
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .slice(0, 80)
    .trim()
  const usable = cleaned || fallback
  return RESERVED_NAME.test(usable) ? `${usable}_` : usable
}

/**
 * Where each input lands, relative to the run's working directory:
 * `.cognia/team-inputs/<workspace>/<path>`. Two workspaces whose names make
 * the same folder are told apart by the later one's id, in list order.
 */
export function placeTeamFileInputs(
  inputs: readonly TeamFileRunInput[]
): TeamFileRunInputPlacement[] {
  const folderOf = new Map<string, string>()
  const taken = new Map<string, string>()
  const placements: TeamFileRunInputPlacement[] = []
  for (const input of inputs) {
    let folder = folderOf.get(input.workspaceId)
    if (folder === undefined) {
      const base = folderNameFor(input.workspaceName, input.workspaceId)
      const owner = taken.get(base.toLowerCase())
      folder =
        owner === undefined || owner === input.workspaceId
          ? base
          : folderNameFor(`${base}-${input.workspaceId}`, input.workspaceId)
      folderOf.set(input.workspaceId, folder)
      taken.set(folder.toLowerCase(), input.workspaceId)
    }
    placements.push({ input, relPath: `${TEAM_INPUTS_DIR}/${folder}/${input.path}` })
  }
  return placements
}

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

/**
 * The envelope section that tells the agent where the inputs are. English,
 * like all prompt scaffolding: the model reads it, the person does not.
 */
export function formatTeamFileInputsSection(inputs: readonly TeamFileRunInput[]): string {
  if (inputs.length === 0) return ""
  const lines = placeTeamFileInputs(inputs).map(
    ({ input, relPath }) =>
      `- \`${relPath}\`: team:${input.workspaceId}/${input.path} (version ${input.versionId}, ${sizeLabel(input.byteLength)}, ${input.mediaType})`
  )
  return [
    "Team files the user attached. Before this turn started they were copied into the working directory, at the version shown:",
    ...lines,
    "They are local copies. Changing one changes nothing in team files; upload it with team_files_upload to share a change.",
  ].join("\n")
}

/** The code a failure to make inputs ready is reported under. */
export function teamFileInputsErrorCode(error: unknown): TeamFileInputsErrorCode {
  if (error instanceof TeamFileInputsError) return error.code
  if (isTeamFileRunInputsFailure(error)) return error.code
  return "failed"
}

/** The input path a failure names, when it is about one file. */
export function teamFileInputsErrorPath(error: unknown): string | undefined {
  if (error instanceof TeamFileInputsError) return error.path
  if (isTeamFileRunInputsFailure(error)) return error.path
  return undefined
}

/** The `chat.inlineError.teamFileInputs.*` message for each code. */
export const TEAM_FILE_INPUTS_MESSAGE_KEYS: Record<TeamFileInputsErrorCode, string> = {
  signed_out: "signedOut",
  forbidden: "forbidden",
  not_found: "notFound",
  digest_mismatch: "digestMismatch",
  integrity: "integrity",
  unavailable: "unavailable",
  write_failed: "writeFailed",
  disabled: "disabled",
  invalid: "invalid",
  too_many: "tooMany",
  no_folder: "noFolder",
  no_provider: "noProvider",
  failed: "failed",
}

/**
 * A failure in the person's words. `t` reads `chat.inlineError.teamFileInputs`
 * (keys from {@link TEAM_FILE_INPUTS_MESSAGE_KEYS}); a failure about no one
 * file says "a team file".
 */
export function teamFileInputsMessage(
  error: unknown,
  t: (key: string, values?: Record<string, string | number>) => string
): string {
  const code = teamFileInputsErrorCode(error)
  return t(TEAM_FILE_INPUTS_MESSAGE_KEYS[code], {
    path: teamFileInputsErrorPath(error) ?? t("aFile"),
    max: TEAM_FILE_INPUTS_MAX,
    detail: error instanceof Error ? error.message : String(error),
  })
}

export interface PrepareTeamFileInputsInput {
  runId: string
  /** The run's final working directory on this Host. */
  root: string | undefined
  inputs: readonly TeamFileRunInput[]
  signal?: AbortSignal
  /** The provider; defaults to the `team-file-run-inputs` port. */
  loadProvider?: () => Promise<TeamFileRunInputsPort | null>
}

/**
 * Make a turn's inputs ready in its working directory, or throw: the caller
 * refuses the turn rather than start an agent without its files. Nothing to
 * do resolves at once.
 */
export async function prepareTeamFileInputs(input: PrepareTeamFileInputsInput): Promise<void> {
  if (input.inputs.length === 0) return
  if (!input.root) {
    throw new TeamFileInputsError("no_folder", "this run has no working directory for team files")
  }
  const provider = await (input.loadProvider ?? (() => loadPort("team-file-run-inputs")))()
  if (!provider) {
    throw new TeamFileInputsError("no_provider", "team files are not available on this Host")
  }
  await provider.prepare({
    runId: input.runId,
    root: input.root,
    placements: placeTeamFileInputs(input.inputs),
    ignoreFile: TEAM_INPUTS_IGNORE_FILE,
    ...(input.signal ? { signal: input.signal } : {}),
  })
}
