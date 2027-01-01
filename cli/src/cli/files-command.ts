/**
 * `cognia-agent files <verb>` — a workspace's team files on the collaboration
 * server (ADR-0262), addressed as `team:<workspace>/<path>`.
 *
 *   ls [team:<ws>[/<folder>]] [--recursive] [--view all|mine|others|agent]
 *   stat | versions | cat team:<ws>/<path>
 *   upload <local>… team:<ws>/<path or folder/> [--force | --if-absent] [--type t]
 *   download team:<ws>/<path or folder> [-o <dest>] [--version-id <id>] [--force]
 *   mv team:<ws>/<from> team:<ws>/<to>
 *   rm team:<ws>/<path> [--recursive]          (to the trash)
 *   restore team:<ws>/<path> [--to <path>] [--id <entry>]
 *   token issue|list|revoke team:<ws> …
 *   host <action> …                            (the Host's local Files library)
 *
 * It runs on any machine that can reach the collaboration server; no Host is
 * involved. Who it acts as is `../team-files/connection`: an access token for
 * CI, or the local account's sign-in. Transfers resume (`../team-files/
 * transfers`), and every download is checked against the version's SHA-256.
 *
 * `--json` turns every answer into one JSON object on stdout and every failure
 * into one on stderr. Exit codes are stable, so a script can branch on them:
 * 0 done, 1 failed, 2 usage, 3 conflict, 4 quota or too large, 5 not allowed,
 * 6 not signed in (or a dead token), 7 not found.
 *
 * `files host <action>` is what `files <action>` used to be: the generated
 * `files_library_*` commands of the selected Host, through the API plane.
 */

import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

import { downloadTeamFile, TeamFileIntegrityError } from "@/lib/team-files/download"
import { TeamFilesError } from "@/lib/team-files/errors"
import { teamFolderExists } from "@/lib/team-files/folders"
import {
  formatTeamLocation,
  isTeamLocation,
  joinTeamPath,
  normalizeTeamPath,
  parseTeamLocation,
  resolveTeamWorkspace,
  TeamLocationError,
  TeamPathError,
  teamPathKey,
  teamPathName,
  TeamWorkspaceError,
  type TeamLocation,
  type TeamWorkspaceCandidate,
} from "@/lib/team-files/location"
import { TeamFileSourceChangedError, type TeamFileUploadProgress } from "@/lib/team-files/upload"
import type { MessageResolver } from "@/lib/headless/i18n"
import type {
  TeamFileEntry,
  TeamFileListItem,
  TeamFileToken,
  TeamFileTokenScope,
  TeamFileVersion,
  TeamFileView,
} from "@/types/team-files"

import { listCommands, findByGroupAction } from "../api/catalog"
import { resolveHome } from "../config/load"
import type { LogtoSessionFs } from "../config/logto-session"
import {
  connectTeamFiles,
  type TeamFilesConnection,
  type TeamFilesConnectionProblem,
  type TeamFilesConnectionResult,
} from "../team-files/connection"
import { streamByteSink } from "../team-files/local-files"
import { resolveCliLocale, teamFilesMessages } from "../team-files/messages"
import { UploadResumeStore, uploadResumeDir, type ResumeStoreFs } from "../team-files/resume-store"
import {
  downloadOne,
  LocalFileExistsError,
  planDownloadTree,
  planUpload,
  stopsTheBatch,
  uploadOne,
  type DownloadOutcome,
  type UploadMode,
  type UploadOutcome,
  type UploadSource,
} from "../team-files/transfers"
import { formatBytes } from "../util/disk"

import { dispatchDerived } from "./api-dispatch"
import {
  boolFlag,
  parseCommandArgv,
  stringFlag,
  type CommandArgs,
  type FlagKind,
  type ParsedArgs,
} from "./args"
import { emitFailure, type CliFailure, type FailureCause } from "./errors"
import { realOutput, withJsonFailure, type OutputSink } from "./output"

/** Stable exit codes. */
export const FILES_EXIT = {
  ok: 0,
  failure: 1,
  usage: 2,
  conflict: 3,
  quota: 4,
  forbidden: 5,
  unauthorized: 6,
  notFound: 7,
} as const

/** Flags every verb takes: how to answer, and who is asking which server. */
export const COMMON_FLAGS: Record<string, FlagKind> = {
  json: "switch",
  help: "switch",
  server: "value",
  org: "value",
  "token-file": "value",
  account: "value",
}

/**
 * What each verb's line may hold. A verb acts only on a line that fits: the
 * second target of `rm`, or a `restore --id` with its value forgotten, would
 * otherwise be dropped and something else done instead.
 */
export const VERBS: Record<string, { flags?: Record<string, FlagKind>; targets: number }> = {
  ls: { flags: { recursive: "switch", view: "value" }, targets: 1 },
  stat: { targets: 1 },
  versions: { targets: 1 },
  upload: {
    flags: { force: "switch", "if-absent": "switch", type: "value" },
    targets: Number.POSITIVE_INFINITY,
  },
  download: {
    flags: { output: "value", "version-id": "value", force: "switch" },
    targets: 1,
  },
  cat: { flags: { "version-id": "value" }, targets: 1 },
  mv: { targets: 2 },
  rm: { flags: { recursive: "switch" }, targets: 1 },
  restore: { flags: { to: "value", id: "value" }, targets: 1 },
  "token issue": {
    flags: { name: "value", scope: "value", expires: "value", output: "value", force: "switch" },
    targets: 1,
  },
  "token list": { targets: 1 },
  "token revoke": { targets: 2 },
}

const ALL_FLAGS = new Map<string, FlagKind>(
  [COMMON_FLAGS, ...Object.values(VERBS).map((verb) => verb.flags ?? {})].flatMap(Object.entries)
)

/** The line as every verb's flags together read it, which is enough to name the verb. */
function parseFilesArgv(argv: readonly string[], maxWords = Number.POSITIVE_INFINITY): CommandArgs {
  return parseCommandArgv(argv, { flags: ALL_FLAGS, maxWords })
}

/** What the verb's line holds that the verb would not act on, one sentence each. */
function lineProblems(t: MessageResolver, argv: readonly string[], verb: string): string[] {
  const shape = VERBS[verb]!
  // `files <verb> <targets>`, the verb being one word or two.
  const args = parseFilesArgv(argv, 1 + verb.split(" ").length + shape.targets)
  const takes = { ...COMMON_FLAGS, ...shape.flags }
  const strange = Object.keys(args.flags).filter((name) => !Object.hasOwn(takes, name))
  // `--id "$ID"` with nothing in the variable: no option here means anything
  // when empty, and reading it as absent would restore some other copy.
  const empty = Object.keys(args.flags).filter((name) => args.flags[name] === "")
  return [
    ...empty.map((flag) => t("usage.missingValue", { flag })),
    ...args.problems.map((problem) => {
      switch (problem.kind) {
        case "missing-value":
          return t("usage.missingValue", { flag: problem.flag })
        case "takes-no-value":
          return t("usage.takesNoValue", { flag: problem.flag, value: problem.value })
        case "surplus":
          return t("usage.surplus", { words: problem.words.join(" ") })
      }
    }),
    ...(strange.length > 0
      ? [t("usage.unknownFlags", { verb, flags: strange.map((name) => `--${name}`).join(", ") })]
      : []),
  ]
}

