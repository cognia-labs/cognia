/**
 * The agent's team files tools (ADR-0262).
 *
 * They run on the Host as the run's person, through that person's
 * collaboration session (the same grant exchange Files and the CLI use); no
 * collaboration credential reaches the agent or its sandbox. Locations are the
 * CLI's: `team:<workspace>/<path>`, a trailing `/` for a folder.
 *
 * - **Reading** (`team_files_list`, `team_files_read`, `team_files_versions`)
 *   names a workspace by id or name. `team_files_read` returns at most
 *   {@link TEAM_FILES_READ_MAX_BYTES} of text; a binary file is refused with a
 *   pointer to `team_files_download`.
 * - **Downloading** (`team_files_download`) writes one version into the run's
 *   working directory only, verified: the file appears there once its length
 *   and SHA-256 match the version (`fs_workspace_file_upload_*`).
 * - **Writing** (`team_files_upload`, `team_files_move`, `team_files_trash`)
 *   is outbound under ADR-0239: whoever is in the workspace sees it. These
 *   name the workspace by its id, so every write to one workspace carries the
 *   same outbound fingerprint. An upload reads its file from the run's
 *   working directory a slice at a time, builds on the path's current version
 *   (or refuses a path that exists, in `create` mode), and is recorded as an
 *   agent upload, which the *AI generated* view lists. There is no purge.
 *
 * Offered on a desktop and a headless Host, where a run has a working
 * directory; a phone or the web app gets the reading tools only; the
 * standalone CLI none (it signs in with its own `files` command). A run whose
 * person has no collaboration session is offered nothing.
 */

import type {
  ModuleToolEntry,
  ModuleToolFamily,
  ToolCallContext,
  ToolSurfaceContext,
} from "@/lib/modules/manifest-types"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { mediaTypeForFileName } from "@/lib/utils/media-type"
import type {
  TeamFileEntry,
  TeamFileListItem,
  TeamFilePrecondition,
  TeamFileVersionWithPins,
} from "@/types/team-files"

import { retryingTransport, TeamFilesClient } from "./client"
import { downloadTeamFile, TeamFileIntegrityError } from "./download"
import { isTeamFilesError } from "./errors"
import { teamFolderExists } from "./folders"
import {
  joinTeamPath,
  parseTeamLocation,
  resolveTeamWorkspace,
  TeamLocationError,
  teamPathName,
  TeamWorkspaceError,
  type TeamLocation,
} from "./location"
import type { TeamFilesSession, TeamWorkspace } from "./session"
import { hashTeamFileSource, TeamFileSourceChangedError, uploadTeamFile } from "./upload"
import {
  workspaceFileSink,
  workspaceFileSize,
  workspaceFileSource,
  type WorkspaceIoDeps,
} from "./workspace-io"

export const TEAM_FILES_TOOL_NAMES = {
  list: "team_files_list",
  read: "team_files_read",
  versions: "team_files_versions",
  download: "team_files_download",
  upload: "team_files_upload",
  move: "team_files_move",
  trash: "team_files_trash",
} as const

/** The most text `team_files_read` returns; past it the answer is marked truncated. */
export const TEAM_FILES_READ_MAX_BYTES = 256 * 1024
/** Items one `team_files_list` call returns at most. */
const LIST_MAX = 500
const LIST_DEFAULT = 200

/** Media types never worth decoding as text. */
const BINARY_MEDIA =
  /^(image|audio|video|font)\/|^application\/(pdf|zip|gzip|x-tar|x-7z|octet-stream|vnd\.)/

function entry(
  name: string,
  description: string,
  jsonSchema: Record<string, unknown>
): ModuleToolEntry {
  return { name, description, jsonSchema }
}

const location = (description: string) => ({ type: "string", minLength: 6, description })
const runPath = (description: string) => ({ type: "string", minLength: 1, description })

