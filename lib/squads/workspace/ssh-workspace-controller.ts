/**
 * A Squad run in a lightweight SSH workspace (ADR-0082, 2026-12-17
 * amendment): the remote twin of `AgentTeamRegistryWorkspaceController`.
 *
 * A local Squad member works in a Registry worktree that this desktop's
 * task-workspace crate cuts from the repository. A conversation bound to a
 * folder on an SSH host has no local repository, so each member gets a Git
 * worktree on the host instead, cut through the trust-gated agent channel
 * (`lib/terminal/ssh-workspace-git.ts`; never `personExec`):
 *
 * - Worktree `<git-dir>/cognia-worktrees/<run>/<teammate>/<task>` on branch
 *   `cognia/squad/<run>/<teammate>/<task>`, cut from the run's base (its
 *   `baseRef`, else the checkout's `HEAD`). A task keeps its worktree across
 *   attempts and revisions, as a local task keeps its Bundle; the teammate in
 *   the path is the one that first opened it.
 * - Settling a turn `ready` commits what it changed on the member branch (the
 *   credential-shaped paths `isSensitiveResourcePath` names stay out) and
 *   reports the turn's changes as `ResourceChange`s, so the run's evidence
 *   carries a revision exactly as a local turn does.
 * - `reconcile` is the local one: `merge-all` goes through
 *   `integrateTeamRun` with the remote `ScmHost`
 *   (`lib/scm/remote/remote-git-host.ts`) and source-control backend, and the
 *   promotion modes create `agent/<run>/<teammate>/<task>` at a member's
 *   commit, rolling back what they made when one fails.
 * - The run's worktree directory carries an owner marker
 *   (`<run>/.cognia-owner`) naming the desktop that cut it. `cleanup` removes
 *   the run's worktrees and member branches once the run ended, with its own
 *   bounded signal (a stopped run's signal is already aborted); `prune`
 *   removes those of runs this desktop owns AND knows ended, so a run another
 *   desktop or profile drives on the same repository is never touched.
 *   Changesets keep their commits through `refs/cognia/changesets/<id>`, and
 *   promotion and integration branches are kept.
 * - Paths are the ones Git reports (the root as the machine resolves it); the
 *   channel spells a working directory under the bound root before the facade
 *   confines it, so a root reached through a symlink works end to end.
 *
 * Every failure of the channel surfaces as its typed error: an unreachable
 * host is `SshWorkspaceUnreachableError` (the run parks and waits for it), a
 * host that cannot be vouched for is `SshWorkspaceHostUnverifiedError`, and a
 * restricted folder is `LightweightSshTrustError`.
 */

import {
  createRemoteGitScmHost,
  parseNameStatus,
  type RemoteCaptureWorkspace,
  type RemoteGitScmHost,
} from "@/lib/scm/remote/remote-git-host"
import {
  createRemoteSourceControlService,
  type RemoteSourceControlService,
} from "@/lib/scm/remote/remote-source-control"
import { shellQuote, type SshWorkspaceGitChannel } from "@/lib/terminal/ssh-workspace-git"
import { isSensitiveResourcePath } from "@/lib/task-workspace/run-changes"
import type { ChangeKind, ResourceChange } from "@/lib/task-workspace/types"
import type { ReviewGitOps } from "../ledger/review-evidence"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import type { SessionSshWorkspaceBinding } from "@cognia/plugin-contract/types/execution-context"
import type { ProjectEnvironmentVersion } from "@cognia/plugin-contract/types/project-environment"
import { normalizeRemoteRoot } from "@/lib/workspace/remote-trust"

import { integrateTeamRun, type TeamIntegrationCandidate } from "./integrate-team-run"
import { sanitizePromotionSegment, type PromotionWorkspaceHandle } from "./promotion"
import type {
  AgentTeamDispatchLease,
  AgentTeamMergeAllOptions,
  AgentTeamWorkspaceController,
  AgentTeamWorkspaceReconcileOptions,
  AgentTeamWorkspaceReconcileResult,
  OpenAgentTeamWorkspaceDispatch,
} from "./registry-controller"

/** Where a run's member worktrees live, below the repository's Git directory. */
export const SSH_SQUAD_WORKTREE_DIR = "cognia-worktrees"
/** The namespace of member branches; promotion and integration branches use `agent/`. */
export const SSH_SQUAD_BRANCH_PREFIX = "cognia/squad"
/** How much of a setup script's output a failure keeps. */
export const SSH_SQUAD_SETUP_LOG_TAIL_BYTES = 65_536
/** The owner marker in a run's worktree directory (a segment never starts with a dot). */
export const SSH_SQUAD_OWNER_FILE = ".cognia-owner"
/** How long a cleanup may take; it runs after the run's own signal is gone. */
export const SSH_SQUAD_CLEANUP_TIMEOUT_MS = 120_000

/** A run's worktree directory, below `gitDir`. */
export function sshSquadRunDir(gitDir: string, runId: string): string {
  return [gitDir.replace(/\/+$/, ""), SSH_SQUAD_WORKTREE_DIR, sanitizePromotionSegment(runId)].join(
    "/"
  )
}

/** This desktop's id, which marks the worktrees its runs cut; null when it has none. */
export async function sshSquadOwnerId(): Promise<string | null> {
  const { getDeviceId } = await import("@/lib/device/device-identity")
  return getDeviceId().catch(() => null)
}