const VIEWS: readonly TeamFileView[] = ["all", "mine", "others", "agent"]

/** Tokens live at most this long; the server enforces it too. */
const MAX_TOKEN_LIFETIME_MS = 366 * 24 * 60 * 60 * 1000

export interface FilesCommandDeps {
  out?: OutputSink
  /** The full argv, parsed again by the contract of the verb it names. */
  argv: string[]
  env?: Record<string, string | undefined>
  home?: string
  cwd?: string
  locale?: "en" | "zh-CN"
  fetchImpl?: typeof fetch
  sessionFs?: LogtoSessionFs
  resumeFs?: ResumeStoreFs
  /** Replaces the connection resolution (tests). */
  connect?: (args: ParsedArgs) => Promise<TeamFilesConnectionResult>
  /** Raw bytes to standard output (`cat`). */
  writeStdout?: (bytes: Uint8Array) => Promise<void>
  /** Raw text to standard error (progress). */
  writeStderr?: (text: string) => void
  /** Whether standard error is a terminal; progress is drawn only there. */
  isTTY?: boolean
  now?: () => number
  /** Backoff base for retries; tests pass 0. */
  retryDelayMs?: number
  dispatchHost?: typeof dispatchDerived
}

/** A mistake in how the command was called. */
class FilesUsageError extends Error {
  constructor(
    message: string,
    readonly fix: string[] = []
  ) {
    super(message)
    this.name = "FilesUsageError"
  }
}

/** Something named that is not there (a version, an empty folder, a trashed copy). */
class FilesNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "FilesNotFoundError"
  }
}

interface Ctx {
  args: ParsedArgs
  out: OutputSink
  t: MessageResolver
  json: boolean
  conn: TeamFilesConnection
  cwd: string
  home: string
  now: () => number
  deps: FilesCommandDeps
  progress: Progress
}

// ── Entry ───────────────────────────────────────────────────────────────────

export async function filesCommand(parsed: ParsedArgs, deps: FilesCommandDeps): Promise<number> {
  const env = deps.env ?? process.env
  const home = deps.home ?? resolveHome(env, os.homedir())
  const t = teamFilesMessages(deps.locale ?? resolveCliLocale(env, home))
  const baseOut = deps.out ?? realOutput

  // The Host's library commands keep the first parse: their flags are theirs.
  if (parsed.subcommand === "host") return hostSub(parsed, baseOut, t, deps)

  const args = parseFilesArgv(deps.argv)
  const json = boolFlag(args, "json")
  const out: OutputSink = json ? withJsonFailure(baseOut) : baseOut
  const verb = args.subcommand
  if (args.help || verb === "help") {
    out.write(t("help"))
    return FILES_EXIT.ok
  }
  if (!verb) {
    out.error(t("help"))
    return FILES_EXIT.usage
  }
  if (verb !== "token" && !Object.hasOwn(VERBS, verb)) {
    return emitFailure(
      out,
      { error: t("usage.unknownVerb", { verb }), cause: "invalid-request", fix: [t("fix.help")] },
      FILES_EXIT.usage
    )
  }
  const line = verb === "token" ? `token ${args.positionals[0] ?? ""}` : verb
  const problems = Object.hasOwn(VERBS, line)
    ? lineProblems(t, deps.argv, line)
    : [t("usage.token")]
  if (problems.length > 0) {
    return emitFailure(
      out,
      {
        error: problems.join("; "),
        cause: "invalid-request",
        fix: [t(`usage.${verb}`), t("fix.help")],
      },
      FILES_EXIT.usage
    )
  }

  const connect =
    deps.connect ??
    ((connectArgs: ParsedArgs) =>
      connectTeamFiles(connectArgs, {
        env,
        home,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.sessionFs ? { sessionFs: deps.sessionFs } : {}),
        ...(deps.retryDelayMs !== undefined ? { retryDelayMs: deps.retryDelayMs } : {}),
      }))
  const connected = await connect(args)
  if (!connected.ok) return connectionFailure(out, t, connected.problem)

  const now = deps.now ?? Date.now
  const progress = progressReporter(
    !json && (deps.isTTY ?? process.stderr.isTTY === true),
    deps.writeStderr ?? ((text) => process.stderr.write(text)),
    now
  )
  const ctx: Ctx = {
    args,
    out,
    t,
    json,
    conn: connected.connection,
    cwd: deps.cwd ?? process.cwd(),
    home,
    now,
    deps,
    progress,
  }
  try {
    switch (verb) {
      case "ls":
        return await lsSub(ctx)
      case "stat":
        return await statSub(ctx)
      case "versions":
        return await versionsSub(ctx)
      case "upload":
        return await uploadSub(ctx)
      case "download":
        return await downloadSub(ctx)
      case "cat":
        return await catSub(ctx)
      case "mv":
        return await mvSub(ctx)
      case "rm":
        return await rmSub(ctx)
      case "restore":
        return await restoreSub(ctx)
      default:
        return await tokenSub(ctx)
    }
  } catch (error) {
    progress.clear()
    const { failure, exitCode } = failureFor(t, error, ctx.conn.mode)
    return emitFailure(out, failure, exitCode)
  } finally {
    progress.clear()
  }
}

// ── Failures ────────────────────────────────────────────────────────────────

function connectionFailure(
  out: OutputSink,
  t: MessageResolver,
  problem: TeamFilesConnectionProblem
): number {
  switch (problem.kind) {
    case "no-server":
    case "no-org":
      return emitFailure(
        out,
        {
          error: t(problem.kind === "no-server" ? "connect.noServer" : "connect.noOrg"),
          cause: "no-host",
          fix: [t("fix.collabEnv"), t("fix.collabConfig")],
        },
        FILES_EXIT.usage
      )
    case "bad-config":
      return emitFailure(
        out,
        {
          error: t("connect.badConfig"),
          details: [problem.detail],
          cause: "invalid-request",
          fix: [t("fix.collabConfig")],
        },
        FILES_EXIT.usage
      )
    case "bad-account":
      return emitFailure(
        out,
        { error: problem.detail, cause: "invalid-request", fix: [t("fix.account")] },
        FILES_EXIT.usage
      )
    case "bad-token":
      return emitFailure(
        out,
        {
          error: t("connect.badToken"),
          details: [problem.detail],
          cause: "auth",
          fix: [t("fix.token")],
        },
        FILES_EXIT.unauthorized
      )
    case "not-signed-in":
      return emitFailure(
        out,
        {
          error: t("connect.notSignedIn", { account: problem.localAccountId }),
          cause: "auth",
          fix: [t("fix.signIn", { account: problem.localAccountId }), t("fix.token")],
        },
        FILES_EXIT.unauthorized
      )
  }
}