/** The tools a run is offered: the reading ones, plus the rest where it has a working directory. */
export function buildTeamFilesToolEntries(options: { workspaceTools: boolean }): ModuleToolEntry[] {
  const T = TEAM_FILES_TOOL_NAMES
  const reading = [
    entry(
      T.list,
      "List team files: with no location, the workspaces you can reach (name, id, your role); with team:<workspace>/<folder>/, the files and folders directly in it; with trash: true, that workspace's Trash. Files written by agents can be listed alone with view: agent.",
      {
        type: "object",
        additionalProperties: false,
        properties: {
          location: location(
            "team:<workspace>/<folder>/ (workspace by id or name). Omit to list workspaces."
          ),
          view: {
            type: "string",
            enum: ["all", "mine", "others", "agent"],
            description:
              "Whose current versions to list: all (default), yours, other people's, or agents'.",
          },
          trash: { type: "boolean", description: "List the workspace's Trash instead." },
          cursor: { type: "string", description: "nextCursor from the previous page." },
          limit: { type: "integer", minimum: 1, maximum: LIST_MAX },
        },
      }
    ),
    entry(
      T.read,
      `Read a team file as text: at most ${TEAM_FILES_READ_MAX_BYTES / 1024} KiB, marked truncated beyond that. Binary files are refused; use ${T.download} for those where it is offered.`,
      {
        type: "object",
        additionalProperties: false,
        required: ["location"],
        properties: {
          location: location("team:<workspace>/<path> of a file."),
          version_id: {
            type: "string",
            minLength: 1,
            description: "Read this version instead of the current one (from team_files_versions).",
          },
        },
      }
    ),
    entry(
      T.versions,
      "List a team file's versions, newest first: id, size, SHA-256, who uploaded it (person, agent or token), whether it is current, and whether a run holds it.",
      {
        type: "object",
        additionalProperties: false,
        required: ["location"],
        properties: { location: location("team:<workspace>/<path> of a file.") },
      }
    ),
  ]
  if (!options.workspaceTools) return reading
  return [
    ...reading,
    entry(
      T.download,
      "Download a team file version into this run's working directory, verified against its SHA-256. Nothing is written if the bytes do not match. An existing file is kept unless overwrite is true.",
      {
        type: "object",
        additionalProperties: false,
        required: ["location"],
        properties: {
          location: location("team:<workspace>/<path> of a file."),
          version_id: {
            type: "string",
            minLength: 1,
            description: "A version other than the current one.",
          },
          to: runPath(
            "Where to put it, relative to the working directory. Default: the file's name."
          ),
          overwrite: { type: "boolean", description: "Replace a file already at `to`." },
        },
      }
    ),
    entry(
      T.upload,
      "Upload a file from this run's working directory to team files, where everyone in the workspace sees it. By default it becomes a new version of the file at that path (or a new file); mode: create refuses a path that already has a file. Name the workspace by its id (from team_files_list).",
      {
        type: "object",
        additionalProperties: false,
        required: ["from", "location"],
        properties: {
          from: runPath("The file to upload, relative to the working directory."),
          location: location(
            "team:<workspace id>/<path>, or team:<workspace id>/<folder>/ to keep the file's name."
          ),
          mode: {
            type: "string",
            enum: ["new-version", "create"],
            description: "new-version (default) or create (refuse an existing path).",
          },
        },
      }
    ),
    entry(
      T.move,
      "Move or rename a team file or folder within one workspace. Name the workspace by its id.",
      {
        type: "object",
        additionalProperties: false,
        required: ["from", "to"],
        properties: {
          from: location("team:<workspace id>/<path> of the file, or <folder>/ for a folder."),
          to: location(
            "team:<workspace id>/<new path>; for a file, a trailing / moves it into that folder."
          ),
        },
      }
    ),
    entry(
      T.trash,
      "Move a team file or folder to the workspace's Trash, where people can restore it for 30 days. Name the workspace by its id.",
      {
        type: "object",
        additionalProperties: false,
        required: ["location"],
        properties: {
          location: location("team:<workspace id>/<path> of a file, or <folder>/ for a folder."),
        },
      }
    ),
  ]
}