/** The run's member branch for one task. */
export function sshSquadBranch(runId: string, teammateId: string, taskKey: string): string {
  return [
    SSH_SQUAD_BRANCH_PREFIX,
    sanitizePromotionSegment(runId),
    sanitizePromotionSegment(teammateId),
    sanitizePromotionSegment(taskKey),
  ].join("/")
}

/** The run's member worktree for one task, below `gitDir`. */
export function sshSquadWorktreePath(
  gitDir: string,
  runId: string,
  teammateId: string,
  taskKey: string
): string {
  return [
    gitDir.replace(/\/+$/, ""),
    SSH_SQUAD_WORKTREE_DIR,
    sanitizePromotionSegment(runId),
    sanitizePromotionSegment(teammateId),
    sanitizePromotionSegment(taskKey),
  ].join("/")
}

/** One entry of `git worktree list --porcelain`. */
export interface RemoteWorktreeEntry {
  path: string
  head: string | null
  /** `refs/heads/...`, or null when detached. */
  branch: string | null
}

export function parseWorktreeList(stdout: string): RemoteWorktreeEntry[] {
  const entries: RemoteWorktreeEntry[] = []
  let current: RemoteWorktreeEntry | null = null
  for (const line of stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current)
      current = { path: line.slice("worktree ".length), head: null, branch: null }
    } else if (current && line.startsWith("HEAD ")) current.head = line.slice(5)
    else if (current && line.startsWith("branch ")) current.branch = line.slice(7)
  }
  if (current) entries.push(current)
  return entries
}

const MODE_TYPE_SYMLINK = 0o120000

/**
 * `git diff-tree -r -z --raw -M <from> <to>` plus `--numstat`, as the turn's
 * changes. Hashes are blob ids, so the evidence revision identifies the
 * content exactly as a local turn's does.
 */
export function parseRawChanges(
  raw: string,
  numstat: string,
  context: { runId: string; agentId: string | null; revision: number }
): ResourceChange[] {
  const counts = new Map<string, { insertions: number | null; deletions: number | null }>()
  const stats = numstat.split("\u0000")
  for (let i = 0; i < stats.length; i++) {
    const field = stats[i]
    if (!field) continue
    const [added, deleted, path] = field.split("\t")
    const count = {
      insertions: added === "-" ? null : Number(added),
      deletions: deleted === "-" ? null : Number(deleted),
    }
    if (path === "" || path === undefined) {
      // A rename: the old and new paths follow as their own fields.
      i += 2
      counts.set(stats[i] ?? "", count)
    } else counts.set(path, count)
  }
  const changes: ResourceChange[] = []
  const fields = raw.split("\u0000")
  for (let i = 0; i < fields.length; i++) {
    const header = fields[i]
    if (!header?.startsWith(":")) continue
    const [oldMode, newMode, oldSha, newSha, status] = header.slice(1).split(" ")
    const letter = status?.[0] ?? "M"
    const renamed = letter === "R" || letter === "C"
    const oldPath = renamed ? (fields[++i] ?? null) : null
    const path = fields[++i] ?? ""
    const kind: ChangeKind =
      letter === "A" ? "created" : letter === "D" ? "deleted" : renamed ? "renamed" : "modified"
    const afterMode = kind === "deleted" ? null : Number.parseInt(newMode ?? "0", 8)
    const beforeMode = kind === "created" ? null : Number.parseInt(oldMode ?? "0", 8)
    const count = counts.get(path) ?? { insertions: null, deletions: null }
    const binary = count.insertions === null && count.deletions === null && kind !== "deleted"
    changes.push({
      runId: context.runId,
      path,
      oldPath,
      kind,
      origin: "agent",
      agentId: context.agentId,
      mediaType: "application/octet-stream",
      size: 0,
      hash: kind === "deleted" ? null : (newSha ?? null),
      beforeHash: kind === "created" ? null : (oldSha ?? null),
      insertions: count.insertions,
      deletions: count.deletions,
      binary,
      resourceKind:
        ((afterMode ?? beforeMode ?? 0) & 0o170000) === MODE_TYPE_SYMLINK ? "symlink" : "file",
      beforeMode,
      afterMode,
      sensitive: isSensitiveResourcePath(path),
      revision: context.revision,
      captureClass: "source",
      contentCaptured: false,
    })
  }
  return changes
}

/** The host's OS as `ProjectEnvironmentScript.byOs` names it. */
function osOf(uname: string): "macos" | "linux" | null {
  const name = uname.trim().toLowerCase()
  if (name === "darwin") return "macos"
  if (name === "linux") return "linux"
  return null
}

/**
 * Clean up a run that ended while no lifecycle held it (a parked run that was
 * stopped, or restarted as a new run): its worktrees and member branches on
 * the host go when this desktop owns them. True when they were removed.
 */
export async function cleanupSshSquadRun(input: {
  runId: string
  binding: SessionSshWorkspaceBinding
  ownerId: string | null
  signal?: AbortSignal
  channel?: SshWorkspaceGitChannel
}): Promise<boolean> {
  const channel =
    input.channel ??
    (await import("@/lib/terminal/ssh-workspace-git")).createSshWorkspaceGit(input.binding)
  const controller = new AgentTeamSshWorkspaceController({
    runId: input.runId,
    channel,
    ownerId: input.ownerId,
  })
  return controller.cleanup(input.signal ? { signal: input.signal } : {})
}