/** The failure block and exit code for anything a verb throws. */
export function failureFor(
  t: MessageResolver,
  error: unknown,
  mode: TeamFilesConnection["mode"] = "person"
): { failure: CliFailure; exitCode: number } {
  const block = (
    exitCode: number,
    cause: FailureCause,
    message: string,
    fix: string[] = [],
    extra: Partial<CliFailure> = {}
  ) => ({
    exitCode,
    failure: { error: message, cause, ...(fix.length ? { fix } : {}), ...extra },
  })
  if (error instanceof TeamFilesError) {
    const diagnostics = { status: error.status, reason: error.reason }
    const extra = { diagnostics }
    switch (error.kind) {
      case "unauthorized":
        return block(
          FILES_EXIT.unauthorized,
          "auth",
          t("error.unauthorized", { message: error.message }),
          [mode === "token" ? t("fix.token") : t("fix.signInAgain")],
          extra
        )
      case "forbidden":
        return block(
          FILES_EXIT.forbidden,
          "refused",
          error.reason === "token_scope"
            ? t("error.tokenScope")
            : error.reason === "person_required"
              ? t("error.personRequired")
              : t("error.forbidden", { message: error.message }),
          error.reason === "person_required"
            ? [t("fix.signInPerson")]
            : error.reason === "token_scope"
              ? [t("fix.tokenScope")]
              : [t("fix.role")],
          extra
        )
      case "disabled":
        return block(
          FILES_EXIT.forbidden,
          "refused",
          t("error.disabled"),
          [t("fix.disabled")],
          extra
        )
      case "feature_unavailable":
        return block(
          FILES_EXIT.forbidden,
          "refused",
          t("error.featureUnavailable", { state: error.feature?.state ?? "unknown" }),
          [t("fix.featureUnavailable")],
          extra
        )
      case "quota":
        return block(FILES_EXIT.quota, "refused", t("error.quota"), [t("fix.quota")], extra)
      case "too_large":
        return block(
          FILES_EXIT.quota,
          "refused",
          error.maxBytes !== undefined
            ? t("error.tooLarge", { max: formatBytes(error.maxBytes) })
            : t("error.tooLargeUnknown"),
          [],
          extra
        )
      case "conflict":
        return block(
          FILES_EXIT.conflict,
          "refused",
          conflictMessage(t, error),
          conflictFix(t, error.reason),
          extra
        )
      case "not_found":
        return block(FILES_EXIT.notFound, "refused", t("error.notFound"), [t("fix.ls")], extra)
      case "rate_limited":
        return block(FILES_EXIT.failure, "refused", t("error.rateLimited"), [t("fix.later")], extra)
      case "invalid":
        return block(
          FILES_EXIT.failure,
          "refused",
          t("error.invalid", { message: error.message }),
          [],
          extra
        )
      default:
        return block(
          FILES_EXIT.failure,
          "failed",
          t("error.unavailable", { message: error.message }),
          [t("fix.later")],
          extra
        )
    }
  }
  if (error instanceof FilesUsageError) {
    return block(FILES_EXIT.usage, "invalid-request", error.message, [...error.fix, t("fix.help")])
  }
  if (error instanceof TeamLocationError || error instanceof TeamPathError) {
    return block(FILES_EXIT.usage, "invalid-request", error.message, [t("fix.location")])
  }
  if (error instanceof TeamWorkspaceError) {
    return error.problem === "ambiguous"
      ? block(FILES_EXIT.usage, "invalid-request", error.message, [t("fix.workspaceId")])
      : block(FILES_EXIT.notFound, "refused", error.message, [t("fix.workspaces")])
  }
  if (error instanceof FilesNotFoundError) {
    return block(FILES_EXIT.notFound, "refused", error.message, [t("fix.ls")])
  }
  if (error instanceof LocalFileExistsError) {
    return block(
      FILES_EXIT.conflict,
      "invalid-request",
      error.directory
        ? t("error.localDirectory", { dest: error.dest })
        : t("error.localExists", { dest: error.dest }),
      error.directory ? [] : [t("fix.localForce")]
    )
  }
  if (error instanceof TeamFileIntegrityError) {
    return block(FILES_EXIT.failure, "failed", t("error.integrity"), [t("fix.retry")], {
      details: [error.message],
    })
  }
  if (error instanceof TeamFileSourceChangedError) {
    return block(FILES_EXIT.failure, "failed", t("error.sourceChanged"), [t("fix.retry")])
  }
  return block(FILES_EXIT.failure, "failed", error instanceof Error ? error.message : String(error))
}

function conflictMessage(t: MessageResolver, error: TeamFilesError): string {
  const current = error.current
  switch (error.reason) {
    case "version_mismatch":
    case "revision_mismatch":
      return t("conflict.changed", {
        path: current?.path ?? "",
        version: current?.currentVersion.id ?? "?",
      })
    case "exists":
    case "path_occupied":
      return t("conflict.exists", { path: current?.path ?? "" })
    case "missing":
      return t("conflict.missing")
    case "folder_clash":
      return t("conflict.folderClash")
    case "into_itself":
      return t("conflict.intoItself")
    case "pinned":
      return t("conflict.pinned")
    default:
      return t("conflict.other", { message: error.message })
  }
}

function conflictFix(t: MessageResolver, reason?: string): string[] {
  switch (reason) {
    case "version_mismatch":
    case "revision_mismatch":
    case "exists":
    case "missing":
      return [t("fix.conflictRerun"), t("fix.conflictForce")]
    case "path_occupied":
      return [t("fix.conflictOtherPath")]
    default:
      return []
  }
}

// ── Shared helpers ──────────────────────────────────────────────────────────

interface Progress {
  update(label: string, done: number, total: number): void
  clear(): void
}

function progressReporter(
  enabled: boolean,
  write: (text: string) => void,
  now: () => number
): Progress {
  let lastAt = 0
  let drawn = false
  return {
    update(label, done, total) {
      if (!enabled) return
      const at = now()
      if (done < total && drawn && at - lastAt < 100) return
      lastAt = at
      drawn = true
      const percent = total > 0 ? Math.floor((done / total) * 100) : 100
      write(`\r\x1b[2K${label} ${percent}% (${formatBytes(done)} / ${formatBytes(total)})`)
    },
    clear() {
      if (!drawn) return
      write("\r\x1b[2K")
      drawn = false
    },
  }
}

