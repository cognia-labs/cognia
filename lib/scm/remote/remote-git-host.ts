/**
 * The changeset pipeline and integration queue (ADR-0227) for a repository on
 * the SSH host of a lightweight SSH workspace (ADR-0082 D1.2, 2026-12-15
 * amendment).
 *
 * The local `ScmHost` is a door to the Host's task-workspace crate, which
 * keeps its records in SQLite and runs Git on this machine. A folder on an SSH
 * host has neither, so this `ScmHost` runs the same procedures over a remote
 * Git channel and keeps its records inside the remote repository itself:
 *
 * - `refs/cognia/records/changeset/<id>` and
 *   `refs/cognia/records/integration/<id>` each point at a blob holding the
 *   record's JSON. Every write is one `git update-ref --stdin` transaction
 *   whose old values are the blobs it read, so two writers can never both
 *   win: the loser gets `conflict`.
 * - `refs/cognia/changesets/<id>` pins a changeset's head, as on the Host.
 *
 * Every rule (transitions, recapture, review states, eligibility, check gaps,
 * operation guards, attempts, dependency order, credential paths) comes from
 * `protocol/scm-changeset-lifecycle.json` through `./lifecycle`, which the
 * crate's own tests are pinned to. The Git procedures follow `changeset.rs`
 * and `integration.rs` step for step; where this host differs it says so:
 *
 * - Prediction is `overlapOnly` (no `merge-tree`), so no Git newer than 2.17
 *   is needed.
 * - Each integration composes in its own worktree,
 *   `<git-dir>/cognia-worktrees/integration/<id>`, removed once the run
 *   publishes, fails or is aborted. Paths are named as Git reports them (the
 *   root as the machine resolves it, so a root reached through a symlink
 *   still finds its worktrees); the channel spells a working directory under
 *   the bound root before the facade confines it.
 * - A preparing or publishing integration is held: its holder
 *   (`refs/cognia/holders/integration/<id>`) names the desktop that owns it
 *   and a heartbeat. `recoverIntegrations` releases only an integration that
 *   is provably dead: held by this desktop, by no operation still live in
 *   this process, and silent for longer than {@link INTEGRATION_HOLDER_STALE_MS}.
 *   Another desktop's integration, or one whose holder is unknown, is never
 *   touched (the Host recovers only at its own startup, as the one owner).
 * - The target branch is moved in its checkout only when that checkout is
 *   inside the folder; one elsewhere on the host is refused
 *   (`target_outside_workspace`).
 * - Operations that need an acceptance port on this desktop, a pull request,
 *   or a rollback refuse with `unsupported_on_remote` ({@link REMOTE_UNSUPPORTED_OPERATIONS}).
 */

import type { ChangesetEligibility, ScmHost, ScmHostErrorCode } from "../host"
import type {
  AgentChangeset,
  CaptureChangeset,
  ChangesetCheck,
  ChangesetFile,
  ChangesetFileStatus,
  ChangesetFilter,
  ChangesetReview,
  ChangesetState,
  EligibilityGap,
  IntegrationAnalysis,
  IntegrationItem,
  IntegrationItemOutcome,
  IntegrationOverlap,
  IntegrationRun,
  IntegrationRunFilter,
  IntegrationStrategy,
  PrepareIntegration,
} from "../types"
import {
  MAX_INTEGRATION_ATTEMPTS,
  capCheckLog,
  changesetEligibilityGaps,
  changesetTransitionAllowed,
  checkGaps,
  dependencyOrder,
  integrationOperationAllowed,
  preparableChangesetState,
  recaptureAllowed,
  reviewRecordable,
  stateAfterReview,
} from "./lifecycle"

// ---------------------------------------------------------------------------
// The channel and the workspace it captures from
// ---------------------------------------------------------------------------

export interface RemoteGitRunOptions {
  /** Working directory inside the repository root; the root when omitted. */
  cwd?: string
  stdin?: string
  env?: Readonly<Record<string, string>>
  /** Exit codes that are answers rather than failures. */
  okExitCodes?: readonly number[]
  signal?: AbortSignal
}

export interface RemoteGitResult {
  exitCode: number
  stdout: string
  stderr: string
}

/**
 * Git in one remote repository. The terminal module's trust-gated SSH
 * workspace channel (`lib/terminal/ssh-workspace-git.ts`) satisfies it: hooks
 * off, the Host's identity fallback, every argument quoted.
 */
export interface RemoteGitChannel {
  /** The repository's top folder on the remote machine. */
  readonly remoteRoot: string
  git(args: readonly string[], options?: RemoteGitRunOptions): Promise<RemoteGitResult>
}

/** One member worktree a changeset can be captured from. */
export interface RemoteCaptureWorkspace {
  workspaceId: string
  /** The worktree's absolute path on the remote machine. */
  executionRoot: string
  /** The branch ref a capture targets when it names none; null when the checkout was detached. */
  defaultTargetRef: string | null
  runId: string | null
  taskId: string | null
  sessionId: string | null
  agentId: string | null
  agentKind: string | null
  ownerRef: string | null
}

export interface RemoteGitScmHostOptions {
  /** The member worktree a capture names, or null for one this host does not know. */
  workspace: (workspaceId: string) => RemoteCaptureWorkspace | null
  /** Credential-shaped paths kept out of every changeset (`isSensitiveResourcePath`). */
  isSensitivePath: (path: string) => boolean
  /**
   * This desktop's id, which an integration's holder names. Without one this
   * host holds its integrations anonymously and recovers none.
   */
  ownerId?: () => Promise<string | null>
  now?: () => number
  newId?: () => string
  /** Test seams for the holder's heartbeat. */
  heartbeatMs?: number
  staleMs?: number
}

/** `ScmHost` operations this host refuses with `unsupported_on_remote`. */
export const REMOTE_UNSUPPORTED_OPERATIONS = Object.freeze([
  /** A pull request is published from this desktop's GitHub session and local branches. */
  "recordChangesetPullRequest",
  "recordChangesetPullRequestMerge",
  /** Candidate checks run through an acceptance port on this desktop; none can reach the host. */
  "recordIntegrationCheck",
  /** Only reached after a candidate check failed, which needs that port. */
  "dropIntegrationItem",
  /** Rollback is not ported to the remote host. */
  "rollbackIntegration",
] as const satisfies ReadonlyArray<keyof ScmHost>)

export type RemoteUnsupportedOperation = (typeof REMOTE_UNSUPPORTED_OPERATIONS)[number]

export interface RemoteGitScmHost extends ScmHost {
  readonly remoteRoot: string
  /** The operations this host refuses, so a surface can show them inert before a click. */
  readonly unsupportedOperations: ReadonlySet<RemoteUnsupportedOperation>
  /**
   * Finish or release what a dropped connection interrupted (the Host's
   * `recover_integrations`, without rollback), for integrations that are
   * provably dead only: held by this desktop, by no operation live in this
   * process, and silent past {@link INTEGRATION_HOLDER_STALE_MS}. A run left
   * publishing whose target already moved to its candidate is published; any
   * other is interrupted and its changesets return to the queue.
   */
  recoverIntegrations(): Promise<IntegrationRun[]>
}

/** How often a live integration's holder says so. */
export const INTEGRATION_HOLDER_HEARTBEAT_MS = 30_000
/** How long a holder may stay silent before its integration counts as dead. */
export const INTEGRATION_HOLDER_STALE_MS = 4 * INTEGRATION_HOLDER_HEARTBEAT_MS

/** What an integration's holder ref records. */
export interface IntegrationHolder {
  /** The desktop that owns the integration; null when it has no id. */
  ownerId: string | null
  /** The one operation holding it, unique per process and operation. */
  holderId: string
  heartbeatAt: number
}

/**
 * Holders of operations live in THIS process, across every host instance (a
 * run's, the conversation footer's): never recovered whatever their heartbeat.
 */
const liveHolders = new Set<string>()