/** A setup script that failed on the host. */
export class SshSquadSetupError extends Error {
  readonly code = "ssh_squad_setup_failed"
  readonly exitCode: number
  readonly output: string
  constructor(exitCode: number, output: string) {
    super(`the environment setup script exited with code ${exitCode} on the SSH host`)
    this.name = "SshSquadSetupError"
    this.exitCode = exitCode
    this.output = output
  }
}

/**
 * The Squad as a run in `binding` sees it: its one repository is the
 * conversation's folder on the SSH host, writable and primary (keeping the
 * primary binding's id, so dispatch and evidence name it as before). The
 * Squad's own repositories and `workingDir` name folders on this desktop and
 * are not used; readiness refuses a Squad that names more than one
 * repository, because the others have no counterpart on the host.
 */
export function sshSquadTeamView(team: AgentTeam, binding: SessionSshWorkspaceBinding): AgentTeam {
  const primary = team.config.repositories?.find((repository) => repository.role === "primary")
  const { workingDir: _local, ...config } = team.config
  return {
    ...team,
    config: {
      ...config,
      repositories: [
        {
          id: primary?.id ?? "primary",
          role: "primary",
          path: binding.remoteRoot,
          writable: true,
        },
      ],
    },
  }
}

/**
 * The app-side part of a run's frozen launch authority: the lightweight SSH
 * workspace it works in. `AgentTeamExecutionConstraints` is the plugin
 * contract's type, and the orchestration core stores the record without
 * reading it, so this one field rides beside it and is validated on every
 * read ({@link readFrozenRemoteWorkspace}).
 */
export interface SshSquadFrozenConstraints {
  remoteWorkspace?: SessionSshWorkspaceBinding
}

/**
 * The SSH workspace a run's constraints froze: the binding, `null` for a run
 * that works on this desktop, or `"invalid"` for a field that is not a binding
 * (never resumed as local: the caller parks it).
 */
export function readFrozenRemoteWorkspace(
  constraints: unknown
): SessionSshWorkspaceBinding | null | "invalid" {
  if (!constraints || typeof constraints !== "object") return null
  if (!("remoteWorkspace" in constraints)) return null
  const value = (constraints as { remoteWorkspace?: unknown }).remoteWorkspace
  if (value === undefined) return null
  if (!value || typeof value !== "object") return "invalid"
  const { kind, profileId, remoteRoot } = value as Record<string, unknown>
  if (kind !== "ssh" || typeof profileId !== "string" || !profileId.trim()) return "invalid"
  if (typeof remoteRoot !== "string" || normalizeRemoteRoot(remoteRoot) !== remoteRoot)
    return "invalid"
  return { kind: "ssh", profileId, remoteRoot }
}

/** What a member of a run in a lightweight SSH workspace cannot use. */
export type SshSquadUnsupportedCapability = "external_agent" | "member_fusion"

/**
 * Refused: the member is configured for something that cannot follow the run
 * to the SSH host. An external CLI agent runs on this desktop in a local
 * directory; a Router + Fusion member answers with a fusion run that has no
 * remote workspace.
 */
export class SshSquadMemberUnsupportedError extends Error {
  readonly code = "ssh_squad_member_unsupported"
  readonly retryable = false
  readonly capability: SshSquadUnsupportedCapability
  constructor(capability: SshSquadUnsupportedCapability) {
    super(
      capability === "external_agent"
        ? "an external agent member cannot work in a lightweight SSH workspace"
        : "a Router + Fusion member cannot work in a lightweight SSH workspace"
    )
    this.name = "SshSquadMemberUnsupportedError"
    this.capability = capability
  }
}

/** Why a run in a lightweight SSH workspace parks to wait for its host. */
export type SshSquadWaitReason =
  /** The host stopped answering: the network, the host or its SSH server is down. */
  | "ssh_host_unreachable"
  /** The host answered with a changed or unknown host key, or asks for a one-time code. */
  | "ssh_host_unverified"
  /** The folder is restricted now (its trust was revoked, or the pinned key changed). */
  | "ssh_workspace_untrusted"

export const SSH_SQUAD_WAIT_REASONS: readonly SshSquadWaitReason[] = [
  "ssh_host_unreachable",
  "ssh_host_unverified",
  "ssh_workspace_untrusted",
]

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined
}

/**
 * The wait reason a failure of a run in a lightweight SSH workspace maps to,
 * or null for a failure that is the run's own. The typed errors of the
 * channel and the facade are recognized by their codes, through an aggregate
 * (a setup failure plus its cleanup) and a cause chain.
 */
export function sshSquadWaitReason(error: unknown, depth = 0): SshSquadWaitReason | null {
  if (!error || depth > 8) return null
  const code = errorCode(error)
  if (code === "ssh_workspace_unreachable") return "ssh_host_unreachable"
  if (code === "ssh_workspace_host_unverified") return "ssh_host_unverified"
  if (code === "lightweight_ssh_workspace_untrusted") return "ssh_workspace_untrusted"
  if (error instanceof AggregateError) {
    for (const inner of error.errors) {
      const reason = sshSquadWaitReason(inner, depth + 1)
      if (reason) return reason
    }
  }
  return error instanceof Error ? sshSquadWaitReason(error.cause, depth + 1) : null
}

interface SshDispatchCandidate {
  bundleTurnId: string
  childRunId: string | null
  workspaceId: string
  key: string
  taskId: string
  teammateId: string
  teammateName: string
  executionRoot: string
  branch: string
  ok?: boolean
  output?: string
}

interface SshTaskWorktree {
  workspaceId: string
  path: string
  branch: string
  teammateId: string
}