function location(ctx: Ctx, raw: string | undefined, usage: string): TeamLocation {
  if (!raw) throw new FilesUsageError(usage)
  if (!isTeamLocation(raw))
    throw new FilesUsageError(ctx.t("usage.notLocation", { value: raw }), [usage])
  return parseTeamLocation(raw)
}

async function workspaceOf(ctx: Ctx, loc: TeamLocation): Promise<TeamWorkspaceCandidate> {
  return resolveTeamWorkspace(loc.workspace, await ctx.conn.workspaces())
}

function where(ws: TeamWorkspaceCandidate, teamPath: string): string {
  return formatTeamLocation(ws.name, teamPath)
}

function when(ms: number | null | undefined): string {
  if (!ms) return "-"
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")}Z`
}

/** The entry at a file path, or a not-found failure naming it. */
async function fileAt(
  ctx: Ctx,
  ws: TeamWorkspaceCandidate,
  loc: TeamLocation
): Promise<TeamFileEntry> {
  if (!loc.path || loc.folder) {
    throw new FilesUsageError(ctx.t("usage.needsFile", { location: where(ws, loc.path) }))
  }
  const entry = await ctx.conn.client.lookup(ws.id, loc.path)
  if (!entry)
    throw new FilesNotFoundError(ctx.t("notFound.file", { location: where(ws, loc.path) }))
  return entry
}

async function versionOf(
  ctx: Ctx,
  ws: TeamWorkspaceCandidate,
  entry: TeamFileEntry,
  versionId: string | undefined
): Promise<TeamFileVersion> {
  if (!versionId) return entry.currentVersion
  const version = (await ctx.conn.client.versions(ws.id, entry.id)).find((v) => v.id === versionId)
  if (!version) {
    throw new FilesNotFoundError(
      ctx.t("notFound.version", { version: versionId, location: where(ws, entry.path) })
    )
  }
  return version
}

function itemError(t: MessageResolver, error: unknown, mode: TeamFilesConnection["mode"]) {
  const { failure, exitCode } = failureFor(t, error, mode)
  return {
    message: failure.error,
    exitCode,
    ...(error instanceof TeamFilesError
      ? { kind: error.kind, ...(error.reason ? { reason: error.reason } : {}) }
      : {}),
  }
}

// ── ls ──────────────────────────────────────────────────────────────────────

async function lsSub(ctx: Ctx): Promise<number> {
  const { t, out, conn } = ctx
  const raw = ctx.args.positionals[0]
  if (!raw) {
    const workspaces = await conn.workspaces()
    const token = conn.mode === "token" ? await conn.tokenSelf() : undefined
    if (ctx.json) {
      out.json({
        workspaces,
        ...(token ? { token: token.token, effectiveScope: token.effectiveScope } : {}),
      })
      return FILES_EXIT.ok
    }
    if (workspaces.length === 0) {
      out.write(`${t("ls.noWorkspaces")}\n`)
      return FILES_EXIT.ok
    }
    for (const workspace of workspaces) out.write(`team:${workspace.name}  (${workspace.id})\n`)
    if (token) {
      out.write(
        `${t("ls.tokenLine", {
          name: token.token.name,
          scope: scopeLabel(t, token.effectiveScope),
          expires: when(token.token.expiresAt),
        })}\n`
      )
    }
    return FILES_EXIT.ok
  }

  const loc = location(ctx, raw, t("usage.ls"))
  const ws = await workspaceOf(ctx, loc)
  const viewFlag = stringFlag(ctx.args, "view")
  if (viewFlag !== undefined && !VIEWS.includes(viewFlag as TeamFileView)) {
    throw new FilesUsageError(t("usage.view", { value: viewFlag }))
  }
  const view = viewFlag as TeamFileView | undefined
  const recursive = boolFlag(ctx.args, "recursive")
  if (loc.path && !loc.folder) {
    const entry = await conn.client.lookup(ws.id, loc.path)
    if (entry) {
      const item: TeamFileListItem = { kind: "file", ...entry }
      if (ctx.json) out.json({ workspace: ws, prefix: loc.path, items: [item] })
      else out.write(listRow(item, entry.name))
      return FILES_EXIT.ok
    }
  }
  const items: TeamFileListItem[] = []
  for await (const item of conn.client.listAll(ws.id, {
    ...(loc.path ? { prefix: loc.path } : {}),
    recursive,
    ...(view ? { view } : {}),
  })) {
    items.push(item)
  }
  if (items.length === 0 && !(await teamFolderExists(conn.client, ws.id, loc.path))) {
    throw new FilesNotFoundError(t("notFound.folder", { location: where(ws, loc.path) }))
  }
  if (ctx.json) {
    out.json({ workspace: ws, prefix: loc.path, items })
    return FILES_EXIT.ok
  }
  if (items.length === 0) {
    out.write(`${t("ls.empty", { location: where(ws, loc.path) })}\n`)
    return FILES_EXIT.ok
  }
  const depth = loc.path ? loc.path.split("/").length : 0
  for (const item of items) {
    const shown = recursive ? item.path.split("/").slice(depth).join("/") : item.name
    out.write(listRow(item, shown))
  }
  return FILES_EXIT.ok
}

function listRow(item: TeamFileListItem, shown: string): string {
  if (item.kind === "folder") return `${"".padStart(9)}  ${"".padEnd(17)}  ${shown}/\n`
  return `${formatBytes(item.currentVersion.byteLength).padStart(9)}  ${when(item.updatedAt).padEnd(17)}  ${shown}\n`
}

// ── stat / versions ─────────────────────────────────────────────────────────

async function statSub(ctx: Ctx): Promise<number> {
  const { t, out } = ctx
  const loc = location(ctx, ctx.args.positionals[0], t("usage.stat"))
  const ws = await workspaceOf(ctx, loc)
  if (!loc.path) throw new FilesUsageError(t("usage.stat"))
  const entry = loc.folder ? null : await ctx.conn.client.lookup(ws.id, loc.path)
  if (!entry) {
    if (await teamFolderExists(ctx.conn.client, ws.id, loc.path)) {
      if (ctx.json) out.json({ workspace: ws, kind: "folder", path: loc.path })
      else out.write(`${where(ws, loc.path)}/\n  ${t("stat.folder")}\n`)
      return FILES_EXIT.ok
    }
    throw new FilesNotFoundError(t("notFound.file", { location: where(ws, loc.path) }))
  }
  if (ctx.json) {
    out.json({ workspace: ws, kind: "file", ...entry })
    return FILES_EXIT.ok
  }
  const v = entry.currentVersion
  out.write(
    [
      where(ws, entry.path),
      `  ${t("stat.entry")}: ${entry.id} (${t("stat.revision", { revision: entry.revision })})`,
      `  ${t("stat.size")}: ${formatBytes(v.byteLength)} (${t("stat.bytes", { bytes: v.byteLength })})`,
      `  ${t("stat.type")}: ${v.mediaType}`,
      `  sha256: ${v.sha256}`,
      `  ${t("stat.version")}: ${v.id}`,
      `  ${t("stat.uploaded")}: ${when(v.createdAt)} (${methodLabel(t, v.uploadMethod)})`,
      `  ${t("stat.created")}: ${when(entry.createdAt)}`,
    ].join("\n") + "\n"
  )
  return FILES_EXIT.ok
}