/** What the tools reach the Host through. Swappable for tests. */
export interface TeamFilesToolDeps {
  /** The run's person's team files session, or null without a collaboration session. */
  resolveSession(): Promise<{ session: TeamFilesSession; context: CurrentCollabContext } | null>
  workspaces(context: CurrentCollabContext): Promise<TeamWorkspace[]>
  /** The run's working directory on this Host, when it has one. */
  runRoot(sessionId: string): Promise<string | undefined>
  io?: WorkspaceIoDeps
  /** Backoff base for retries; tests pass 0. */
  retryDelayMs?: number
}

type ToolError = { ok: false; code: string; error: string }
const fail = (code: string, error: string): ToolError => ({ ok: false, code, error })

class ToolFailure extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

/** Conflicts that are not about a taken path. */
const CONFLICT_WORDS: Record<string, string> = {
  version_mismatch: "the file changed since it was read; read it again and retry",
  revision_mismatch: "the file changed since it was read; read it again and retry",
  into_itself: "a folder cannot go inside itself",
  workspace_archived: "the workspace is archived; its files take no changes until it is restored",
  workspace_retired: "the workspace is retired; its files take no changes until it is restored",
}

/** A refusal in words the agent can act on, with a stable code. */
function describe(error: unknown): ToolError {
  if (error instanceof ToolFailure) return fail(error.code, error.message)
  if (error instanceof TeamLocationError) return fail("bad_location", error.message)
  if (error instanceof TeamWorkspaceError) return fail(`workspace_${error.problem}`, error.message)
  if (error instanceof TeamFileIntegrityError) {
    return fail("integrity", "the downloaded bytes did not match the version; nothing was written")
  }
  if (error instanceof TeamFileSourceChangedError) {
    return fail("source_changed", "the file changed while it was being read; nothing was uploaded")
  }
  if (isTeamFilesError(error)) {
    const words: Record<string, string> = {
      unauthorized:
        "the collaboration sign-in is missing or expired; the person must sign in again",
      forbidden: "this person's role in the workspace does not allow that",
      quota: "the workspace is out of space",
      disabled: "the organization has team files turned off",
      feature_unavailable: "team files are paused on this server",
      not_found: "no such file, folder or version",
      conflict: CONFLICT_WORDS[error.reason ?? ""] ?? "something already has that path",
      too_large: `the file is larger than the workspace accepts${error.maxBytes ? ` (${error.maxBytes} bytes)` : ""}`,
      invalid: error.message,
      rate_limited: "too many uploads are open; try again shortly",
      range: "the server no longer has those bytes; try again",
      unavailable: "the collaboration server is unavailable; try again later",
    }
    return fail(error.reason ?? error.kind, words[error.kind] ?? error.message)
  }
  return fail("failed", error instanceof Error ? error.message : String(error))
}

/** A path relative to the run's working directory, or why it is not one. */
function relativeRunPath(raw: unknown, field: string): string {
  const value = typeof raw === "string" ? raw.trim().replace(/\\/g, "/") : ""
  const segments = value.split("/").filter((segment) => segment !== "" && segment !== ".")
  if (!value || value.startsWith("/") || /^[A-Za-z]:/.test(value) || segments.length === 0) {
    throw new ToolFailure("bad_path", `${field} must be a path inside the working directory`)
  }
  if (segments.includes("..")) {
    throw new ToolFailure("bad_path", `${field} may not leave the working directory`)
  }
  return segments.join("/")
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

interface Opened {
  session: TeamFilesSession
  client: TeamFilesClient
  workspaces: TeamWorkspace[]
}

async function open(deps: TeamFilesToolDeps): Promise<Opened> {
  const resolved = await deps.resolveSession()
  if (!resolved) {
    throw new ToolFailure(
      "signed_out",
      "this person has no collaboration session; team files need them signed in to their organization"
    )
  }
  const { session, context } = resolved
  return {
    session,
    // Calls that are not transfers retry transient answers here; uploads
    // and downloads retry each request themselves.
    client: new TeamFilesClient({
      transport: retryingTransport(session.client.transport, {
        ...(deps.retryDelayMs !== undefined ? { retryDelayMs: deps.retryDelayMs } : {}),
      }),
      orgId: session.orgId,
    }),
    workspaces: await deps.workspaces(context),
  }
}

/** A location's workspace and path; a write requires the workspace by its id. */
function locate(
  opened: Opened,
  raw: unknown,
  field: string,
  options: { byIdOnly: boolean }
): { workspace: TeamWorkspace; at: TeamLocation } {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new ToolFailure("bad_location", `${field} is required (team:<workspace>/<path>)`)
  }
  const at = parseTeamLocation(raw.trim())
  const workspace = resolveTeamWorkspace(at.workspace, opened.workspaces) as TeamWorkspace
  if (options.byIdOnly && at.workspace !== workspace.id) {
    throw new ToolFailure(
      "workspace_by_id",
      `name the workspace by its id for changes: team:${workspace.id}/${at.path}`
    )
  }
  return { workspace, at }
}