export interface AgentTeamSshWorkspaceControllerOptions {
  runId: string
  /** The trust-gated Git channel of the conversation's folder (the repository's top folder). */
  channel: SshWorkspaceGitChannel
  /** The run's `workspaceIsolation.baseRef`; the checkout's `HEAD` when absent. */
  baseRef?: string
  /** The team run's stop: an abort cancels the command in flight on the host. */
  signal?: AbortSignal
  /**
   * This desktop's id ({@link sshSquadOwnerId}). The run's worktree directory
   * is marked with it before its first worktree, and only a run marked with
   * it is ever cleaned up or pruned from here. Without one, nothing is.
   */
  ownerId?: string | null
  /**
   * Whether this desktop has a terminal record for the exact run id in the
   * marker. `prune` removes only those runs; a run this desktop does
   * not know, or knows to be live or parked, keeps its worktrees. Without it
   * `prune` removes nothing.
   */
  isRunFinished?: (runId: string) => Promise<boolean>
  /** Test seams for the changeset records. */
  now?: () => number
  newId?: () => string
}

/**
 * Run-scoped member worktrees on the SSH host, with the same surface the
 * runtime, dispatch and the reconcile node use for a local run.
 */
export class AgentTeamSshWorkspaceController implements AgentTeamWorkspaceController {
  readonly runId: string
  readonly channel: SshWorkspaceGitChannel
  /** The changeset pipeline and queue in the remote repository. */
  readonly host: RemoteGitScmHost
  /** The source-control backend reviews and integrations read through. */
  readonly service: RemoteSourceControlService
  private readonly baseRef: string | undefined
  private readonly signal: AbortSignal | undefined
  private readonly ownerId: string | null
  private readonly isRunFinished: ((runId: string) => Promise<boolean>) | undefined
  private readonly ownerRecord: string
  private ownerCheck: Promise<void> | null = null
  private repository: Promise<{ gitDir: string; base: string; targetRef: string | null }> | null =
    null
  private readonly worktrees = new Map<string, Promise<SshTaskWorktree>>()
  private readonly byWorkspaceId = new Map<string, SshTaskWorktree>()
  private readonly attempts = new Map<string, number>()
  private readonly candidates = new Map<string, SshDispatchCandidate>()
  private turnSeq = 0

  constructor(options: AgentTeamSshWorkspaceControllerOptions) {
    this.runId = options.runId
    this.channel = options.channel
    this.baseRef = options.baseRef
    this.signal = options.signal
    this.ownerId = options.ownerId ?? null
    this.ownerRecord = JSON.stringify({
      ownerId: this.ownerId,
      runId: this.runId,
      // An anonymous controller may use its own new directory but cannot
      // prove ownership across a restart.
      ...(!this.ownerId ? { instance: globalThis.crypto.randomUUID() } : {}),
    })
    this.isRunFinished = options.isRunFinished
    this.host = createRemoteGitScmHost(options.channel, {
      workspace: (workspaceId) => this.captureWorkspace(workspaceId),
      isSensitivePath: isSensitiveResourcePath,
      ownerId: async () => this.ownerId,
      ...(options.now ? { now: options.now } : {}),
      ...(options.newId ? { newId: options.newId } : {}),
    })
    this.service = createRemoteSourceControlService(options.channel, this.host)
  }

  /** Git with the run's signal, or the one given (a cleanup's, after the run's is gone). */
  private git(
    args: readonly string[],
    options: { cwd?: string; okExitCodes?: number[] } = {},
    signal: AbortSignal | undefined = this.signal
  ) {
    return this.channel.git(args, {
      ...options,
      ...(signal ? { signal } : {}),
    })
  }

  /**
   * Only the creator of a fresh directory may write its marker. A sanitized
   * directory name alone cannot distinguish two run ids or two desktops.
   */
  private requireOwner(gitDir: string, create = false): Promise<void> {
    this.ownerCheck ??= (async () => {
      const base = shellQuote(`${gitDir}/${SSH_SQUAD_WORKTREE_DIR}`)
      const runDir = sshSquadRunDir(gitDir, this.runId)
      const dir = shellQuote(runDir)
      const marker = shellQuote(`${runDir}/${SSH_SQUAD_OWNER_FILE}`)
      const init = create
        ? `mkdir -p ${base} || exit 1; if mkdir ${dir} 2>/dev/null; then (set -C; printf '%s' ${shellQuote(this.ownerRecord)} > ${marker}) || exit 1; fi; `
        : ""
      const result = await this.channel.shell(
        `${init}[ ! -L ${dir} ] && [ -f ${marker} ] && [ ! -L ${marker} ] && cat ${marker}`,
        this.signal ? { signal: this.signal } : {}
      )
      if (result.exitCode !== 0 || result.stdout !== this.ownerRecord) {
        throw new Error(`SSH worktree ownership mismatch: ${runDir}`)
      }
    })().finally(() => {
      this.ownerCheck = null
    })
    return this.ownerCheck
  }