function methodLabel(t: MessageResolver, method: TeamFileVersion["uploadMethod"]): string {
  return t(`method.${method}`)
}

async function versionsSub(ctx: Ctx): Promise<number> {
  const { t, out } = ctx
  const loc = location(ctx, ctx.args.positionals[0], t("usage.versions"))
  const ws = await workspaceOf(ctx, loc)
  const entry = await fileAt(ctx, ws, loc)
  const versions = await ctx.conn.client.versions(ws.id, entry.id)
  if (ctx.json) {
    out.json({ workspace: ws, entry, versions })
    return FILES_EXIT.ok
  }
  out.write(`${where(ws, entry.path)}\n`)
  for (const version of versions) {
    const pins = version.pins.length
      ? `  ${t("versions.pinned", { count: version.pins.length })}`
      : ""
    out.write(
      `${version.current ? "*" : " "} ${version.id}  ${formatBytes(version.byteLength).padStart(9)}  ` +
        `${when(version.createdAt)}  ${methodLabel(t, version.uploadMethod).padEnd(6)}  ` +
        `${version.sha256.slice(0, 12)}${pins}\n`
    )
  }
  return FILES_EXIT.ok
}

// ── upload ──────────────────────────────────────────────────────────────────

async function uploadSub(ctx: Ctx): Promise<number> {
  const { t, out, args } = ctx
  const positionals = args.positionals
  if (positionals.length < 2) throw new FilesUsageError(t("usage.upload"))
  const destRaw = positionals[positionals.length - 1]
  const loc = location(ctx, destRaw, t("usage.upload"))
  const force = boolFlag(args, "force")
  const ifAbsent = boolFlag(args, "if-absent")
  if (force && ifAbsent) throw new FilesUsageError(t("usage.forceOrIfAbsent"))
  const mode: UploadMode = force ? "force" : ifAbsent ? "if-absent" : "default"
  const sources: UploadSource[] = []
  for (const raw of positionals.slice(0, -1)) {
    if (isTeamLocation(raw)) throw new FilesUsageError(t("usage.uploadFromTeam", { value: raw }))
    const absolute = path.resolve(ctx.cwd, raw)
    let stat: Awaited<ReturnType<typeof fs.stat>>
    try {
      stat = await fs.stat(absolute)
    } catch {
      throw new FilesUsageError(t("usage.noLocal", { path: raw }))
    }
    if (!stat.isFile() && !stat.isDirectory()) {
      throw new FilesUsageError(t("usage.notRegular", { path: raw }))
    }
    sources.push({ absolute, isDirectory: stat.isDirectory() })
  }
  const mediaType = stringFlag(args, "type")
  if (mediaType !== undefined && (sources.length > 1 || sources[0].isDirectory)) {
    throw new FilesUsageError(t("usage.typeOneFile"))
  }

  const ws = await workspaceOf(ctx, loc)
  const plan = await planUpload({
    client: ctx.conn.client,
    workspaceId: ws.id,
    sources,
    dest: { path: loc.path, folder: loc.folder },
  })
  const store = new UploadResumeStore(uploadResumeDir(ctx.home), ctx.deps.resumeFs)
  store.prune(ctx.now())

  const outcomes: UploadOutcome[] = []
  for (const item of plan.items) {
    const outcome = await uploadOne(item, {
      connection: ctx.conn,
      workspaceId: ws.id,
      store,
      mode,
      ...(mediaType ? { mediaType } : {}),
      now: ctx.now,
      ...(ctx.deps.retryDelayMs !== undefined ? { retryDelayMs: ctx.deps.retryDelayMs } : {}),
      onProgress: (planned, progress: TeamFileUploadProgress) =>
        ctx.progress.update(
          t(progress.phase === "hashing" ? "progress.hashing" : "progress.sending", {
            name: teamPathName(planned.target),
          }),
          progress.done,
          progress.total
        ),
    })
    ctx.progress.clear()
    outcomes.push(outcome)
    if (!ctx.json) out.write(`${uploadLine(ctx, ws, outcome)}\n`)
    if (outcome.status === "failed" && stopsTheBatch(outcome.error)) break
  }

  if (!ctx.json) {
    for (const skip of plan.skipped) {
      out.error(
        t(skip.reason === "symlink" ? "upload.skippedLink" : "upload.skippedSpecial", {
          path: skip.absolute,
        })
      )
    }
    for (const bad of plan.invalid) {
      out.error(t("upload.invalidName", { path: bad.localPath, message: bad.error.message }))
    }
    if (plan.items.length === 0 && plan.invalid.length === 0) out.write(`${t("upload.nothing")}\n`)
  }
  const failed = outcomes.find((outcome) => outcome.status === "failed")
  const summary = {
    uploaded: outcomes.filter((o) => o.status === "uploaded").length,
    unchanged: outcomes.filter((o) => o.status === "unchanged").length,
    skipped: outcomes.filter((o) => o.status === "skipped").length,
    failed: outcomes.filter((o) => o.status === "failed").length + plan.invalid.length,
    notAttempted: plan.items.length - outcomes.length,
  }
  if (ctx.json) {
    out.json({
      ok: summary.failed === 0 && summary.notAttempted === 0,
      workspace: ws,
      results: outcomes.map((outcome) => ({
        status: outcome.status,
        localPath: outcome.localPath,
        path: outcome.path,
        location: where(ws, outcome.path),
        ...(outcome.versionId ? { versionId: outcome.versionId } : {}),
        ...(outcome.byteLength !== undefined ? { byteLength: outcome.byteLength } : {}),
        ...(outcome.sha256 ? { sha256: outcome.sha256 } : {}),
        ...(outcome.resumedBytes ? { resumedBytes: outcome.resumedBytes } : {}),
        ...(outcome.status === "failed"
          ? { error: itemError(t, outcome.error, ctx.conn.mode) }
          : {}),
      })),
      skipped: plan.skipped,
      invalid: plan.invalid.map((bad) => ({
        localPath: bad.localPath,
        message: bad.error.message,
      })),
      summary,
    })
  } else if (plan.items.length + plan.invalid.length > 1) {
    out.write(`${t("upload.summary", summary)}\n`)
  }
  if (failed) {
    const { failure, exitCode } = failureFor(t, failed.error, ctx.conn.mode)
    if (!ctx.json && failure.fix?.length)
      out.error(failure.fix.map((fix) => `Fix: ${fix}`).join("\n"))
    return exitCode
  }
  return plan.invalid.length > 0 ? FILES_EXIT.failure : FILES_EXIT.ok
}