/** Whether `path` is `root` or below it (both absolute, normalized). */
function within(root: string, path: string): boolean {
  const base = root.replace(/\/+$/, "") || "/"
  const normalized = path.replace(/\/+$/, "") || "/"
  return base === "/" || normalized === base || normalized.startsWith(`${base}/`)
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

const RETRYABLE: ReadonlySet<string> = new Set(["conflict", "busy", "target_moved"])

/** A refusal with the Host's code, so callers branch exactly as on the Host. */
export class RemoteScmError extends Error {
  readonly code: ScmHostErrorCode
  readonly retryable: boolean
  readonly gaps?: EligibilityGap[]
  constructor(code: ScmHostErrorCode, message: string, detail: { gaps?: EligibilityGap[] } = {}) {
    super(message)
    this.name = "RemoteScmError"
    this.code = code
    this.retryable = RETRYABLE.has(code)
    if (detail.gaps) this.gaps = detail.gaps
  }
}

function refuse(code: ScmHostErrorCode, message: string, detail?: { gaps?: EligibilityGap[] }) {
  return new RemoteScmError(code, message, detail)
}

// ---------------------------------------------------------------------------
// Record storage
// ---------------------------------------------------------------------------

const CHANGESET_RECORDS = "refs/cognia/records/changeset/"
const INTEGRATION_RECORDS = "refs/cognia/records/integration/"
const CHANGESET_PIN = "refs/cognia/changesets/"
const INTEGRATION_HOLDERS = "refs/cognia/holders/integration/"
/** Where integration worktrees live, under the repository's Git directory. */
const INTEGRATION_WORKTREES = "cognia-worktrees/integration"
/** The private index a capture builds its tree in, inside the worktree's own admin directory. */
const CAPTURE_INDEX = "cognia-capture-index"
/** Record writes retried after losing a compare-and-swap. */
const CAS_ATTEMPTS = 3

interface Stored<T> {
  value: T
  /** The blob the record ref pointed at when read. */
  oid: string
}

interface BatchEntry {
  name: string
  oid: string | null
  /** `blob`, `tree`, `commit` or `tag`; null when missing. */
  type: string | null
  content: string
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** `git cat-file --batch` output: `<oid> <type> <size>\n<bytes>\n` or `<name> missing\n`. */
export function parseCatFileBatch(stdout: string, names: readonly string[]): BatchEntry[] {
  const bytes = encoder.encode(stdout)
  const entries: BatchEntry[] = []
  let at = 0
  for (const name of names) {
    const end = bytes.indexOf(0x0a, at)
    if (end < 0) throw new Error("truncated cat-file batch output")
    const header = decoder.decode(bytes.subarray(at, end))
    at = end + 1
    const parts = header.split(" ")
    if (parts[parts.length - 1] === "missing" || parts[parts.length - 1] === "ambiguous") {
      entries.push({ name, oid: null, type: null, content: "" })
      continue
    }
    const size = Number(parts[2])
    if (parts.length !== 3 || !Number.isInteger(size) || size < 0) {
      throw new Error(`invalid cat-file batch header: ${header}`)
    }
    entries.push({
      name,
      oid: parts[0],
      type: parts[1],
      content: decoder.decode(bytes.subarray(at, at + size)),
    })
    at += size + 1
  }
  return entries
}

function nulFields(text: string): string[] {
  return text.split("\u0000").filter((field) => field.length > 0)
}

function trailerValue(value: string): string {
  return value.replace(/[\n\r]/g, " ")
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

function isMerged(item: IntegrationItem): boolean {
  return item.outcome === "merged" || item.outcome === "rerereResolved"
}

/** `git diff --name-status -z` → files keyed by path (`parse_name_status`). */
export function parseNameStatus(text: string): Map<string, ChangesetFile> {
  const fields = nulFields(text)
  const files = new Map<string, ChangesetFile>()
  for (let index = 0; index < fields.length;) {
    const status = fields[index++]
    const first = fields[index++]
    if (first === undefined) throw new Error("missing diff path")
    let path = first
    let oldPath: string | null = null
    if (status[0] === "R" || status[0] === "C") {
      const renamed = fields[index++]
      if (renamed === undefined) throw new Error("missing renamed path")
      path = renamed
      oldPath = first
    }
    const kind: ChangesetFileStatus =
      status[0] === "A"
        ? "added"
        : status[0] === "D"
          ? "deleted"
          : status[0] === "R"
            ? "renamed"
            : status[0] === "T"
              ? "typeChanged"
              : "modified"
    files.set(path, {
      path,
      oldPath,
      status: kind,
      insertions: null,
      deletions: null,
      binary: false,
      sensitive: false,
      excluded: false,
    })
  }
  return files
}

/** `git status --porcelain=v1 -z` → the credential-shaped entries a capture must exclude (`status_files`). */
export function sensitiveStatusFiles(
  text: string,
  isSensitive: (path: string) => boolean
): ChangesetFile[] {
  const fields = nulFields(text)
  const files: ChangesetFile[] = []
  for (let index = 0; index < fields.length;) {
    const field = fields[index++]
    if (field.length < 4) throw new Error("invalid status record")
    const codes = field.slice(0, 2)
    const path = field.slice(3)
    const renamed = codes.includes("R") || codes.includes("C")
    const oldPath = renamed ? (fields[index++] ?? null) : null
    if (renamed && oldPath === null) throw new Error("missing rename source")
    if (!isSensitive(path) && !(oldPath !== null && isSensitive(oldPath))) continue
    const status: ChangesetFileStatus = renamed
      ? "renamed"
      : codes.includes("D")
        ? "deleted"
        : codes.includes("T")
          ? "typeChanged"
          : codes.includes("A") || codes === "??" || codes === "!!"
            ? "added"
            : "modified"
    files.push({
      path,
      oldPath,
      status,
      insertions: null,
      deletions: null,
      binary: false,
      sensitive: true,
      excluded: true,
    })
  }
  return files
}

/** `git diff --numstat -z -M` folded into files (`diff_files`). */
export function applyNumstat(files: Map<string, ChangesetFile>, text: string): void {
  const fields = text.split("\u0000")
  for (let index = 0; index < fields.length;) {
    const field = fields[index++]
    if (!field) continue
    const [added, deleted, name] = field.split("\t", 3)
    if (deleted === undefined || name === undefined) throw new Error("invalid numstat record")
    let path = name
    if (name === "") {
      index += 1 // the old path
      path = fields[index++] ?? ""
      if (!path) throw new Error("missing numstat new path")
    }
    const file = files.get(path)
    if (!file) continue
    file.binary = added === "-" || deleted === "-"
    if (!file.binary) {
      file.insertions = Number.parseInt(added, 10)
      file.deletions = Number.parseInt(deleted, 10)
      if (!Number.isFinite(file.insertions) || !Number.isFinite(file.deletions)) {
        throw new Error("invalid numstat count")
      }
    }
  }
}

/** Every path a changeset touches, excluded files aside (`changed_paths`). */
function changedPaths(changeset: AgentChangeset): Set<string> {
  const paths = new Set<string>()
  for (const file of changeset.files) {
    if (file.excluded) continue
    paths.add(file.path)
    if (file.oldPath) paths.add(file.oldPath)
  }
  return paths
}

// ---------------------------------------------------------------------------
// The host
// ---------------------------------------------------------------------------

interface Versioned {
  record: AgentChangeset
  /** The version the stored record must still have. */
  previousVersion: number
}

interface RunCursor {
  run: IntegrationRun
  /** The blob the run's record pointed at when last read or written; null before it exists. */
  oid: string | null
}

export function createRemoteGitScmHost(
  channel: RemoteGitChannel,
  options: RemoteGitScmHostOptions
): RemoteGitScmHost {
  const now = options.now ?? Date.now
  const newId = options.newId ?? (() => globalThis.crypto.randomUUID())
  const root = channel.remoteRoot.replace(/\/+$/, "") || "/"
  const repoCommonDir = `${root === "/" ? "" : root}/.git`
  const heartbeatMs = options.heartbeatMs ?? INTEGRATION_HOLDER_HEARTBEAT_MS
  const staleMs = options.staleMs ?? INTEGRATION_HOLDER_STALE_MS

  // One operation at a time from this desktop; other writers lose the CAS.
  let tail: Promise<unknown> = Promise.resolve()
  const exclusive = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = tail.then(operation, operation)
    tail = run.catch(() => undefined)
    return run
  }

  const git = (args: readonly string[], runOptions?: RemoteGitRunOptions) =>
    channel.git(args, runOptions)
  const text = async (args: readonly string[], runOptions?: RemoteGitRunOptions) =>
    (await git(args, runOptions)).stdout.trim()

  /**
   * The repository's top folder and Git directory as Git names them: the
   * resolved paths, the same spelling `git worktree list` reports. Read once.
   */
  let located: Promise<{ top: string; gitDir: string }> | null = null
  const repoPaths = () => {
    located ??= (async () => ({
      top: await text(["rev-parse", "--show-toplevel"]),
      gitDir: await text(["rev-parse", "--absolute-git-dir"]),
    }))()
    located.catch(() => {
      located = null
    })
    return located
  }

  // ── records ───────────────────────────────────────────────────────────────

  const readRefs = async <T>(names: readonly string[]): Promise<Map<string, Stored<T>>> => {
    const found = new Map<string, Stored<T>>()
    if (names.length === 0) return found
    const result = await git(["cat-file", "--batch"], { stdin: `${names.join("\n")}\n` })
    for (const entry of parseCatFileBatch(result.stdout, names)) {
      if (entry.oid)
        found.set(entry.name, { value: JSON.parse(entry.content) as T, oid: entry.oid })
    }
    return found
  }

  const listRefs = async <T>(prefix: string): Promise<Array<Stored<T>>> => {
    const refs = (await text(["for-each-ref", "--format=%(refname)", prefix]))
      .split("\n")
      .filter((line) => line.length > 0)
    return [...(await readRefs<T>(refs)).values()]
  }

  const readChangeset = async (id: string): Promise<Stored<AgentChangeset> | null> =>
    (await readRefs<AgentChangeset>([`${CHANGESET_RECORDS}${id}`])).get(
      `${CHANGESET_RECORDS}${id}`
    ) ?? null

  const requireChangeset = async (id: string): Promise<Stored<AgentChangeset>> => {
    const stored = await readChangeset(id)
    if (!stored) throw refuse("not_found", `changeset ${id} not found`)
    return stored
  }

  const readRun = async (id: string): Promise<RunCursor | null> => {
    const stored = (await readRefs<IntegrationRun>([`${INTEGRATION_RECORDS}${id}`])).get(
      `${INTEGRATION_RECORDS}${id}`
    )
    return stored ? { run: stored.value, oid: stored.oid } : null
  }

  const requireRun = async (id: string): Promise<RunCursor> => {
    const cursor = await readRun(id)
    if (!cursor) throw refuse("not_found", `integration ${id} not found`)
    return cursor
  }

  interface RefWrite {
    ref: string
    /** The record to store, a commit to pin, or null to delete. */
    value: { json: unknown } | { sha: string } | null
    /** The object the ref must still point at; null when it must not exist. */
    old: string | null
  }

  // ── holders ───────────────────────────────────────────────────────────────

  const holderRef = (integrationId: string) => `${INTEGRATION_HOLDERS}${integrationId}`

  /** Drop a holder ref, only while it still points at `oid` (another holder may have taken it). */
  const dropHolder = async (integrationId: string, oid: string) => {
    await git(["update-ref", "-d", holderRef(integrationId), oid], { okExitCodes: [0, 1, 128] })
  }

  /**
   * Hold `integrationId` for one operation: the holder ref names this desktop
   * and the operation, and a heartbeat refreshes it while the operation
   * runs. The release stops the heartbeat and drops the ref if it is still
   * this operation's.
   */
  const hold = async (integrationId: string): Promise<() => Promise<void>> => {
    const holderId = globalThis.crypto.randomUUID()
    const ownerId = (await options.ownerId?.().catch(() => null)) ?? null
    let heldOid: string | null = null
    const beat = async () => {
      const holder: IntegrationHolder = { ownerId, holderId, heartbeatAt: now() }
      // Create once, then renew only our last heartbeat. Neither a competing
      // writer nor a delayed heartbeat can overwrite another holder.
      const [oid] = await commitRefs(
        [{ ref: holderRef(integrationId), value: { json: holder }, old: heldOid }],
        `cognia hold integration ${integrationId}`
      )
      heldOid = oid
    }
    liveHolders.add(holderId)
    try {
      await beat()
    } catch (error) {
      liveHolders.delete(holderId)
      throw error
    }
    let beating: Promise<void> = Promise.resolve()
    const timer = setInterval(() => {
      beating = beating.then(beat).catch(() => undefined)
    }, heartbeatMs)
    ;(timer as { unref?: () => void }).unref?.()
    return async () => {
      clearInterval(timer)
      await beating
      liveHolders.delete(holderId)
      // A failed final write can leave a durable active record even after
      // connectivity returns. Retain its last heartbeat for restart recovery.
      const current = await readRun(integrationId).catch(() => undefined)
      if (
        current === undefined ||
        current?.run.state === "preparing" ||
        current?.run.state === "publishing"
      )
        return
      if (heldOid) await dropHolder(integrationId, heldOid).catch(() => undefined)
    }
  }

  /** Write every ref in one transaction, or none: a lost race is `conflict`. */
  const commitRefs = async (writes: readonly RefWrite[], message: string): Promise<string[]> => {
    const oids: string[] = []
    const lines: string[] = []
    for (const write of writes) {
      let target: string | null = null
      if (write.value && "json" in write.value) {
        target = await text(["hash-object", "-w", "--stdin"], {
          stdin: JSON.stringify(write.value.json),
        })
      } else if (write.value) {
        target = write.value.sha
      }
      oids.push(target ?? "")
      if (target === null) lines.push(`delete ${write.ref} ${write.old ?? ""}`.trimEnd())
      else if (write.old === null) lines.push(`create ${write.ref} ${target}`)
      else lines.push(`update ${write.ref} ${target} ${write.old}`)
    }
    const result = await git(["update-ref", "-m", message, "--stdin"], {
      stdin: `${lines.join("\n")}\n`,
      okExitCodes: [0, 1, 128],
    })
    if (result.exitCode !== 0) {
      throw refuse("conflict", `a record changed concurrently: ${result.stderr.trim()}`)
    }
    return oids
  }

  const changesetWrite = async (update: Versioned): Promise<RefWrite> => {
    const stored = await requireChangeset(update.record.changesetId)
    if (stored.value.version !== update.previousVersion) {
      throw refuse("conflict", `changeset ${update.record.changesetId} changed concurrently`)
    }
    return {
      ref: `${CHANGESET_RECORDS}${update.record.changesetId}`,
      value: { json: update.record },
      old: stored.oid,
    }
  }

  const versioned = (record: AgentChangeset): Versioned => ({
    record: { ...record, version: record.version + 1, updatedAt: now() },
    previousVersion: record.version,
  })

  /** Save a run's progress and the changesets it moved, together (`save_progress`). */
  const saveProgress = async (
    cursor: RunCursor,
    updates: readonly Versioned[] = [],
    expiredHolderOid?: string
  ) => {
    cursor.run = { ...cursor.run, updatedAt: now() }
    const writes: RefWrite[] = [
      {
        ref: `${INTEGRATION_RECORDS}${cursor.run.integrationId}`,
        value: { json: cursor.run },
        old: cursor.oid,
      },
    ]
    for (const update of updates) writes.push(await changesetWrite(update))
    // Recovery owns the records only if the holder is still the one whose
    // heartbeat expired. A renewal aborts the entire ref transaction.
    if (expiredHolderOid) {
      writes.push({ ref: holderRef(cursor.run.integrationId), value: null, old: expiredHolderOid })
    }
    const [oid] = await commitRefs(writes, `cognia integration ${cursor.run.integrationId}`)
    cursor.oid = oid
  }

  /**
   * One changeset change, re-read and retried after a lost race. Only for
   * changes computed from the record alone, so a retry is the same change.
   */
  const updateChangeset = (
    id: string,
    change: (record: AgentChangeset) => AgentChangeset,
    extra: (record: AgentChangeset) => RefWrite[] = () => []
  ): Promise<AgentChangeset> =>
    exclusive(async () => {
      for (let attempt = 1; ; attempt += 1) {
        const stored = await requireChangeset(id)
        const next = {
          ...change(stored.value),
          version: stored.value.version + 1,
          updatedAt: now(),
        }
        try {
          await commitRefs(
            [
              { ref: `${CHANGESET_RECORDS}${id}`, value: { json: next }, old: stored.oid },
              ...extra(stored.value),
            ],
            `cognia changeset ${id}`
          )
          return next
        } catch (error) {
          if (!(error instanceof RemoteScmError) || error.code !== "conflict") throw error
          if (attempt >= CAS_ATTEMPTS) throw error
        }
      }
    })

  const transition = (record: AgentChangeset, to: ChangesetState): AgentChangeset => {
    if (record.state === to) return record
    if (!changesetTransitionAllowed(record.state, to)) {
      throw refuse("illegal_transition", `illegal changeset transition ${record.state} → ${to}`)
    }
    return { ...record, state: to }
  }

  const requireHead = (record: AgentChangeset, head: string) => {
    if (record.headSha !== head) {
      throw refuse("stale_head", `stale changeset head: expected ${record.headSha}, got ${head}`)
    }
  }

  // ── Git helpers ───────────────────────────────────────────────────────────

  /** `normalize_target_ref`: a local branch that exists, as `refs/heads/<name>`. */
  const normalizeTarget = async (target: string): Promise<string> => {
    const trimmed = target.trim()
    if (
      !trimmed ||
      trimmed.startsWith("-") ||
      (trimmed.startsWith("refs/") && !trimmed.startsWith("refs/heads/"))
    ) {
      throw refuse("invalid_target", `invalid target branch: ${trimmed}`)
    }
    const normalized = trimmed.startsWith("refs/heads/") ? trimmed : `refs/heads/${trimmed}`
    const format = await git(["check-ref-format", normalized], { okExitCodes: [0, 1] })
    const exists = await git(["show-ref", "--verify", "--quiet", normalized], {
      okExitCodes: [0, 1],
    })
    if (format.exitCode !== 0 || exists.exitCode !== 0) {
      throw refuse("invalid_target", `invalid target branch: ${trimmed}`)
    }
    await text(["rev-parse", "--verify", `${normalized}^{commit}`])
    return normalized
  }

  /** The commit a ref names now, or null when it names none (`resolve_target`). */
  const resolveCommit = async (ref: string): Promise<string | null> => {
    const result = await git(["rev-parse", "--verify", "-q", `${ref}^{commit}`], {
      okExitCodes: [0, 1, 128],
    })
    return result.exitCode === 0 ? result.stdout.trim() : null
  }

  const isAncestor = async (ancestor: string, descendant: string): Promise<boolean> =>
    (await git(["merge-base", "--is-ancestor", ancestor, descendant], { okExitCodes: [0, 1] }))
      .exitCode === 0

  /** Every path a commit range touched, per commit and parent (`changed_history_paths`). */
  const historyPaths = async (cwd: string, base: string, head: string): Promise<string[]> =>
    nulFields(
      (
        await git(
          ["log", "--format=", "--name-only", "--no-renames", "-m", "-z", `${base}..${head}`, "--"],
          { cwd }
        )
      ).stdout
    ).map((path) => path.replace(/^\n+/, ""))

  const diffFiles = async (cwd: string, base: string, head: string): Promise<ChangesetFile[]> => {
    const files = parseNameStatus(
      (await git(["diff", "--name-status", "-z", "-M", base, head, "--"], { cwd })).stdout
    )
    applyNumstat(
      files,
      (await git(["diff", "--numstat", "-z", "-M", base, head, "--"], { cwd })).stdout
    )
    return [...files.values()]
  }

  /** The worktrees of the repository: path, HEAD and branch ref (`git worktree list --porcelain`). */
  const worktreeInventory = async () => {
    const rows: Array<{ path: string; head: string | null; branch: string | null }> = []
    let row: (typeof rows)[number] | null = null
    for (const line of (await git(["worktree", "list", "--porcelain"])).stdout.split("\n")) {
      if (line.startsWith("worktree ")) {
        row = { path: line.slice(9), head: null, branch: null }
        rows.push(row)
      } else if (row && line.startsWith("HEAD ")) row.head = line.slice(5)
      else if (row && line.startsWith("branch ")) row.branch = line.slice(7)
    }
    return rows
  }

  const unmergedPaths = async (cwd: string) =>
    nulFields((await git(["diff", "--name-only", "--diff-filter=U", "-z"], { cwd })).stdout)

  const hasPseudoRef = async (cwd: string, name: string) =>
    (await git(["rev-parse", "-q", "--verify", name], { cwd, okExitCodes: [0, 1, 128] }))
      .exitCode === 0

  /** Clear a half-done merge or pick and check `sha` out detached (`reset_worktree`). */
  const resetWorktree = async (path: string, sha: string) => {
    for (const command of ["merge", "cherry-pick", "revert"]) {
      await git([command, "--abort"], { cwd: path, okExitCodes: [0, 1, 128] })
    }
    await git(["checkout", "--detach", "--force", sha], { cwd: path })
    await git(["clean", "-fd"], { cwd: path })
  }

  const integrationWorktree = async (id: string) =>
    `${(await repoPaths()).gitDir}/${INTEGRATION_WORKTREES}/${id}`

  /** The run's composing worktree at `sha`: reset when it exists, added otherwise. */
  const ensureIntegrationWorktree = async (path: string, sha: string) => {
    const row = (await worktreeInventory()).find((candidate) => candidate.path === path)
    if (row) {
      if (row.branch !== null) {
        throw refuse("invalid_request", `integration worktree ownership mismatch: ${path}`)
      }
      await resetWorktree(path, sha)
      const sparse = await git(["config", "--bool", "core.sparseCheckout"], {
        cwd: path,
        okExitCodes: [0, 1],
      })
      if (sparse.stdout.trim() === "true") await git(["sparse-checkout", "disable"], { cwd: path })
      return
    }
    await git(["worktree", "prune"])
    await git(["worktree", "add", "--detach", path, sha])
  }

  const removeIntegrationWorktree = async (path: string | null) => {
    if (!path || !path.startsWith(`${(await repoPaths()).gitDir}/${INTEGRATION_WORKTREES}/`)) return
    if ((await worktreeInventory()).some((row) => row.path === path)) {
      await git(["worktree", "remove", "--force", path])
    }
    await git(["worktree", "prune"])
  }

  // ── capture ───────────────────────────────────────────────────────────────

  const captureChangeset = (request: CaptureChangeset): Promise<AgentChangeset> =>
    exclusive(async () => {
      const workspace = options.workspace(request.workspaceId)
      if (!workspace) {
        throw refuse(
          "invalid_workspace",
          `workspace ${request.workspaceId} is not a member worktree of this SSH workspace`
        )
      }
      const existing = request.changesetId ? await requireChangeset(request.changesetId) : null
      if (existing) {
        if (existing.value.workspaceId !== workspace.workspaceId) {
          throw refuse("invalid_workspace", `workspace ${workspace.workspaceId} did not capture it`)
        }
        if (!recaptureAllowed(existing.value.state)) {
          throw refuse(
            "changeset_state",
            `changeset cannot be recaptured in state ${existing.value.state}`
          )
        }
      }
      const cwd = workspace.executionRoot
      const requestedTarget =
        request.targetRef ?? existing?.value.targetRef ?? workspace.defaultTargetRef
      if (!requestedTarget) throw refuse("target_required", "a target branch is required")
      const targetRef = await normalizeTarget(requestedTarget)
      const target = await text(["rev-parse", `${targetRef}^{commit}`], { cwd })
      const worktreeHead = await text(["rev-parse", "HEAD^{commit}"], { cwd })
      const originalBase = await text(["merge-base", target, worktreeHead], { cwd })
      const sensitiveHistory = sortedUnique(
        (await historyPaths(cwd, originalBase, worktreeHead)).filter(options.isSensitivePath)
      )
      if (sensitiveHistory.length > 0) {
        throw refuse(
          "sensitive_history",
          `agent commit history contains sensitive paths: ${sensitiveHistory.join(", ")}`
        )
      }
      const changesetId = existing?.value.changesetId ?? request.changesetId ?? newId()
      const changeRef = `${CHANGESET_PIN}${changesetId}`
      if ((await git(["check-ref-format", changeRef], { okExitCodes: [0, 1] })).exitCode !== 0) {
        throw refuse("invalid_input", "invalid changeset id")
      }

      const excluded = sensitiveStatusFiles(
        (
          await git(
            ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"],
            { cwd }
          )
        ).stdout,
        options.isSensitivePath
      )
      const gitDir = await text(["rev-parse", "--absolute-git-dir"], { cwd })
      const indexed = { cwd, env: { GIT_INDEX_FILE: `${gitDir}/${CAPTURE_INDEX}` } }
      await git(["read-tree", worktreeHead], indexed)
      await git(["add", "-A", "--", "."], indexed)
      const staged = parseNameStatus(
        (await git(["diff", "--cached", "--name-status", "-z", "-M", worktreeHead, "--"], indexed))
          .stdout
      )
      for (const file of staged.values()) {
        if (
          options.isSensitivePath(file.path) ||
          (file.oldPath !== null && options.isSensitivePath(file.oldPath))
        ) {
          const index = excluded.findIndex((previous) => previous.path === file.path)
          if (index >= 0) excluded.splice(index, 1)
          excluded.push({ ...file, sensitive: true, excluded: true })
        }
      }
      const excludedPaths = excluded.flatMap((file) =>
        file.oldPath ? [file.path, file.oldPath] : [file.path]
      )
      if (excludedPaths.length > 0) {
        await git(
          [
            "--literal-pathspecs",
            "rm",
            "--cached",
            "-f",
            "-q",
            "--ignore-unmatch",
            "--",
            ...excludedPaths,
          ],
          indexed
        )
        // A tracked credential already belongs to the base; excluding an edit
        // must not turn it into a deletion.
        await git(["--literal-pathspecs", "reset", "-q", worktreeHead, "--", ...excludedPaths], {
          ...indexed,
          okExitCodes: [0, 1],
        })
      }
      const tree = await text(["write-tree"], indexed)
      const headTree = await text(["rev-parse", `${worktreeHead}^{tree}`], { cwd })

      const title = request.title
      const dependsOn = request.dependsOn ?? []
      const requiredChecks = request.requiredChecks ?? []
      if (existing) {
        const old = existing.value
        const oldTree = await text(["rev-parse", `${old.headSha}^{tree}`], { cwd })
        const parents = await text(["show", "-s", "--format=%P", old.headSha], { cwd })
        if (oldTree === tree && (old.headSha === worktreeHead || parents === worktreeHead)) {
          const same =
            old.title === title &&
            JSON.stringify(old.dependsOn) === JSON.stringify(dependsOn) &&
            JSON.stringify(old.requiredChecks) === JSON.stringify(requiredChecks)
          if (same) return old
          const record = {
            ...old,
            title,
            dependsOn,
            requiredChecks,
            version: old.version + 1,
            updatedAt: now(),
          }
          await commitRefs(
            [
              {
                ref: `${CHANGESET_RECORDS}${changesetId}`,
                value: { json: record },
                old: existing.oid,
              },
            ],
            `cognia changeset ${changesetId}`
          )
          return record
        }
      }

      const message = `${title}\n\nCognia-Changeset: ${changesetId}\nCognia-Agent: ${trailerValue(
        workspace.agentId ?? "unknown"
      )}\nCognia-Task: ${trailerValue(workspace.taskId ?? "unknown")}`
      const headSha =
        tree === headTree
          ? worktreeHead
          : await text(["commit-tree", tree, "-p", worktreeHead, "-m", message], { cwd })
      const baseSha = await text(["merge-base", target, headSha], { cwd })
      if (headSha === baseSha) throw refuse("nothing_to_capture", "there are no changes to capture")
      const files = [...(await diffFiles(cwd, baseSha, headSha)), ...excluded].sort((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : 0
      )
      const at = now()
      const record: AgentChangeset = {
        changesetId,
        runId: workspace.runId,
        taskId: workspace.taskId,
        sessionId: workspace.sessionId,
        agentId: workspace.agentId,
        agentKind: workspace.agentKind,
        ownerRef: workspace.ownerRef,
        workspaceId: workspace.workspaceId,
        executionRoot: workspace.executionRoot,
        repoCommonDir,
        sourceRoot: root,
        targetRef,
        baseSha,
        headSha,
        changeRef,
        title,
        files,
        dependsOn,
        state: "draft",
        review: null,
        checks: [],
        requiredChecks,
        approval: null,
        pullRequest: existing?.value.pullRequest ?? null,
        integrationId: null,
        mergedSha: null,
        version: existing ? existing.value.version + 1 : 1,
        createdAt: existing?.value.createdAt ?? at,
        updatedAt: at,
      }
      await commitRefs(
        [
          {
            ref: `${CHANGESET_RECORDS}${changesetId}`,
            value: { json: record },
            old: existing?.oid ?? null,
          },
          {
            ref: changeRef,
            value: { sha: headSha },
            old: existing ? existing.value.headSha : null,
          },
        ],
        `cognia changeset ${changesetId}`
      )
      return record
    })

  // ── integration ───────────────────────────────────────────────────────────

  const loadChangesets = async (ids: readonly string[]): Promise<AgentChangeset[]> => {
    const refs = ids.map((id) => `${CHANGESET_RECORDS}${id}`)
    const stored = await readRefs<AgentChangeset>(refs)
    return refs.map((ref, index) => {
      const found = stored.get(ref)
      if (!found) throw refuse("not_found", `changeset ${ids[index]} not found`)
      return found.value
    })
  }

  /** `analyze_changesets`, with the `overlapOnly` prediction. */
  const analyze = async (
    changesets: readonly AgentChangeset[],
    targetRef: string | null | undefined
  ): Promise<IntegrationAnalysis> => {
    const first = changesets[0]
    if (!first) throw refuse("invalid_request", "invalid integration request: no changesets")
    const target = await normalizeTarget(targetRef ?? first.targetRef)
    const seen = new Set<string>()
    for (const changeset of changesets) {
      if (changeset.repoCommonDir !== first.repoCommonDir || changeset.targetRef !== target) {
        throw refuse(
          "invalid_request",
          "invalid integration request: changesets must share a repository and target ref"
        )
      }
      if (seen.has(changeset.changesetId)) {
        throw refuse("invalid_request", "invalid integration request: duplicate changeset")
      }
      seen.add(changeset.changesetId)
    }
    const targetSha = await text(["rev-parse", `${target}^{commit}`])
    const { order, cycles } = dependencyOrder(changesets)
    const overlaps: IntegrationOverlap[] = []
    for (const [index, a] of changesets.entries()) {
      const aPaths = changedPaths(a)
      const targetPaths = new Set(
        nulFields((await git(["diff", "--name-only", "-z", "-M", a.baseSha, targetSha])).stdout)
      )
      const withTarget = sortedUnique([...aPaths].filter((path) => targetPaths.has(path)))
      if (withTarget.length > 0) overlaps.push({ a: a.changesetId, b: "target", files: withTarget })
      for (const b of changesets.slice(index + 1)) {
        const bPaths = changedPaths(b)
        const files = sortedUnique([...aPaths].filter((path) => bPaths.has(path)))
        if (files.length > 0) overlaps.push({ a: a.changesetId, b: b.changesetId, files })
      }
    }
    return { order, cycles, predictedConflicts: [], overlaps, prediction: "overlapOnly" }
  }

  /** Changesets the run moved to `integrating` go back to `queued` (`queue_integration_changesets`). */
  const queueIntegrating = async (run: IntegrationRun, skip?: string): Promise<Versioned[]> => {
    const updates: Versioned[] = []
    const ids = run.items.map((item) => item.changesetId).filter((id) => id !== skip)
    for (const changeset of await loadChangesets(ids)) {
      if (changeset.integrationId === run.integrationId && changeset.state === "integrating") {
        updates.push(versioned(transition(changeset, "queued")))
      }
    }
    return updates
  }

  /** One step of a composition; `true` when rerere resolved it (`finish_composition_step`). */
  const finishStep = async (
    path: string,
    result: RemoteGitResult,
    command: "merge" | "cherry-pick"
  ): Promise<{ ok: true; resolved: boolean } | { ok: false; files: string[] }> => {
    if (result.exitCode === 0) return { ok: true, resolved: false }
    const files = await unmergedPaths(path)
    const marker = command === "merge" ? "MERGE_HEAD" : "CHERRY_PICK_HEAD"
    if (files.length === 0 && (await hasPseudoRef(path, marker))) {
      await git(
        [
          "-c",
          "rerere.enabled=true",
          "-c",
          "rerere.autoUpdate=true",
          "commit",
          "--no-edit",
          "--allow-empty",
        ],
        { cwd: path }
      )
      return { ok: true, resolved: true }
    }
    if (files.length > 0) {
      await git([command, "--abort"], { cwd: path })
      return { ok: false, files }
    }
    throw refuse("git", `integration git: ${result.stderr.trim()}`)
  }

  /** `compose_changeset`. */
  const composeChangeset = async (
    path: string,
    changeset: AgentChangeset,
    strategy: IntegrationStrategy
  ): Promise<
    { ok: true; sha: string; outcome: IntegrationItemOutcome } | { ok: false; files: string[] }
  > => {
    const before = await text(["rev-parse", "HEAD"], { cwd: path })
    const rerere = ["-c", "rerere.enabled=true", "-c", "rerere.autoUpdate=true"]
    let resolvedAny = false
    let failed: string[] | null = null
    if (strategy === "merge") {
      const message = `${changeset.title}\n\nCognia-Changeset: ${changeset.changesetId}\nCognia-Agent: ${
        changeset.agentId ?? "unknown"
      }`
      const result = await git(
        [...rerere, "merge", "--no-ff", "--no-edit", "-m", message, changeset.headSha],
        { cwd: path, okExitCodes: [0, 1, 128] }
      )
      const step = await finishStep(path, result, "merge")
      if (step.ok) resolvedAny = step.resolved
      else failed = step.files
    } else {
      const commits = (
        await text(
          ["rev-list", "--reverse", "--topo-order", `${changeset.baseSha}..${changeset.headSha}`],
          {
            cwd: path,
          }
        )
      )
        .split("\n")
        .filter((line) => line.length > 0)
      for (const commit of commits) {
        const parents = await text(["rev-list", "--parents", "-n", "1", commit], { cwd: path })
        const args = [...rerere, "cherry-pick", "--allow-empty", "--keep-redundant-commits"]
        if (parents.split(/\s+/).length > 2) args.push("-m", "1")
        args.push(commit)
        const result = await git(args, { cwd: path, okExitCodes: [0, 1, 128] })
        const step = await finishStep(path, result, "cherry-pick")
        if (!step.ok) {
          failed = step.files
          break
        }
        resolvedAny ||= step.resolved
      }
    }
    if (failed) {
      await resetWorktree(path, before)
      return { ok: false, files: failed }
    }
    const after = await text(["rev-parse", "HEAD"], { cwd: path })
    const outcome: IntegrationItemOutcome =
      after === before ? "skipped" : resolvedAny ? "rerereResolved" : "merged"
    return { ok: true, sha: after, outcome }
  }

  /** `compose_integration`: compose each pending item in order, saving progress as it goes. */
  const composeIntegration = async (cursor: RunCursor) => {
    const path = cursor.run.worktreePath!
    await ensureIntegrationWorktree(path, cursor.run.expectedOldSha)
    for (let index = 0; index < cursor.run.items.length; index += 1) {
      const item = cursor.run.items[index]
      if (item.outcome !== "pending") continue
      let [changeset] = await loadChangesets([item.changesetId])
      if (
        changeset.headSha !== item.headSha ||
        changeset.integrationId !== cursor.run.integrationId ||
        changeset.state !== "queued"
      ) {
        throw refuse("conflict", `integration ${cursor.run.integrationId} changed concurrently`)
      }
      const skippedDependency = changeset.dependsOn.some((id) =>
        cursor.run.items.some((other) => other.changesetId === id && !isMerged(other))
      )
      const setItem = (patch: Partial<IntegrationItem>) => {
        cursor.run = {
          ...cursor.run,
          items: cursor.run.items.map((entry, at) =>
            at === index ? { ...entry, ...patch } : entry
          ),
        }
      }
      if (skippedDependency) {
        setItem({ outcome: "skipped" })
        await saveProgress(cursor)
        continue
      }
      const integrating = versioned(transition(changeset, "integrating"))
      await saveProgress(cursor, [integrating])
      changeset = integrating.record
      const composed = await composeChangeset(path, changeset, cursor.run.strategy)
      if (composed.ok) {
        setItem({ outcome: composed.outcome })
        if (composed.outcome === "skipped") {
          await saveProgress(cursor, [versioned(transition(changeset, "queued"))])
        } else {
          setItem({ commitSha: composed.sha })
          await saveProgress(cursor)
        }
        continue
      }
      setItem({ outcome: "conflicted", conflictFiles: composed.files })
      const conflicted = versioned(transition(changeset, "conflicted"))
      if (cursor.run.onConflict === "stop") {
        cursor.run = {
          ...cursor.run,
          state: "conflicted",
          items: cursor.run.items.map((entry) =>
            entry.outcome === "pending" || isMerged(entry)
              ? { ...entry, outcome: "skipped", commitSha: null }
              : entry
          ),
        }
        await resetWorktree(path, cursor.run.expectedOldSha)
      }
      const updates =
        cursor.run.state === "conflicted"
          ? await queueIntegrating(cursor.run, changeset.changesetId)
          : []
      await saveProgress(cursor, [...updates, conflicted])
      if (cursor.run.state === "conflicted") return
    }
    if (cursor.run.items.some(isMerged)) {
      cursor.run = {
        ...cursor.run,
        candidateSha: await text(["rev-parse", "HEAD"], { cwd: path }),
        state: "prepared",
      }
    } else {
      cursor.run = { ...cursor.run, state: "conflicted" }
      await resetWorktree(path, cursor.run.expectedOldSha)
    }
    await saveProgress(cursor)
  }

  /** `prepare_integration_locked`. */
  const prepareLocked = async (request: PrepareIntegration): Promise<IntegrationRun> => {
    if (request.provisioning) {
      throw refuse(
        "unsupported_on_remote",
        "workspace provisioning links folders on this desktop and cannot apply to an SSH host"
      )
    }
    const changesets = await loadChangesets(request.changesetIds)
    const first = changesets[0]
    if (!first) throw refuse("invalid_request", "invalid integration request: no changesets")
    const targetRef = await normalizeTarget(request.targetRef)
    const analysis = await analyze(changesets, targetRef)
    if (analysis.cycles.length > 0) {
      throw refuse("cycles", `changeset dependency cycles: ${JSON.stringify(analysis.cycles)}`)
    }
    const expectedOldSha = await text(["rev-parse", `${targetRef}^{commit}`])
    const previous = request.integrationId ? await requireRun(request.integrationId) : null
    if (previous) {
      const run = previous.run
      if (run.state !== "stale") {
        throw refuse("invalid_state", `integration ${run.integrationId} is in state ${run.state}`)
      }
      if (
        run.repoCommonDir !== first.repoCommonDir ||
        run.targetRef !== targetRef ||
        run.strategy !== request.strategy ||
        run.onConflict !== request.onConflict
      ) {
        throw refuse(
          "invalid_request",
          "invalid integration request: rebuild cannot change the integration repository, target, or strategy"
        )
      }
      const expected = new Set(
        run.items
          .filter((item) => item.outcome !== "dropped" && item.outcome !== "conflicted")
          .map((item) => item.changesetId)
      )
      const actual = new Set(request.changesetIds)
      if (expected.size !== actual.size || [...expected].some((id) => !actual.has(id))) {
        throw refuse(
          "invalid_request",
          "invalid integration request: rebuild must retain every non-dropped, non-conflicted item"
        )
      }
      if (run.attempt >= MAX_INTEGRATION_ATTEMPTS) {
        const failed: RunCursor = {
          run: {
            ...run,
            state: "failed",
            error: { code: "attemptsExhausted", message: "three integration attempts exhausted" },
          },
          oid: previous.oid,
        }
        await saveProgress(failed)
        throw refuse(
          "attempts_exhausted",
          `integration ${run.integrationId} exhausted its three attempts`
        )
      }
    }
    const ids = new Set(request.changesetIds)
    for (const changeset of changesets) {
      if (!preparableChangesetState(changeset.state)) {
        throw refuse(
          "changeset_state",
          `changeset ${changeset.changesetId} is in state ${changeset.state}`
        )
      }
      if (changeset.pullRequest) {
        throw refuse(
          "invalid_request",
          `invalid integration request: changeset ${changeset.changesetId} is delivered by pull request #${changeset.pullRequest.number}`
        )
      }
      const gaps = changesetEligibilityGaps(changeset)
      if (gaps.length > 0) {
        throw refuse("ineligible", `changeset ${changeset.changesetId} is not eligible`, { gaps })
      }
      for (const dependency of changeset.dependsOn) {
        if (ids.has(dependency)) continue
        const record = (await readChangeset(dependency))?.value
        const satisfied =
          !!record &&
          record.repoCommonDir === changeset.repoCommonDir &&
          record.state === "merged" &&
          !!record.mergedSha &&
          (await isAncestor(record.mergedSha, expectedOldSha))
        if (!satisfied) {
          throw refuse(
            "dependency",
            `changeset ${changeset.changesetId} requires dependency ${dependency}`
          )
        }
      }
    }
    const requestedChecks = sortedUnique([
      ...(request.requiredChecks ?? []),
      ...(previous?.run.requestedChecks ?? []),
    ])
    const integrationId = previous?.run.integrationId ?? request.integrationId ?? newId()
    const at = now()
    const byId = new Map(changesets.map((changeset) => [changeset.changesetId, changeset]))
    const cursor: RunCursor = {
      run: {
        integrationId,
        repoCommonDir: first.repoCommonDir,
        targetRef,
        strategy: request.strategy,
        onConflict: request.onConflict,
        expectedOldSha,
        candidateSha: null,
        resultSha: null,
        state: "preparing",
        items: [
          ...analysis.order.map((id) => ({
            changesetId: id,
            headSha: byId.get(id)!.headSha,
            outcome: "pending" as const,
            conflictFiles: [],
            commitSha: null,
          })),
          ...(previous?.run.items.filter(
            (item) => item.outcome === "dropped" || item.outcome === "conflicted"
          ) ?? []),
        ],
        worktreePath: await integrationWorktree(integrationId),
        attempt: previous ? previous.run.attempt + 1 : 1,
        opLog: previous ? [...previous.run.opLog] : [],
        checks: [],
        requiredChecks: sortedUnique([
          ...changesets.flatMap((changeset) => changeset.requiredChecks),
          ...requestedChecks,
        ]),
        requestedChecks,
        error: null,
        createdAt: previous?.run.createdAt ?? at,
        updatedAt: at,
      },
      oid: previous?.oid ?? null,
    }
    const queued = changesets.map((changeset) =>
      versioned({ ...transition(changeset, "queued"), integrationId })
    )
    // Held before the record says `preparing`, released after it says
    // anything else: a live compose is never taken for a dead one.
    const release = await hold(integrationId)
    try {
      await saveProgress(cursor, queued)
      await composePrepared(cursor, integrationId)
    } finally {
      await release()
    }
    return cursor.run
  }

  /** Compose a prepared run; a failure still leaves a durable terminal record. */
  const composePrepared = async (cursor: RunCursor, integrationId: string) => {
    try {
      await composeIntegration(cursor)
    } catch (error) {
      // A durable terminal record even for a Git failure: the changesets go
      // back to the queue and the worktree is released.
      const message = error instanceof Error ? error.message : String(error)
      let cleanup = ""
      try {
        await removeIntegrationWorktree(cursor.run.worktreePath)
      } catch (cleanupError) {
        cleanup = `; cleanup: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
      }
      try {
        const fresh = await requireRun(integrationId)
        fresh.run = {
          ...fresh.run,
          state: "failed",
          error: { code: "prepareFailed", message: `${message}${cleanup}` },
        }
        await saveProgress(fresh, await queueIntegrating(fresh.run))
      } catch {
        // The connection may be gone; `recoverIntegrations` finishes this.
      }
      throw error
    }
  }

  /**
   * `validate_target_checkout`: the target still names `expected`, and a
   * checkout holding it is clean and at `expected`. Returns that checkout.
   */
  const validateTargetCheckout = async (
    target: string,
    expected: string
  ): Promise<string | null> => {
    const actual = await resolveCommit(target)
    if (actual !== expected) {
      throw refuse("target_moved", `target moved: expected ${expected}, actual ${actual ?? "none"}`)
    }
    const checkouts = (await worktreeInventory()).filter((row) => row.branch === target)
    if (checkouts.length > 1) {
      throw refuse(
        "invalid_request",
        "invalid integration request: target is checked out in multiple worktrees"
      )
    }
    const checkout = checkouts[0]
    if (!checkout) return null
    // A checkout of the target elsewhere on the host (`git worktree add`
    // outside the folder) is not this workspace's to move: the channel's
    // working directory is confined to the folder, and so is this.
    if (!within((await repoPaths()).top, checkout.path)) {
      throw refuse(
        "target_outside_workspace",
        `target is checked out at ${checkout.path}, outside the SSH workspace folder`
      )
    }
    const status = await git(["status", "--porcelain=v1", "-z", "--untracked-files=no"], {
      cwd: checkout.path,
    })
    if (status.stdout.length > 0) {
      throw refuse(
        "target_checked_out_dirty",
        `target is checked out with changes at ${checkout.path}`
      )
    }
    const head = await text(["rev-parse", "HEAD"], { cwd: checkout.path })
    if (head !== expected) {
      throw refuse("target_moved", `target moved: expected ${expected}, actual ${head}`)
    }
    return checkout.path
  }

  /** `move_target`: the target moves to `candidate` only from `expected`. */
  const moveTarget = async (target: string, expected: string, candidate: string, id: string) => {
    const checkout = await validateTargetCheckout(target, expected)
    let result: RemoteGitResult
    if (checkout) {
      const branch = await git(["symbolic-ref", "--quiet", "HEAD"], {
        cwd: checkout,
        okExitCodes: [0, 1, 128],
      })
      if (branch.exitCode !== 0 || branch.stdout.trim() !== target) {
        throw refuse(
          "invalid_request",
          `invalid integration request: target checkout ${checkout} no longer owns ${target}`
        )
      }
      result = await git(["merge", "--ff-only", "--no-edit", "--no-overwrite-ignore", candidate], {
        cwd: checkout,
        okExitCodes: [0, 1, 128],
      })
    } else {
      result = await git(
        ["update-ref", "-m", `cognia integration ${id}`, target, candidate, expected],
        {
          okExitCodes: [0, 1, 128],
        }
      )
    }
    const actual = await resolveCommit(target)
    if (result.exitCode === 0) {
      if (actual === candidate) return
      throw refuse(
        "target_moved",
        `target moved: expected ${candidate}, actual ${actual ?? "none"}`
      )
    }
    if (actual !== expected) {
      throw refuse("target_moved", `target moved: expected ${expected}, actual ${actual ?? "none"}`)
    }
    throw refuse("git", `integration git: ${result.stderr.trim()}`)
  }

  const markStale = async (cursor: RunCursor, error: RemoteScmError) => {
    cursor.run = {
      ...cursor.run,
      state: "stale",
      error: { code: "targetMoved", message: error.message },
    }
    await saveProgress(cursor, await queueIntegrating(cursor.run))
  }

  /** `finish_integration_publication`, without rollback. */
  const finishPublication = async (
    cursor: RunCursor,
    result: string,
    expiredHolderOid?: string
  ) => {
    const updates: Versioned[] = []
    const composed = cursor.run.items.filter(isMerged)
    for (const changeset of await loadChangesets(composed.map((item) => item.changesetId))) {
      const item = composed.find((entry) => entry.changesetId === changeset.changesetId)!
      if (changeset.state === "merged" && changeset.integrationId === cursor.run.integrationId)
        continue
      if (
        changeset.headSha !== item.headSha ||
        changeset.integrationId !== cursor.run.integrationId
      ) {
        throw refuse("conflict", `integration ${cursor.run.integrationId} changed concurrently`)
      }
      updates.push(versioned({ ...transition(changeset, "merged"), mergedSha: result }))
    }
    cursor.run = { ...cursor.run, state: "published", resultSha: result, error: null }
    await saveProgress(cursor, updates, expiredHolderOid)
  }

  const publishIntegration = (
    integrationId: string,
    candidateSha: string,
    requiredChecks: string[]
  ): Promise<IntegrationRun> =>
    exclusive(async () => {
      const cursor = await requireRun(integrationId)
      const run = cursor.run
      if (!integrationOperationAllowed("publish", run.state)) {
        throw refuse("invalid_state", `integration ${integrationId} is in state ${run.state}`)
      }
      if (run.candidateSha !== candidateSha) {
        throw refuse(
          "stale_candidate",
          `candidate changed: expected ${run.candidateSha ?? "none"}, received ${candidateSha}`
        )
      }
      const composed = run.items.filter(isMerged)
      const changesets = await loadChangesets(composed.map((item) => item.changesetId))
      const required = sortedUnique([
        ...run.requiredChecks,
        ...requiredChecks,
        ...changesets.flatMap((changeset) => changeset.requiredChecks),
      ])
      const gaps = checkGaps(run.checks, candidateSha, required)
      if (gaps.length > 0) throw refuse("checks", "integration checks are incomplete", { gaps })
      for (const changeset of changesets) {
        const item = composed.find((entry) => entry.changesetId === changeset.changesetId)!
        if (
          changeset.headSha !== item.headSha ||
          changeset.state !== "integrating" ||
          changeset.integrationId !== integrationId
        ) {
          throw refuse("conflict", `integration ${integrationId} changed concurrently`)
        }
        const changesetGaps = changesetEligibilityGaps(changeset)
        if (changesetGaps.length > 0) {
          throw refuse("ineligible", `changeset ${changeset.changesetId} is not eligible`, {
            gaps: changesetGaps,
          })
        }
      }
      try {
        await validateTargetCheckout(run.targetRef, run.expectedOldSha)
      } catch (error) {
        if (error instanceof RemoteScmError && error.code === "target_moved") {
          await markStale(cursor, error)
        }
        throw error
      }
      if (!(await isAncestor(run.expectedOldSha, candidateSha))) {
        throw refuse(
          "invalid_request",
          "invalid integration request: candidate does not descend from the expected target"
        )
      }
      const release = await hold(integrationId)
      try {
        return await publishHeld(cursor, run, candidateSha, integrationId)
      } finally {
        await release()
      }
    })

  /** The publishing window of `publishIntegration`, while its holder is live. */
  const publishHeld = async (
    cursor: RunCursor,
    run: IntegrationRun,
    candidateSha: string,
    integrationId: string
  ): Promise<IntegrationRun> => {
    cursor.run = {
      ...run,
      state: "publishing",
      opLog: [
        ...run.opLog,
        {
          refName: run.targetRef,
          oldSha: run.expectedOldSha,
          newSha: candidateSha,
          reason: "publish",
          at: now(),
        },
      ],
    }
    await saveProgress(cursor)
    try {
      await moveTarget(run.targetRef, run.expectedOldSha, candidateSha, integrationId)
    } catch (error) {
      // Git may have moved the ref before the SSH reply was lost. Only a
      // confirmed old tip permits a retry. If the host still cannot answer,
      // keep the publishing record and its holder for recovery.
      const actual = await resolveCommit(run.targetRef).catch(() => null)
      if (!actual) throw error
      if (actual !== candidateSha && actual !== run.expectedOldSha) {
        const moved = refuse(
          "target_moved",
          `target moved: expected ${candidateSha}, actual ${actual}`
        )
        await markStale(cursor, moved)
        throw moved
      }
      if (actual !== candidateSha) {
        cursor.run = {
          ...cursor.run,
          state: "prepared",
          error: {
            code: "publishFailed",
            message: error instanceof Error ? error.message : String(error),
          },
        }
        await saveProgress(cursor)
        throw error
      }
    }
    await finishPublication(cursor, candidateSha)
    await removeIntegrationWorktree(cursor.run.worktreePath)
    return cursor.run
  }

  const unsupported = (operation: RemoteUnsupportedOperation) => (): Promise<never> =>
    Promise.reject(
      refuse(
        "unsupported_on_remote",
        `${operation} is not available for a repository on an SSH host`
      )
    )

  /** Recover one integration record if it is dead; null when it is left alone. */
  const recoverOne = async (
    cursor: RunCursor,
    holders: ReadonlyMap<string, Stored<IntegrationHolder>>,
    dead: (holder: IntegrationHolder | undefined) => boolean
  ): Promise<IntegrationRun | null> => {
    const state = cursor.run.state
    const holder = holders.get(cursor.run.integrationId)
    const active = state === "preparing" || state === "publishing"
    if (!active) {
      // A holder its operation could not drop (the connection went first)
      // outlives the operation; a dead one of ours is dropped.
      if (holder && dead(holder.value)) await dropHolder(cursor.run.integrationId, holder.oid)
      if (state !== "interrupted") return null
    } else if (!dead(holder?.value)) {
      return null
    }
    const actual = await resolveCommit(cursor.run.targetRef)
    if (state === "publishing" && cursor.run.candidateSha && actual === cursor.run.candidateSha) {
      await finishPublication(cursor, cursor.run.candidateSha, holder?.oid)
      await removeIntegrationWorktree(cursor.run.worktreePath)
      return cursor.run
    }
    const updates: Versioned[] = []
    for (const changeset of await loadChangesets(
      cursor.run.items.map((item) => item.changesetId)
    )) {
      if (
        changeset.integrationId !== cursor.run.integrationId ||
        changeset.state !== "integrating"
      ) {
        continue
      }
      const item = cursor.run.items.find((entry) => entry.changesetId === changeset.changesetId)!
      updates.push(
        versioned(transition(changeset, item.outcome === "conflicted" ? "conflicted" : "queued"))
      )
    }
    // An interrupted run whose changesets are all back in the queue is done.
    if (state === "interrupted" && updates.length === 0) return null
    cursor.run = {
      ...cursor.run,
      state: "interrupted",
      error: {
        code: "interrupted",
        message: "integration interrupted before publication completed",
      },
    }
    await saveProgress(cursor, updates, active ? holder?.oid : undefined)
    await removeIntegrationWorktree(cursor.run.worktreePath)
    return cursor.run
  }

  const recoverIntegrations = (): Promise<IntegrationRun[]> =>
    exclusive(async () => {
      const me = (await options.ownerId?.().catch(() => null)) ?? null
      const holders = new Map<string, Stored<IntegrationHolder>>()
      for (const [name, stored] of await readRefs<IntegrationHolder>(
        (await text(["for-each-ref", "--format=%(refname)", INTEGRATION_HOLDERS]))
          .split("\n")
          .filter((line) => line.length > 0)
      )) {
        holders.set(name.slice(INTEGRATION_HOLDERS.length), stored)
      }
      /**
       * Provably dead: this desktop's, held by no operation live in this
       * process, and silent past the stale window. Anything else (another
       * desktop's, an unknown holder, a live heartbeat) is left alone.
       */
      const dead = (holder: IntegrationHolder | undefined) =>
        me !== null &&
        holder !== undefined &&
        holder.ownerId === me &&
        !liveHolders.has(holder.holderId) &&
        now() - holder.heartbeatAt > staleMs
      const recovered: IntegrationRun[] = []
      const records = await listRefs<IntegrationRun>(INTEGRATION_RECORDS)
      for (const stored of records) {
        try {
          const run = await recoverOne({ run: stored.value, oid: stored.oid }, holders, dead)
          if (run) recovered.push(run)
        } catch (error) {
          // Another writer changed the record first: it is not this pass's.
          if (error instanceof RemoteScmError && error.code === "conflict") continue
          throw error
        }
      }
      // A holder whose operation died before its record was ever written.
      const known = new Set(records.map((stored) => stored.value.integrationId))
      for (const [integrationId, holder] of holders) {
        if (!known.has(integrationId) && dead(holder.value))
          await dropHolder(integrationId, holder.oid)
      }
      return recovered
    })

  return {
    remoteRoot: root,
    unsupportedOperations: new Set(REMOTE_UNSUPPORTED_OPERATIONS),
    captureChangeset,
    getChangeset: async (changesetId) => (await readChangeset(changesetId))?.value ?? null,
    listChangesets: async (filter: ChangesetFilter = {}) =>
      (await listRefs<AgentChangeset>(CHANGESET_RECORDS))
        .map((stored) => stored.value)
        .filter(
          (record) =>
            (!filter.repoCommonDir || record.repoCommonDir === filter.repoCommonDir) &&
            (!filter.ownerRef || record.ownerRef === filter.ownerRef) &&
            (!filter.sessionId || record.sessionId === filter.sessionId) &&
            (!filter.states?.length || filter.states.includes(record.state))
        )
        .sort((a, b) => a.createdAt - b.createdAt || (a.changesetId < b.changesetId ? -1 : 1)),
    markChangesetReady: (changesetId) =>
      updateChangeset(changesetId, (record) => transition(record, "ready")),
    recordChangesetReview: (changesetId, review: ChangesetReview) =>
      updateChangeset(changesetId, (record) => {
        requireHead(record, review.headSha)
        if (!reviewRecordable(record.state)) {
          throw refuse("illegal_transition", `illegal changeset transition ${record.state} → ready`)
        }
        return { ...record, state: stateAfterReview(review.verdict), review }
      }),
    recordChangesetCheck: (changesetId, check: ChangesetCheck) =>
      updateChangeset(changesetId, (record) => {
        requireHead(record, check.headSha)
        return {
          ...record,
          checks: [
            ...record.checks.filter((previous) => previous.profileId !== check.profileId),
            capCheckLog(check),
          ],
        }
      }),
    approveChangeset: (changesetId, headSha, approver) =>
      updateChangeset(changesetId, (record) => {
        requireHead(record, headSha)
        if (!approver.trim())
          throw refuse("invalid_input", "invalid changeset input: approver is empty")
        return { ...record, approval: { headSha, approver, approvedAt: now() } }
      }),
    recordChangesetPullRequest: unsupported("recordChangesetPullRequest"),
    recordChangesetPullRequestMerge: unsupported("recordChangesetPullRequestMerge"),
    abandonChangeset: (changesetId) =>
      updateChangeset(
        changesetId,
        (record) => transition(record, "abandoned"),
        (record) => [{ ref: record.changeRef, value: null, old: record.headSha }]
      ),
    changesetEligibility: async (changesetId): Promise<ChangesetEligibility> => {
      const gaps = changesetEligibilityGaps((await requireChangeset(changesetId)).value)
      return { eligible: gaps.length === 0, gaps }
    },
    analyzeIntegration: (changesetIds, targetRef = null) =>
      exclusive(async () => analyze(await loadChangesets(changesetIds), targetRef)),
    prepareIntegration: (input) => exclusive(() => prepareLocked(input)),
    recordIntegrationCheck: unsupported("recordIntegrationCheck"),
    publishIntegration,
    rebuildIntegration: (integrationId) =>
      exclusive(async () => {
        const { run } = await requireRun(integrationId)
        if (!integrationOperationAllowed("rebuild", run.state)) {
          throw refuse("invalid_state", `integration ${integrationId} is in state ${run.state}`)
        }
        return prepareLocked({
          changesetIds: run.items
            .filter((item) => item.outcome !== "dropped" && item.outcome !== "conflicted")
            .map((item) => item.changesetId),
          requiredChecks: run.requestedChecks,
          targetRef: run.targetRef,
          strategy: run.strategy,
          onConflict: run.onConflict,
          integrationId,
        })
      }),
    dropIntegrationItem: unsupported("dropIntegrationItem"),
    abortIntegration: (integrationId) =>
      exclusive(async () => {
        const cursor = await requireRun(integrationId)
        if (!integrationOperationAllowed("abort", cursor.run.state)) {
          throw refuse(
            "invalid_state",
            `integration ${integrationId} is in state ${cursor.run.state}`
          )
        }
        const updates = await queueIntegrating(cursor.run)
        cursor.run = { ...cursor.run, state: "aborted" }
        await removeIntegrationWorktree(cursor.run.worktreePath)
        await saveProgress(cursor, updates)
        return cursor.run
      }),
    rollbackIntegration: unsupported("rollbackIntegration"),
    getIntegration: async (integrationId) => (await readRun(integrationId))?.run ?? null,
    listIntegrations: async (filter: IntegrationRunFilter = {}) =>
      (await listRefs<IntegrationRun>(INTEGRATION_RECORDS))
        .map((stored) => stored.value)
        .filter(
          (run) =>
            (!filter.repoCommonDir || run.repoCommonDir === filter.repoCommonDir) &&
            (!filter.targetRef || run.targetRef === filter.targetRef) &&
            (!filter.states?.length || filter.states.includes(run.state))
        )
        .sort((a, b) => a.createdAt - b.createdAt || (a.integrationId < b.integrationId ? -1 : 1)),
    recoverIntegrations,
  }
}