  /** The original run ids this desktop owns, keyed by their Git-safe directory. */
  private async ownedRuns(gitDir: string, signal?: AbortSignal): Promise<Map<string, string>> {
    const base = `${gitDir.replace(/\/+$/, "")}/${SSH_SQUAD_WORKTREE_DIR}`
    const result = await this.channel.shell(
      `for f in ${shellQuote(base)}/*/${SSH_SQUAD_OWNER_FILE}; do [ -f "$f" ] && printf '%s\\0%s\\0' "$f" "$(cat "$f")"; done; exit 0`,
      signal ? { signal } : {}
    )
    const runs = new Map<string, string>()
    const fields = result.stdout.split("\u0000")
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const path = fields[i] ?? ""
      const segment = path.slice(base.length + 1, -(SSH_SQUAD_OWNER_FILE.length + 1))
      try {
        const { ownerId, runId } = JSON.parse(fields[i + 1] ?? "")
        if (
          ownerId === this.ownerId &&
          typeof runId === "string" &&
          runId.length > 0 &&
          sanitizePromotionSegment(runId) === segment
        ) {
          runs.set(segment, runId)
        }
      } catch {
        // An unreadable marker names no owner: the run is left alone.
      }
    }
    return runs
  }

  /** The repository's Git directory, the run's base commit and its default target, read once. */
  private resolveRepository() {
    this.repository ??= (async () => {
      const gitDir = (await this.git(["rev-parse", "--absolute-git-dir"])).stdout.trim()
      const base = (
        await this.git(["rev-parse", "--verify", "-q", `${this.baseRef ?? "HEAD"}^{commit}`])
      ).stdout.trim()
      const branch = await this.git(["symbolic-ref", "-q", "HEAD"], { okExitCodes: [0, 1] })
      return {
        gitDir,
        base,
        targetRef: branch.exitCode === 0 ? branch.stdout.trim() || null : null,
      }
    })()
    this.repository.catch(() => {
      this.repository = null
    })
    return this.repository
  }

  private captureWorkspace(workspaceId: string): RemoteCaptureWorkspace | null {
    const worktree = this.byWorkspaceId.get(workspaceId)
    if (!worktree) return null
    const candidate = [...this.candidates.values()].find((c) => c.workspaceId === workspaceId)
    return {
      workspaceId,
      executionRoot: worktree.path,
      defaultTargetRef: null,
      runId: this.runId,
      taskId: candidate?.taskId ?? null,
      sessionId: this.runId,
      agentId: worktree.teammateId,
      agentKind: "agent-team",
      ownerRef: this.runId,
    }
  }

  /** The task's worktree: the one this run already has on the host, else a new one. */
  private worktreeFor(input: OpenAgentTeamWorkspaceDispatch): Promise<SshTaskWorktree> {
    const taskKey = input.workspaceKey ?? input.taskId
    let pending = this.worktrees.get(taskKey)
    if (pending) {
      return pending.then(async (worktree) => {
        await this.requireOwner((await this.resolveRepository()).gitDir)
        return worktree
      })
    }
    pending = (async () => {
      const { gitDir, base } = await this.resolveRepository()
      const listed = parseWorktreeList((await this.git(["worktree", "list", "--porcelain"])).stdout)
      const runDir = `${sshSquadRunDir(gitDir, this.runId)}/`
      await this.requireOwner(gitDir, !listed.some((entry) => entry.path.startsWith(runDir)))
      const taskSegment = `/${sanitizePromotionSegment(taskKey)}`
      // A worktree the run made before it parked (or before this desktop
      // restarted) is the task's: it persists across a disconnect.
      const existing = listed.find(
        (entry) => entry.path.startsWith(runDir) && entry.path.endsWith(taskSegment)
      )
      let path: string
      let branch: string
      let teammateId: string
      if (existing) {
        path = existing.path
        branch = existing.branch?.replace(/^refs\/heads\//, "") ?? ""
        teammateId = path.slice(runDir.length, -taskSegment.length)
        if (!branch) {
          throw new Error(`the worktree ${path} of this run is detached; it cannot be resumed`)
        }
      } else {
        path = sshSquadWorktreePath(gitDir, this.runId, input.teammateId, taskKey)
        branch = sshSquadBranch(this.runId, input.teammateId, taskKey)
        teammateId = input.teammateId
        const exists =
          (
            await this.git(["rev-parse", "-q", "--verify", `refs/heads/${branch}`], {
              okExitCodes: [0, 1],
            })
          ).exitCode === 0
        // A branch left by a worktree that crashed before it registered is
        // the task's work: check it out again rather than cut a new one.
        await this.git(
          exists
            ? ["worktree", "add", "--quiet", path, branch]
            : ["worktree", "add", "--quiet", "-b", branch, path, base]
        )
      }
      const worktree: SshTaskWorktree = {
        workspaceId: `ssh-squad:${this.runId}:${taskKey}`,
        path,
        branch,
        teammateId,
      }
      this.byWorkspaceId.set(worktree.workspaceId, worktree)
      return worktree
    })()
    this.worktrees.set(taskKey, pending)
    pending.catch(() => {
      if (this.worktrees.get(taskKey) === pending) this.worktrees.delete(taskKey)
    })
    return pending
  }

  async openDispatch(input: OpenAgentTeamWorkspaceDispatch): Promise<AgentTeamDispatchLease> {
    const worktree = await this.worktreeFor(input)
    const start = (await this.git(["rev-parse", "HEAD"], { cwd: worktree.path })).stdout.trim()
    const taskKey = input.workspaceKey ?? input.taskId
    const attemptKey = `${taskKey}:${input.teammateId}:${input.taskId}`
    const attempt = (this.attempts.get(attemptKey) ?? 0) + 1
    this.attempts.set(attemptKey, attempt)
    const bundleTurnId = `ssh-turn:${this.runId}:${taskKey}:${input.teammateId}:a${attempt}`
    this.candidates.set(bundleTurnId, {
      bundleTurnId,
      childRunId: input.childRunId ?? null,
      workspaceId: worktree.workspaceId,
      key: `primary:${taskKey}`,
      taskId: input.taskId,
      teammateId: input.teammateId,
      teammateName: input.teammateName ?? input.teammateId,
      executionRoot: worktree.path,
      branch: worktree.branch,
    })
    const revision = ++this.turnSeq
    let settled: Promise<ResourceChange[]> | null = null
    const settle = (finalState: "ready" | "failed" | "cancelled" = "ready") => {
      // A failed or cancelled turn leaves its edits uncommitted in the
      // worktree: nothing is thrown away, and a retry continues from them.
      settled ??=
        finalState === "ready"
          ? this.commitTurn(worktree, start, input, bundleTurnId, revision)
          : Promise.resolve([])
      return settled
    }
    return {
      bundleTurnId,
      primaryAlias: worktree.path,
      additionalAliases: [],
      branch: worktree.branch,
      run: { runId: bundleTurnId },
      settle,
      abort: () => settle("cancelled"),
    }
  }

  /** Commit what the turn changed on the member branch and report it. */
  private async commitTurn(
    worktree: SshTaskWorktree,
    start: string,
    input: OpenAgentTeamWorkspaceDispatch,
    bundleTurnId: string,
    revision: number
  ): Promise<ResourceChange[]> {
    const cwd = worktree.path
    await this.git(["add", "-A", "--", "."], { cwd })
    const staged = parseNameStatus(
      (await this.git(["diff", "--cached", "--name-status", "-z", "-M", "HEAD", "--"], { cwd }))
        .stdout
    )
    const sensitive = [...staged.values()].flatMap(({ path, oldPath }) => {
      const paths = oldPath ? [path, oldPath] : [path]
      return paths.some(isSensitiveResourcePath) ? paths : []
    })
    if (sensitive.length > 0) {
      // Restore both sides of a rename in the index only. Removing a tracked
      // entry instead would publish a deletion and poison subsequent captures.
      await this.git(["--literal-pathspecs", "reset", "-q", "HEAD", "--", ...sensitive], { cwd })
    }
    const pending = await this.git(["diff", "--cached", "--quiet"], { cwd, okExitCodes: [0, 1] })
    if (pending.exitCode === 1) {
      await this.git(
        [
          "commit",
          "-q",
          "--no-verify",
          "-m",
          `${input.teammateName ?? input.teammateId}: ${input.taskId}`,
        ],
        { cwd }
      )
    }
    const head = (await this.git(["rev-parse", "HEAD"], { cwd })).stdout.trim()
    if (head === start) return []
    const [raw, numstat] = await Promise.all([
      this.git(["diff-tree", "-r", "-z", "--raw", "-M", "--no-commit-id", start, head], { cwd }),
      this.git(["diff-tree", "-r", "-z", "--numstat", "-M", "--no-commit-id", start, head], {
        cwd,
      }),
    ])
    return parseRawChanges(raw.stdout, numstat.stdout, {
      runId: bundleTurnId,
      agentId: input.teammateId,
      revision,
    })
  }

  /**
   * Run the environment's setup script in a member worktree, with the
   * environment's variables. The script for the host's OS is chosen as the
   * local executor chooses it; only the tail of its output is kept.
   */
  async runSetup(profile: ProjectEnvironmentVersion, executionRoot: string): Promise<void> {
    const signal = this.signal ? { signal: this.signal } : {}
    const uname = await this.channel.shell("uname -s", { cwd: executionRoot, ...signal })
    const os = osOf(uname.stdout)
    const script = ((os ? profile.setupScript.byOs?.[os]?.trim() : "") ||
      profile.setupScript.default.trim()) as string
    if (!script) return
    const exports = Object.entries(profile.variables)
      .filter(([name]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      .map(([name, value]) => `export ${name}=${shellQuote(value)}`)
    // A private log file (`mktemp`), removed however the script ends.
    const result = await this.channel.shell(
      [
        'cognia_log=$(mktemp "${TMPDIR:-/tmp}/cognia-squad-setup.XXXXXX") || exit 125',
        `trap 'rm -f "$cognia_log"' EXIT`,
        `trap 'rm -f "$cognia_log"; exit 129' HUP INT TERM`,
        ...exports,
        `( ${script}\n) > "$cognia_log" 2>&1`,
        "cognia_ec=$?",
        `tail -c ${SSH_SQUAD_SETUP_LOG_TAIL_BYTES} "$cognia_log"`,
        "exit $cognia_ec",
      ].join("\n"),
      { cwd: executionRoot, ...signal }
    )
    if (result.exitCode !== 0) throw new SshSquadSetupError(result.exitCode, result.stdout)
  }

  /** The Git the lead's review evidence reads a member worktree through (`buildReviewEvidence`). */
  reviewGit(): ReviewGitOps {
    return {
      diffRefsFiles: (repo, base, target) => this.service.diffRevisions(repo, base, target),
      diffRefsFile: (repo, base, target, path, origPath) =>
        this.service.diffRevisionFile(repo, base, target, path, origPath),
      status: (repo) => this.service.status(repo),
      diffFile: (repo, path, staged, origPath) =>
        this.service.diffWorking(repo, path, staged, origPath),
    }
  }

  recordDispatchResult(bundleTurnId: string, result: { ok: boolean; output?: string }): void {
    const candidate = this.candidates.get(bundleTurnId)
    if (!candidate) return
    candidate.ok = result.ok
    candidate.output = result.output
  }

  recordChildResult(childRunId: string, result: { ok: boolean; output?: string }): void {
    for (const candidate of this.candidates.values()) {
      if (candidate.childRunId !== childRunId) continue
      candidate.ok = result.ok
      candidate.output = result.output
    }
  }

  /** The conversation's folder: every task forks from it. */
  getDispatchSourceRoot(taskId: string): string | undefined {
    return [...this.candidates.values()].some((candidate) => candidate.taskId === taskId)
      ? this.channel.remoteRoot
      : undefined
  }

  getDispatchExecutionRoot(taskId: string): string | undefined {
    return [...this.candidates.values()].reverse().find((candidate) => candidate.taskId === taskId)
      ?.executionRoot
  }

  async reconcile(
    options: AgentTeamWorkspaceReconcileOptions
  ): Promise<AgentTeamWorkspaceReconcileResult> {
    if (options.mode === "merge-all") {
      if (!options.mergeAll) {
        throw new Error(
          "Agent Team merge-all needs the integration queue (ADR-0227); client-side git merge is intentionally disabled"
        )
      }
      return this.mergeAll(options.mergeAll)
    }
    const all = [...this.candidates.values()]
    let selected = all
    let winnerKey: string | undefined
    if (options.mode === "select" && options.selectStrategy !== "manual") {
      if (options.selectStrategy === "judge" && options.judge) {
        winnerKey =
          (await options.judge(
            all.map(({ key, ok, output }) => ({
              key,
              ok: ok === true,
              ...(output ? { output } : {}),
            }))
          )) ?? undefined
      }
      const winner =
        all.find((candidate) => candidate.key === winnerKey) ??
        all.find((candidate) => candidate.ok === true)
      selected = winner ? [winner] : []
      winnerKey = winner?.key
    }
    const byWorkspace = new Map<string, SshDispatchCandidate>()
    for (const candidate of selected) byWorkspace.set(candidate.workspaceId, candidate)
    const handles: PromotionWorkspaceHandle[] = []
    const created: string[] = []
    try {
      for (const candidate of byWorkspace.values()) {
        const branch = `agent/${sanitizePromotionSegment(this.runId)}/${sanitizePromotionSegment(candidate.teammateName)}/${sanitizePromotionSegment(candidate.taskId)}`
        await this.git(["branch", "--no-track", branch, `refs/heads/${candidate.branch}`])
        created.push(branch)
        handles.push({
          key: candidate.key,
          logicalRootId: "primary",
          runId: this.runId,
          teammateName: candidate.teammateName,
          taskId: candidate.taskId,
          branch,
          path: candidate.executionRoot,
        })
      }
    } catch (error) {
      // All or nothing, as for a local reconcile; candidates stay for a retry.
      for (const branch of created.reverse()) {
        await this.git(["branch", "-D", branch]).catch(() => undefined)
      }
      throw error
    }
    this.candidates.clear()
    const branches = handles.map((handle) => handle.branch)
    return {
      mode: options.mode,
      branches,
      handles,
      ...(winnerKey ? { winnerKey } : {}),
      ...(branches.length === 1 ? { resultBranch: branches[0] } : {}),
      summary: `${branches.length} SSH worktree(s) promoted for ${options.mode}`,
    }
  }

  private async mergeAll(
    options: AgentTeamMergeAllOptions
  ): Promise<AgentTeamWorkspaceReconcileResult> {
    const integrationCandidates: TeamIntegrationCandidate[] = []
    const seen = new Set<string>()
    const unsuccessfulTasks = new Set<string>()
    for (const candidate of this.candidates.values()) {
      if (candidate.ok !== true) {
        unsuccessfulTasks.add(candidate.taskId)
        continue
      }
      if (seen.has(candidate.workspaceId)) continue
      seen.add(candidate.workspaceId)
      integrationCandidates.push({
        key: candidate.key,
        taskId: candidate.taskId,
        teammateName: candidate.teammateName,
        logicalRootId: "primary",
        sourceRoot: this.channel.remoteRoot,
        workspaceId: candidate.workspaceId,
      })
    }
    const integration = await integrateTeamRun(
      this.runId,
      integrationCandidates,
      options.dependencies,
      options.config,
      options.deps,
      { unsuccessfulTasks: [...unsuccessfulTasks] }
    )
    const branches = integration.roots.map((root) => root.targetRef).filter((ref) => ref.length > 0)
    const merged = integration.roots.reduce((sum, root) => sum + root.merged.length, 0)
    const waiting = integration.roots.reduce(
      (sum, root) => sum + root.awaitingApproval.length + root.changesRequested.length,
      0
    )
    return {
      mode: "merge-all",
      branches,
      handles: [],
      integration,
      ...(branches.length === 1 ? { resultBranch: branches[0] } : {}),
      summary: `${merged} changeset(s) integrated, ${waiting} awaiting review, in the SSH workspace`,
    }
  }

  /**
   * Re-enter after a disconnect or a restart: finish or release what the drop
   * interrupted in the remote queue (`recoverIntegrations`), and take back the
   * tasks the run had already completed, so `merge-all` still integrates
   * them. A completed child's worktree is found by the path its durable
   * record names; a child whose worktree is gone is left out.
   */
  async recover(
    children: ReadonlyArray<{
      id: string
      taskId: string
      teammateId: string
      status: string
      workspacePath?: string
    }>,
    teammateName: (teammateId: string) => string | undefined = () => undefined
  ): Promise<void> {
    await this.host.recoverIntegrations()
    const completed = children.filter(
      (child) => child.status === "completed" && child.workspacePath
    )
    if (completed.length === 0) return
    const listed = parseWorktreeList((await this.git(["worktree", "list", "--porcelain"])).stdout)
    const { gitDir } = await this.resolveRepository()
    const runDir = `${sshSquadRunDir(gitDir, this.runId)}/`
    const restored = listed.filter((entry) =>
      completed.some((child) => child.workspacePath === entry.path)
    )
    if (restored.length === 0) return
    if (restored.some((entry) => !entry.path.startsWith(runDir))) {
      throw new Error(`SSH worktree ownership mismatch: ${runDir}`)
    }
    await this.requireOwner(gitDir)
    for (const child of completed) {
      const entry = restored.find((candidate) => candidate.path === child.workspacePath)
      const branch = entry?.branch?.replace(/^refs\/heads\//, "")
      if (!entry || !branch) continue
      const taskKey = child.taskId
      const worktree: SshTaskWorktree = {
        workspaceId: `ssh-squad:${this.runId}:${taskKey}`,
        path: entry.path,
        branch,
        teammateId: child.teammateId,
      }
      this.byWorkspaceId.set(worktree.workspaceId, worktree)
      this.worktrees.set(taskKey, Promise.resolve(worktree))
      const bundleTurnId = `ssh-turn:${this.runId}:${taskKey}:${child.teammateId}:restored`
      this.candidates.set(bundleTurnId, {
        bundleTurnId,
        childRunId: child.id,
        workspaceId: worktree.workspaceId,
        key: `primary:${taskKey}`,
        taskId: child.taskId,
        teammateId: child.teammateId,
        teammateName: teammateName(child.teammateId) ?? child.teammateId,
        executionRoot: entry.path,
        branch,
        ok: true,
      })
    }
  }

  /** Remove a run's worktrees, member branches and owner marker. */
  private async removeRun(
    runSegment: string,
    listed: RemoteWorktreeEntry[],
    gitDir: string,
    signal: AbortSignal | undefined
  ) {
    const runDir = `${gitDir.replace(/\/+$/, "")}/${SSH_SQUAD_WORKTREE_DIR}/${runSegment}`
    for (const entry of listed) {
      if (!entry.path.startsWith(`${runDir}/`)) continue
      await this.git(["worktree", "remove", "--force", entry.path], {}, signal)
    }
    const branches = await this.git(
      [
        "for-each-ref",
        "--format=%(refname)",
        `refs/heads/${SSH_SQUAD_BRANCH_PREFIX}/${runSegment}/`,
      ],
      {},
      signal
    )
    for (const ref of branches.stdout.split("\n").filter(Boolean)) {
      await this.git(["branch", "-D", ref.replace(/^refs\/heads\//, "")], {}, signal)
    }
    // The marker goes last: a run interrupted mid-removal keeps its owner.
    await this.channel.shell(
      `rm -f ${shellQuote(`${runDir}/${SSH_SQUAD_OWNER_FILE}`)}; for d in ${shellQuote(runDir)}/*/; do rmdir "$d" 2>/dev/null; done; rmdir ${shellQuote(runDir)} 2>/dev/null; exit 0`,
      signal ? { signal } : {}
    )
  }

  /**
   * After the run ended: its worktrees go, and so do its member branches,
   * when this desktop owns them. Runs with `signal` (bounded by the caller),
   * never the run's own, which a stop, the deadline or the budget already
   * aborted. True when the run's worktrees were removed.
   */
  async cleanup(options: { signal?: AbortSignal } = {}): Promise<boolean> {
    const { signal } = options
    if (!this.ownerId) return false
    const gitDir = (await this.git(["rev-parse", "--absolute-git-dir"], {}, signal)).stdout.trim()
    const segment = sanitizePromotionSegment(this.runId)
    if ((await this.ownedRuns(gitDir, signal)).get(segment) !== this.runId) return false
    const listed = parseWorktreeList(
      (await this.git(["worktree", "list", "--porcelain"], {}, signal)).stdout
    )
    await this.removeRun(segment, listed, gitDir, signal)
    await this.git(["worktree", "prune"], {}, signal)
    this.worktrees.clear()
    this.byWorkspaceId.clear()
    return true
  }

  /**
   * The worktrees of runs that ended without cleaning up (this desktop or the
   * connection died), and their member branches: only runs this desktop
   * marked as its own AND knows ended. A run another desktop or profile
   * drives, one with no readable marker, or one this desktop does not know
   * to be finished keeps everything.
   */
  async prune(): Promise<string[]> {
    if (!this.isRunFinished || !this.ownerId) return []
    const { gitDir } = await this.resolveRepository()
    const listed = parseWorktreeList((await this.git(["worktree", "list", "--porcelain"])).stdout)
    const runs = await this.ownedRuns(gitDir, this.signal)
    const own = sanitizePromotionSegment(this.runId)
    const pruned: string[] = []
    for (const [run, runId] of runs) {
      if (run === own || run === "integration") continue
      if (!(await this.isRunFinished(runId))) continue
      await this.removeRun(run, listed, gitDir, this.signal)
      pruned.push(run)
    }
    if (pruned.length > 0) await this.git(["worktree", "prune"])
    return pruned
  }
}