function uploadLine(ctx: Ctx, ws: TeamWorkspaceCandidate, outcome: UploadOutcome): string {
  const { t } = ctx
  const at = where(ws, outcome.path)
  switch (outcome.status) {
    case "uploaded":
      return outcome.resumedBytes
        ? t("upload.resumed", {
            location: at,
            size: formatBytes(outcome.byteLength),
            resumed: formatBytes(outcome.resumedBytes),
          })
        : t("upload.uploaded", { location: at, size: formatBytes(outcome.byteLength) })
    case "unchanged":
      return t("upload.unchanged", { location: at })
    case "skipped":
      return t("upload.skippedExists", { location: at })
    default:
      return t("upload.failed", {
        location: at,
        message: failureFor(t, outcome.error, ctx.conn.mode).failure.error,
      })
  }
}

// ── download / cat ──────────────────────────────────────────────────────────

async function downloadSub(ctx: Ctx): Promise<number> {
  const { t, out, args } = ctx
  if (args.positionals.length !== 1) throw new FilesUsageError(t("usage.download"))
  const loc = location(ctx, args.positionals[0], t("usage.download"))
  const ws = await workspaceOf(ctx, loc)
  const output = stringFlag(args, "output")
  const versionId = stringFlag(args, "version-id")
  const force = boolFlag(args, "force")
  const transfer = {
    connection: ctx.conn,
    workspaceId: ws.id,
    force,
    ...(ctx.deps.retryDelayMs !== undefined ? { retryDelayMs: ctx.deps.retryDelayMs } : {}),
    onProgress: (teamPath: string, done: number, total: number) =>
      ctx.progress.update(t("progress.receiving", { name: teamPathName(teamPath) }), done, total),
  }

  const entry = loc.path && !loc.folder ? await ctx.conn.client.lookup(ws.id, loc.path) : null
  if (entry) {
    const version = await versionOf(ctx, ws, entry, versionId)
    const dest = await fileDestination(ctx.cwd, output, entry.name)
    const outcome = await downloadOne({ entry, version, dest }, transfer)
    ctx.progress.clear()
    return finishDownloads(ctx, ws, [outcome], [])
  }
  if (versionId !== undefined) {
    throw new FilesNotFoundError(t("notFound.file", { location: where(ws, loc.path) }))
  }
  if (loc.path && !(await teamFolderExists(ctx.conn.client, ws.id, loc.path))) {
    throw new FilesNotFoundError(t("notFound.any", { location: where(ws, loc.path) }))
  }
  const outDir = path.resolve(ctx.cwd, output ?? (teamPathName(loc.path) || ws.name))
  const plan = await planDownloadTree({
    client: ctx.conn.client,
    workspaceId: ws.id,
    prefix: loc.path,
    outDir,
  })
  const outcomes: DownloadOutcome[] = []
  for (const item of plan.items) {
    const outcome = await downloadOne(
      { entry: item.entry, version: item.entry.currentVersion, dest: item.dest },
      transfer
    )
    ctx.progress.clear()
    outcomes.push(outcome)
    if (!ctx.json) out.write(`${downloadLine(ctx, ws, outcome)}\n`)
    if (outcome.status === "failed" && stopsTheBatch(outcome.error)) break
  }
  if (!ctx.json && plan.items.length === 0) out.write(`${t("download.nothing")}\n`)
  return finishDownloads(ctx, ws, outcomes, plan.unsafe, plan.items.length, !ctx.json)
}

/** `-o` as given: an existing directory (or one written with a trailing slash) receives the file. */
async function fileDestination(
  cwd: string,
  output: string | undefined,
  name: string
): Promise<string> {
  if (!output) return path.resolve(cwd, name)
  const resolved = path.resolve(cwd, output)
  if (/[\\/]$/.test(output)) return path.join(resolved, name)
  try {
    if ((await fs.stat(resolved)).isDirectory()) return path.join(resolved, name)
  } catch {
    // Not there yet: it is the file's own name.
  }
  return resolved
}

function finishDownloads(
  ctx: Ctx,
  ws: TeamWorkspaceCandidate,
  outcomes: DownloadOutcome[],
  unsafe: string[],
  planned = outcomes.length,
  linesWritten = false
): number {
  const { t, out } = ctx
  for (const refused of unsafe) out.error(t("download.unsafe", { path: refused }))
  const summary = {
    downloaded: outcomes.filter((o) => o.status === "downloaded").length,
    unchanged: outcomes.filter((o) => o.status === "unchanged").length,
    failed: outcomes.filter((o) => o.status === "failed").length + unsafe.length,
    notAttempted: planned - outcomes.length,
  }
  if (ctx.json) {
    out.json({
      ok: summary.failed === 0 && summary.notAttempted === 0,
      workspace: ws,
      results: outcomes.map((outcome) => ({
        status: outcome.status,
        path: outcome.path,
        location: where(ws, outcome.path),
        dest: outcome.dest,
        ...(outcome.versionId ? { versionId: outcome.versionId } : {}),
        ...(outcome.byteLength !== undefined ? { byteLength: outcome.byteLength } : {}),
        ...(outcome.sha256 ? { sha256: outcome.sha256 } : {}),
        ...(outcome.resumedBytes ? { resumedBytes: outcome.resumedBytes } : {}),
        ...(outcome.status === "failed"
          ? { error: itemError(t, outcome.error, ctx.conn.mode) }
          : {}),
      })),
      unsafe,
      summary,
    })
  } else {
    if (!linesWritten)
      for (const outcome of outcomes) out.write(`${downloadLine(ctx, ws, outcome)}\n`)
    if (planned > 1) out.write(`${t("download.summary", summary)}\n`)
  }
  const failed = outcomes.find((outcome) => outcome.status === "failed")
  if (failed) {
    const { failure, exitCode } = failureFor(t, failed.error, ctx.conn.mode)
    if (!ctx.json && failure.fix?.length)
      out.error(failure.fix.map((fix) => `Fix: ${fix}`).join("\n"))
    return exitCode
  }
  return unsafe.length > 0 ? FILES_EXIT.failure : FILES_EXIT.ok
}

function downloadLine(ctx: Ctx, ws: TeamWorkspaceCandidate, outcome: DownloadOutcome): string {
  const { t } = ctx
  const at = where(ws, outcome.path)
  switch (outcome.status) {
    case "downloaded":
      return outcome.resumedBytes
        ? t("download.resumed", {
            location: at,
            dest: outcome.dest,
            size: formatBytes(outcome.byteLength),
            resumed: formatBytes(outcome.resumedBytes),
          })
        : t("download.downloaded", {
            location: at,
            dest: outcome.dest,
            size: formatBytes(outcome.byteLength),
          })
    case "unchanged":
      return t("download.unchanged", { location: at, dest: outcome.dest })
    default:
      return t("download.failed", {
        location: at,
        message: failureFor(t, outcome.error, ctx.conn.mode).failure.error,
      })
  }
}