async function fileAt(
  client: TeamFilesClient,
  workspaceId: string,
  path: string
): Promise<TeamFileEntry> {
  if (!path) throw new ToolFailure("not_a_file", "name a file, not the workspace root")
  const found = await client.lookup(workspaceId, path)
  if (!found) throw new ToolFailure("not_found", `no file at ${path}`)
  return found
}

function fileSummary(entry: TeamFileEntry) {
  const version = entry.currentVersion
  return {
    kind: "file" as const,
    name: entry.name,
    path: entry.path,
    byteLength: version.byteLength,
    mediaType: version.mediaType,
    versionId: version.id,
    sha256: version.sha256,
    uploadedBy: version.uploadMethod,
    updatedAt: new Date(entry.updatedAt).toISOString(),
    ...(entry.trashedAt !== null ? { trashedAt: new Date(entry.trashedAt).toISOString() } : {}),
  }
}

function itemSummary(item: TeamFileListItem) {
  return item.kind === "folder"
    ? { kind: "folder" as const, name: item.name, path: `${item.path}/` }
    : fileSummary(item)
}

function versionSummary(version: TeamFileVersionWithPins) {
  return {
    id: version.id,
    current: version.current,
    byteLength: version.byteLength,
    sha256: version.sha256,
    mediaType: version.mediaType,
    uploadedBy: version.uploadMethod,
    createdAt: new Date(version.createdAt).toISOString(),
    ...(version.promotedFromVersionId ? { restoredFrom: version.promotedFromVersionId } : {}),
    heldByRuns: version.pins.length,
  }
}

/** The version a call names, or the current one, checked to belong to the file. */
async function versionOf(
  client: TeamFilesClient,
  workspaceId: string,
  file: TeamFileEntry,
  versionId: string | undefined
) {
  if (!versionId || versionId === file.currentVersion.id) return file.currentVersion
  const found = (await client.versions(workspaceId, file.id)).find((v) => v.id === versionId)
  if (!found) throw new ToolFailure("not_found", `${file.path} has no version ${versionId}`)
  return found
}

async function runRoot(deps: TeamFilesToolDeps, sessionId: string): Promise<string> {
  const root = await deps.runRoot(sessionId)
  if (!root) {
    throw new ToolFailure("no_working_directory", "this run has no working directory on this Host")
  }
  return root
}