async function catSub(ctx: Ctx): Promise<number> {
  const { t, args } = ctx
  const loc = location(ctx, args.positionals[0], t("usage.cat"))
  const ws = await workspaceOf(ctx, loc)
  const entry = await fileAt(ctx, ws, loc)
  const version = await versionOf(ctx, ws, entry, stringFlag(args, "version-id"))
  const write =
    ctx.deps.writeStdout ??
    ((bytes: Uint8Array) =>
      new Promise<void>((resolve, reject) =>
        process.stdout.write(bytes, (error) => (error ? reject(error) : resolve()))
      ))
  await downloadTeamFile({
    client: ctx.conn.transfers,
    workspaceId: ws.id,
    entryId: entry.id,
    version: { id: version.id, byteLength: version.byteLength, sha256: version.sha256 },
    sink: streamByteSink(write),
    ...(ctx.deps.retryDelayMs !== undefined ? { retryDelayMs: ctx.deps.retryDelayMs } : {}),
  })
  return FILES_EXIT.ok
}

// ── mv / rm / restore ───────────────────────────────────────────────────────

async function mvSub(ctx: Ctx): Promise<number> {
  const { t, out, args } = ctx
  if (args.positionals.length !== 2) throw new FilesUsageError(t("usage.mv"))
  const from = location(ctx, args.positionals[0], t("usage.mv"))
  const to = location(ctx, args.positionals[1], t("usage.mv"))
  const ws = await workspaceOf(ctx, from)
  const target = await workspaceOf(ctx, to)
  if (target.id !== ws.id) throw new FilesUsageError(t("usage.mvWorkspaces"))
  if (!from.path) throw new FilesUsageError(t("usage.mvRoot"))
  const client = ctx.conn.client
  // As `mv`: into a destination written as a folder or that is one, else to it.
  const into = async () => to.folder || (await teamFolderExists(client, ws.id, to.path))
  const entry = from.folder ? null : await client.lookup(ws.id, from.path)
  if (entry) {
    const destination = (await into())
      ? normalizeTeamPath(joinTeamPath(to.path, entry.name))
      : to.path
    const moved = await client.move(ws.id, entry.id, destination, { baseRevision: entry.revision })
    if (ctx.json) out.json({ workspace: ws, kind: "file", from: entry.path, entry: moved })
    else out.write(`${t("mv.file", { from: where(ws, entry.path), to: where(ws, moved.path) })}\n`)
    return FILES_EXIT.ok
  }
  if (!(await teamFolderExists(client, ws.id, from.path))) {
    throw new FilesNotFoundError(t("notFound.any", { location: where(ws, from.path) }))
  }
  const destination = (await into())
    ? normalizeTeamPath(joinTeamPath(to.path, teamPathName(from.path)))
    : to.path
  const moved = await client.moveFolder(ws.id, from.path, destination)
  if (ctx.json) out.json({ workspace: ws, kind: "folder", from: from.path, ...moved })
  else {
    out.write(
      `${t("mv.folder", { from: where(ws, from.path), to: where(ws, moved.path), count: moved.moved })}\n`
    )
  }
  return FILES_EXIT.ok
}

async function rmSub(ctx: Ctx): Promise<number> {
  const { t, out, args } = ctx
  const loc = location(ctx, args.positionals[0], t("usage.rm"))
  const ws = await workspaceOf(ctx, loc)
  if (!loc.path) throw new FilesUsageError(t("usage.rmRoot"))
  const client = ctx.conn.client
  const entry = loc.folder ? null : await client.lookup(ws.id, loc.path)
  if (entry) {
    const trashed = await client.trash(ws.id, entry.id, { baseRevision: entry.revision })
    if (ctx.json) out.json({ workspace: ws, kind: "file", entry: trashed })
    else {
      out.write(
        `${t("rm.file", {
          location: where(ws, trashed.path),
          restore: `cognia-agent files restore ${where(ws, trashed.path)}`,
        })}\n`
      )
    }
    return FILES_EXIT.ok
  }
  if (!(await teamFolderExists(client, ws.id, loc.path))) {
    throw new FilesNotFoundError(t("notFound.any", { location: where(ws, loc.path) }))
  }
  if (!boolFlag(args, "recursive")) {
    throw new FilesUsageError(t("usage.rmFolder", { location: where(ws, loc.path) }))
  }
  const { trashed } = await client.trashFolder(ws.id, loc.path)
  if (ctx.json) out.json({ workspace: ws, kind: "folder", path: loc.path, trashed })
  else out.write(`${t("rm.folder", { location: where(ws, loc.path), count: trashed })}\n`)
  return FILES_EXIT.ok
}

async function restoreSub(ctx: Ctx): Promise<number> {
  const { t, out, args } = ctx
  const loc = location(ctx, args.positionals[0], t("usage.restore"))
  const ws = await workspaceOf(ctx, loc)
  const client = ctx.conn.client
  const id = stringFlag(args, "id")
  const toRaw = stringFlag(args, "to")
  let to: string | undefined
  if (toRaw !== undefined) {
    if (isTeamLocation(toRaw)) {
      const parsed = parseTeamLocation(toRaw)
      if ((await workspaceOf(ctx, parsed)).id !== ws.id) {
        throw new FilesUsageError(t("usage.restoreWorkspaces"))
      }
      to = parsed.path
    } else {
      to = normalizeTeamPath(toRaw)
    }
    if (!to) throw new FilesUsageError(t("usage.restore"))
  }

  let chosen: TeamFileEntry
  let others: TeamFileEntry[] = []
  if (id) {
    chosen = await client.entry(ws.id, id)
  } else {
    if (!loc.path || loc.folder) throw new FilesUsageError(t("usage.restore"))
    const wanted = teamPathKey(loc.path)
    const matches: TeamFileEntry[] = []
    let cursor: string | undefined
    do {
      const page = await client.trashList(ws.id, cursor ? { cursor } : {})
      matches.push(...page.items.filter((item) => teamPathKey(item.path) === wanted))
      cursor = page.nextCursor
    } while (cursor)
    if (matches.length === 0) {
      throw new FilesNotFoundError(t("notFound.trashed", { location: where(ws, loc.path) }))
    }
    matches.sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0))
    chosen = matches[0]
    others = matches.slice(1)
  }
  const restored = await client.restore(ws.id, chosen.id, {
    ...(to ? { path: to } : {}),
    baseRevision: chosen.revision,
  })
  if (ctx.json) {
    out.json({ workspace: ws, entry: restored, otherTrashed: others.map((other) => other.id) })
    return FILES_EXIT.ok
  }
  out.write(
    `${t("restore.done", { location: where(ws, restored.path), version: restored.currentVersion.id })}\n`
  )
  if (others.length > 0) {
    out.write(
      `${t("restore.others", {
        count: others.length,
        ids: others.map((other) => `${other.id} (${when(other.trashedAt)})`).join(", "),
      })}\n`
    )
  }
  return FILES_EXIT.ok
}