async function readText(
  client: TeamFilesClient,
  workspaceId: string,
  file: TeamFileEntry,
  version: { id: string; byteLength: number; mediaType: string; sha256: string },
  signal: AbortSignal | undefined
) {
  if (BINARY_MEDIA.test(version.mediaType)) {
    throw new ToolFailure(
      "binary_file",
      `${file.path} is ${version.mediaType}, not text; download it instead`
    )
  }
  const response = await client.download(workspaceId, file.id, {
    versionId: version.id,
    ...(signal ? { signal } : {}),
  })
  const reader = response.body?.getReader()
  const chunks: Uint8Array[] = []
  let held = 0
  if (reader) {
    try {
      while (held <= TEAM_FILES_READ_MAX_BYTES) {
        const { done, value } = await reader.read()
        if (done) break
        if (value?.length) {
          chunks.push(value)
          held += value.length
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined)
    }
  }
  const bytes = new Uint8Array(Math.min(held, TEAM_FILES_READ_MAX_BYTES))
  let offset = 0
  for (const chunk of chunks) {
    const take = Math.min(chunk.length, bytes.length - offset)
    if (take <= 0) break
    bytes.set(chunk.subarray(0, take), offset)
    offset += take
  }
  const truncated = version.byteLength > bytes.length
  if (bytes.includes(0)) {
    throw new ToolFailure("binary_file", `${file.path} holds binary data; download it instead`)
  }
  let text: string
  try {
    // A cut in the middle of a character is held back rather than refused.
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated })
  } catch {
    throw new ToolFailure("binary_file", `${file.path} is not UTF-8 text; download it instead`)
  }
  return {
    ok: true as const,
    path: file.path,
    versionId: version.id,
    sha256: version.sha256,
    mediaType: version.mediaType,
    byteLength: version.byteLength,
    truncated,
    text,
  }
}