// ── token ───────────────────────────────────────────────────────────────────

function scopeLabel(t: MessageResolver, scope: TeamFileTokenScope): string {
  return t(scope === "read" ? "token.scopeRead" : "token.scopeReadWrite")
}

/** `30d`, `12h`, `2w`, `1y`, or a date. */
export function parseTokenExpiry(raw: string, now: number): number | null {
  const relative = /^(\d+)\s*([hdwy])$/i.exec(raw.trim())
  if (relative) {
    const amount = Number(relative[1])
    const unit = { h: 3_600_000, d: 86_400_000, w: 604_800_000, y: 31_536_000_000 }[
      relative[2].toLowerCase() as "h" | "d" | "w" | "y"
    ]
    return amount > 0 ? now + amount * unit : null
  }
  const absolute = Date.parse(raw)
  return Number.isNaN(absolute) ? null : absolute
}

async function tokenSub(ctx: Ctx): Promise<number> {
  const { t, out, args, conn } = ctx
  const action = args.positionals[0]
  if (conn.mode === "token") {
    return emitFailure(
      out,
      { error: t("error.personRequired"), cause: "auth", fix: [t("fix.signInPerson")] },
      FILES_EXIT.forbidden
    )
  }
  const loc = location(ctx, args.positionals[1], t("usage.token"))
  const ws = await workspaceOf(ctx, loc)

  if (action === "list") {
    const tokens = await conn.client.tokens(ws.id)
    if (ctx.json) {
      out.json({ workspace: ws, tokens })
      return FILES_EXIT.ok
    }
    if (tokens.length === 0) out.write(`${t("token.none", { workspace: ws.name })}\n`)
    for (const token of tokens) out.write(`${tokenRow(t, token, ctx.now())}\n`)
    return FILES_EXIT.ok
  }

  if (action === "revoke") {
    const tokenId = args.positionals[2]
    if (!tokenId) throw new FilesUsageError(t("usage.token"))
    const revoked = await conn.client.revokeToken(ws.id, tokenId)
    if (ctx.json) out.json({ workspace: ws, token: revoked })
    else out.write(`${t("token.revoked", { name: revoked.name, id: revoked.id })}\n`)
    return FILES_EXIT.ok
  }

  const name = stringFlag(args, "name")?.trim()
  if (!name) throw new FilesUsageError(t("usage.tokenName"))
  const scopeRaw = stringFlag(args, "scope") ?? "read"
  const scope: TeamFileTokenScope | null =
    scopeRaw === "read"
      ? "read"
      : ["read-write", "read_write"].includes(scopeRaw)
        ? "read_write"
        : null
  if (!scope) throw new FilesUsageError(t("usage.tokenScope", { value: scopeRaw }))
  const expiresRaw = stringFlag(args, "expires")
  let expiresAt: number | undefined
  if (expiresRaw !== undefined) {
    const parsed = parseTokenExpiry(expiresRaw, ctx.now())
    if (parsed === null || parsed <= ctx.now() || parsed - ctx.now() > MAX_TOKEN_LIFETIME_MS) {
      throw new FilesUsageError(t("usage.tokenExpires", { value: expiresRaw }))
    }
    expiresAt = parsed
  }
  const outputFile = stringFlag(args, "output")
  const outputPath = outputFile ? path.resolve(ctx.cwd, outputFile) : undefined
  if (outputPath && !boolFlag(args, "force")) {
    const exists = await fs.stat(outputPath).then(
      () => true,
      () => false
    )
    if (exists) throw new LocalFileExistsError(outputPath, false)
  }
  const issued = await conn.client.issueToken(ws.id, {
    name,
    scope,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    // Stable per CLI invocation so network retries never mint a second token.
    idempotencyKey: globalThis.crypto.randomUUID(),
  })
  if (outputPath) {
    await fs.mkdir(path.dirname(outputPath), { recursive: true })
    await fs.writeFile(outputPath, `${issued.secret}\n`, { mode: 0o600 })
    await fs.chmod(outputPath, 0o600)
  }
  if (ctx.json) {
    out.json({
      workspace: ws,
      token: issued.token,
      ...(outputPath ? { savedTo: outputPath } : { secret: issued.secret }),
    })
    return FILES_EXIT.ok
  }
  out.write(
    `${t("token.issued", {
      name: issued.token.name,
      scope: scopeLabel(t, issued.token.scope),
      workspace: ws.name,
      expires: when(issued.token.expiresAt),
      id: issued.token.id,
    })}\n` +
      (outputPath
        ? `${t("token.savedTo", { path: outputPath })}\n`
        : `${t("token.secret", { secret: issued.secret })}\n`) +
      `${t("token.usage", { org: conn.orgId, server: conn.serverUrl })}\n`
  )
  return FILES_EXIT.ok
}

function tokenRow(t: MessageResolver, token: TeamFileToken, now: number): string {
  const state =
    token.revokedAt !== null
      ? t("token.stateRevoked", { at: when(token.revokedAt) })
      : token.expiresAt <= now
        ? t("token.stateExpired", { at: when(token.expiresAt) })
        : t("token.stateActive", { at: when(token.expiresAt) })
  return (
    `${token.id}  ${token.name}  ${scopeLabel(t, token.scope)}  ${state}  ` +
    t("token.lastUsed", { at: when(token.lastUsedAt) })
  )
}

// ── host ────────────────────────────────────────────────────────────────────

async function hostSub(
  args: ParsedArgs,
  out: OutputSink,
  t: MessageResolver,
  deps: FilesCommandDeps
): Promise<number> {
  const action = args.positionals[0]
  const entry = action ? findByGroupAction("files", action) : undefined
  if (!entry) {
    const actions = listCommands({ group: "files" }).map((command) => command.action)
    const text = t("host.help", { actions: actions.join("\n  ") })
    if (action) {
      return emitFailure(
        out,
        { error: t("host.unknown", { action }), cause: "invalid-request", fix: [t("host.fix")] },
        FILES_EXIT.usage
      )
    }
    if (args.help) {
      out.write(text)
      return FILES_EXIT.ok
    }
    out.error(text)
    return FILES_EXIT.usage
  }
  const rewritten: ParsedArgs = {
    ...args,
    command: "files",
    subcommand: action,
    positionals: args.positionals.slice(1),
  }
  return (deps.dispatchHost ?? dispatchDerived)(
    rewritten,
    { command: entry.name },
    { out, argv: deps.argv, commandWords: 3 }
  )
}