/** Run one tool call. Every refusal resolves to `{ ok: false, code, error }`. */
export async function runTeamFilesTool(
  name: string,
  args: Record<string, unknown>,
  deps: TeamFilesToolDeps,
  call: Pick<ToolCallContext, "sessionId" | "executionRunId" | "signal">
): Promise<unknown> {
  try {
    const T = TEAM_FILES_TOOL_NAMES
    const opened = await open(deps)
    const { client } = opened
    switch (name) {
      case T.list: {
        const raw = stringArg(args, "location")
        if (!raw || raw === "team:") {
          return {
            ok: true,
            workspaces: opened.workspaces.map((workspace) => ({
              id: workspace.id,
              name: workspace.name,
              role: workspace.role,
              ...(workspace.featureState === "read-only" ? { readOnly: true } : {}),
            })),
          }
        }
        const { workspace, at } = locate(opened, raw, "location", { byIdOnly: false })
        const limit = Math.min(
          LIST_MAX,
          typeof args.limit === "number" && args.limit >= 1 ? Math.floor(args.limit) : LIST_DEFAULT
        )
        const cursor = stringArg(args, "cursor")
        if (args.trash === true) {
          const page = await client.trashList(workspace.id, {
            limit,
            ...(cursor ? { cursor } : {}),
          })
          return {
            ok: true,
            workspace: { id: workspace.id, name: workspace.name },
            trash: page.items.map(fileSummary),
            ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
          }
        }
        const view = args.view
        const page = await client.list(workspace.id, {
          ...(at.path ? { prefix: at.path } : {}),
          ...(view === "mine" || view === "others" || view === "agent" ? { view } : {}),
          limit,
          ...(cursor ? { cursor } : {}),
        })
        if (!(await teamFolderExists(client, workspace.id, at.path, { listed: page }))) {
          throw new ToolFailure("not_found", `no folder at ${at.path}`)
        }
        return {
          ok: true,
          workspace: { id: workspace.id, name: workspace.name },
          folder: at.path ? `${at.path}/` : "",
          items: page.items.map(itemSummary),
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        }
      }

      case T.read: {
        const { workspace, at } = locate(opened, args.location, "location", { byIdOnly: false })
        const file = await fileAt(client, workspace.id, at.path)
        const version = await versionOf(client, workspace.id, file, stringArg(args, "version_id"))
        return await readText(client, workspace.id, file, version, call.signal)
      }

      case T.versions: {
        const { workspace, at } = locate(opened, args.location, "location", { byIdOnly: false })
        const file = await fileAt(client, workspace.id, at.path)
        const versions = await client.versions(workspace.id, file.id)
        return { ok: true, path: file.path, versions: versions.map(versionSummary) }
      }

      case T.download: {
        const { workspace, at } = locate(opened, args.location, "location", { byIdOnly: false })
        const root = await runRoot(deps, call.sessionId)
        const file = await fileAt(client, workspace.id, at.path)
        const version = await versionOf(client, workspace.id, file, stringArg(args, "version_id"))
        const to = relativeRunPath(stringArg(args, "to") ?? file.name, "to")
        const rawSink = workspaceFileSink(
          {
            root,
            relPath: to,
            byteLength: version.byteLength,
            sha256: version.sha256,
            ...(args.overwrite === true ? { replace: true } : {}),
          },
          deps.io
        )
        // A12 sibling: after one local write fails, reject any further append/commit
        // immediately so bytes cannot be spliced onto a partial temp file.
        let writeFailure: unknown = null
        const sink = {
          held: () => rawSink.held(),
          readHeld: () => rawSink.readHeld(),
          append: async (chunk: Uint8Array) => {
            if (writeFailure) throw writeFailure
            try {
              await rawSink.append(chunk)
            } catch (error) {
              writeFailure = error
              throw error
            }
          },
          reset: () => rawSink.reset(),
          commit: async () => {
            if (writeFailure) throw writeFailure
            await rawSink.commit()
          },
          abort: () => rawSink.abort(),
        }
        try {
          await downloadTeamFile({
            client: opened.session.client,
            workspaceId: workspace.id,
            entryId: file.id,
            version,
            sink,
            ...(deps.retryDelayMs !== undefined ? { retryDelayMs: deps.retryDelayMs } : {}),
            ...(call.signal ? { signal: call.signal } : {}),
          })
          await sink.commit()
        } catch (error) {
          await sink.abort()
          if (error instanceof Error && /already exists/.test(error.message)) {
            throw new ToolFailure(
              "exists",
              `${to} already exists; pass overwrite: true to replace it`
            )
          }
          throw error
        }
        return {
          ok: true,
          path: to,
          from: file.path,
          versionId: version.id,
          sha256: version.sha256,
          byteLength: version.byteLength,
        }
      }

      case T.upload: {
        const from = relativeRunPath(args.from, "from")
        const { workspace, at } = locate(opened, args.location, "location", { byIdOnly: true })
        const root = await runRoot(deps, call.sessionId)
        const target = at.folder ? joinTeamPath(at.path, teamPathName(from)) : at.path
        if (!target) throw new ToolFailure("bad_location", "name a path to upload to")
        const sized = await workspaceFileSize(root, from, deps.io)
        if ("problem" in sized) {
          const words = {
            missing: "there is no file",
            folder: "it is a folder",
            link: "it is a link",
          }
          throw new ToolFailure(
            `source_${sized.problem}`,
            `cannot upload ${from}: ${words[sized.problem]}`
          )
        }
        const source = workspaceFileSource(root, from, sized.size, deps.io)
        const current = await client.lookup(workspace.id, target)
        if (current && args.mode === "create") {
          throw new ToolFailure("exists", `${current.path} already exists; mode create refuses it`)
        }
        const sha256 = await hashTeamFileSource(source, call.signal ? { signal: call.signal } : {})
        if (
          current &&
          current.currentVersion.sha256 === sha256 &&
          current.currentVersion.byteLength === sized.size
        ) {
          return {
            ok: true,
            unchanged: true,
            path: current.path,
            versionId: current.currentVersion.id,
            sha256,
            byteLength: sized.size,
          }
        }
        const precondition: TeamFilePrecondition = current
          ? { kind: "baseVersion", versionId: current.currentVersion.id }
          : { kind: "mustNotExist" }
        const uploaded = await uploadTeamFile({
          client: opened.session.client,
          workspaceId: workspace.id,
          path: current?.path ?? target,
          source,
          mediaType: mediaTypeForFileName(target),
          precondition,
          sha256,
          origin: {
            method: "agent",
            sessionId: call.sessionId,
            ...(call.executionRunId ? { runId: call.executionRunId } : {}),
          },
          ...(deps.retryDelayMs !== undefined ? { retryDelayMs: deps.retryDelayMs } : {}),
          ...(call.signal ? { signal: call.signal } : {}),
        })
        return {
          ok: true,
          path: uploaded.committed.entry.path,
          location: `team:${workspace.id}/${uploaded.committed.entry.path}`,
          versionId: uploaded.committed.version.id,
          sha256: uploaded.committed.version.sha256,
          byteLength: uploaded.committed.version.byteLength,
          newFile: !current,
        }
      }

      case T.move: {
        const source = locate(opened, args.from, "from", { byIdOnly: true })
        const destination = locate(opened, args.to, "to", { byIdOnly: true })
        if (source.workspace.id !== destination.workspace.id) {
          throw new ToolFailure("other_workspace", "team files move only within their workspace")
        }
        if (!source.at.path) throw new ToolFailure("bad_location", "name what to move")
        const file = source.at.folder
          ? null
          : await client.lookup(source.workspace.id, source.at.path)
        if (file) {
          const to = destination.at.folder
            ? joinTeamPath(destination.at.path, file.name)
            : destination.at.path
          if (!to) throw new ToolFailure("bad_location", "name where to move it")
          const moved = await client.move(source.workspace.id, file.id, to, {
            baseRevision: file.revision,
          })
          return { ok: true, kind: "file", from: file.path, path: moved.path }
        }
        if (!destination.at.path) throw new ToolFailure("bad_location", "name where to move it")
        const moved = await client.moveFolder(
          source.workspace.id,
          source.at.path,
          destination.at.path
        )
        return {
          ok: true,
          kind: "folder",
          from: `${source.at.path}/`,
          path: `${moved.path}/`,
          files: moved.moved,
        }
      }

      case T.trash: {
        const { workspace, at } = locate(opened, args.location, "location", { byIdOnly: true })
        if (!at.path) throw new ToolFailure("bad_location", "name what to move to the Trash")
        const file = at.folder ? null : await client.lookup(workspace.id, at.path)
        if (file) {
          await client.trash(workspace.id, file.id, { baseRevision: file.revision })
          return { ok: true, kind: "file", path: file.path }
        }
        const { trashed } = await client.trashFolder(workspace.id, at.path)
        return { ok: true, kind: "folder", path: `${at.path}/`, files: trashed }
      }

      default:
        return fail("unknown_tool", `${name} is not a team files tool`)
    }
  } catch (error) {
    return describe(error)
  }
}

/** Where `run` and `surface` take their host effects from. Swappable for tests. */
let depsOverride: (() => TeamFilesToolDeps) | null = null

/** Inject the tools' host deps (tests). Pass `null` to restore the default. */
export function __setTeamFilesToolDepsForTesting(fn: (() => TeamFilesToolDeps) | null): void {
  depsOverride = fn
}

async function resolveDeps(): Promise<TeamFilesToolDeps> {
  if (depsOverride) return depsOverride()
  const [{ resolveTeamFilesSession, loadTeamWorkspaces }, { resolveSessionCwd }] =
    await Promise.all([import("./session"), import("@/lib/workspace/session-cwd")])
  return {
    resolveSession: () => resolveTeamFilesSession(),
    workspaces: (context) => loadTeamWorkspaces(context),
    runRoot: (sessionId) => resolveSessionCwd(sessionId),
  }
}

/** Whether a run on `host` has a working directory the downloads and uploads use. */
function hasWorkspace(host: ToolSurfaceContext["host"]): boolean {
  return host === "desktop" || host === "brain"
}

export const toolFamily: ModuleToolFamily = {
  async surface(ctx: ToolSurfaceContext) {
    if (!ctx.session?.id || ctx.host === "cli") return null
    const deps = await resolveDeps()
    // Offered only to a person with a collaboration session: no network here.
    const resolved = await deps.resolveSession().catch(() => null)
    if (!resolved) return null
    return { tools: buildTeamFilesToolEntries({ workspaceTools: hasWorkspace(ctx.host) }) }
  },
  async run(name, args, call) {
    return runTeamFilesTool(name, args, await resolveDeps(), call)
  },
}
