/**
 * The plugin contract's share of `lib/plugin/api/execution-roots-api.ts`,
 * which re-exports these: `ctx.executionRoots` (ADR-0264 §3, §5, §7).
 *
 * An execution root is the run a piece of long-lived work hangs under: its
 * engine runs are its children, a person stops or pauses it in one place,
 * and its completion obligation keeps it open until the receipt that
 * discharges it is recorded. A plugin reads and drives only the roots it
 * created, each under a key of its own.
 */
import type { ExecutionRunStatus } from "../../../types/execution/run"

/** A root as a plugin sees it. */
export interface PluginExecutionRoot {
  /** The execution run id. Engine runs started under it name it as their parent. */
  id: string
  /** The plugin's own key for it. */
  key: string
  title: string
  /**
   * `running` while work may proceed. `paused` / `waiting` / `recovery_required`
   * when a person or the Host holds it; terminal once it settled.
   */
  status: ExecutionRunStatus
  /** Compare-and-set token: pass it as `expectedRevision` to `closeObligation`. */
  revision: number
  projectId?: string
  startedAt: number
  endedAt?: number
  completionObligation?: {
    profile: string
    openedAt: number
    /** The receipt that discharged it. */
    closed?: { kind: string; ref: string; at: number }
  }
}

export interface PluginExecutionRootCreateInput {
  /** The plugin's idempotency key: the same key answers the same root. */
  key: string
  title: string
  /** The Workspace the work belongs to. */
  projectId?: string
  /**
   * Keep the root open after its children complete until `closeObligation`
   * records a receipt ("merged", "accepted", in the plugin's own vocabulary).
   */
  completionObligation?: { profile: string }
}

export interface PluginExecutionRootCreateResult {
  root: PluginExecutionRoot
  /** False when the key already named a root. */
  created: boolean
}

export interface PluginExecutionRootCloseInput {
  rootId: string
  /** What discharged the obligation, as the Host recorded it (a merge receipt, an acceptance). */
  receipt: { kind: string; ref: string }
  /** The root's `revision` the decision to close was made on. */
  expectedRevision: number
  /**
   * When discharging a changeset-bound receipt (`delivery-acceptance` or
   * `pull-request-merge`), the Host re-verifies the changeset (and published
   * PR) still matches this head SHA before closing the obligation.
   */
  expectedHeadSha?: string
  /** Optional changeset id when closing a `pull-request-merge` receipt. */
  changesetId?: string
}

export type PluginExecutionRootCloseResult =
  /** Closed; `settled` when nothing still worked under it and it completed. */
  | { outcome: "closed"; settled: boolean }
  /** Already closed; `receipt` is the one that closed it. */
  | { outcome: "already-closed"; receipt: { kind: string; ref: string } }
  /** The root moved past `expectedRevision`: read it again and decide again. */
  | { outcome: "stale"; currentRevision: number }
  /** The receipt's changeset/PR head moved past what was accepted, or the decision is no longer valid. */
  | { outcome: "receipt-stale"; reason: string }
  | { outcome: "no-obligation" | "settled" }

export interface PluginExecutionRootStopResult {
  /** The root itself accepted the stop. */
  stopped: boolean
  reason?: "terminal" | "unsupported" | "source_rejected"
  /** Live runs under it a stop reached. */
  descendantsStopped: number
}

/** Where a root's isolated workspace comes from (ADR-0264 §5). */
export interface PluginExecutionRootWorkspaceInput {
  rootId: string
  /** The Workspace whose mounted root is checked out. */
  projectId: string
  /**
   * Optional explicit mounted `WorkspaceRoot.id` within `projectId`. When
   * omitted, `issueProjectId` (if supplied) resolves the Project's bound
   * repository/directory root before falling back to the Workspace primary root.
   */
  workspaceRootId?: string
  /**
   * Optional `IssueProject.id` whose bound `workspace-root` or `github-repo`
   * resources select (and validate) the target checkout root.
   */
  issueProjectId?: string
  /** The branch the worktree is created on; engine runs land their work there. */
  branch: string
  /** Where the branch starts. Default: the resolved root's working state. */
  base?: { kind: "workingState" } | { kind: "gitRef"; gitRef: string } | { kind: "remoteDefault" }
}

/** A root's isolated workspace: one Git worktree on its branch, on this Host. */
export interface PluginExecutionRootWorkspace {
  /** Pass to `ctx.issues.startRun` as `workspace.bundleId`. */
  bundleId: string
  /** The worktree's workspace id: what `ctx.changesets.capture` captures. */
  workspaceId: string
  /** The branch the Host created its worktree on; null for a detached one, or once it ended. */
  branch: string | null
  /** `active` while it can take work. */
  state: string
  /** The mounted `WorkspaceRoot.id` that was checked out, when known. */
  sourceRootId?: string
}

export interface PluginExecutionRootsAPI {
  /** Create a root, or answer the one this key already names. */
  create(input: PluginExecutionRootCreateInput): Promise<PluginExecutionRootCreateResult>
  /** `null` for an id that is not one of this plugin's roots. */
  get(rootId: string): Promise<PluginExecutionRoot | null>
  /** This plugin's roots, newest first. */
  list(options?: { activeOnly?: boolean }): Promise<PluginExecutionRoot[]>
  /** Record the receipt that discharges the root's completion obligation. */
  closeObligation(input: PluginExecutionRootCloseInput): Promise<PluginExecutionRootCloseResult>
  /** Stop the root and every live run under it. */
  stop(rootId: string): Promise<PluginExecutionRootStopResult>
  /** The root's workspace, acquired once; later calls answer the same one. */
  acquireWorkspace(input: PluginExecutionRootWorkspaceInput): Promise<PluginExecutionRootWorkspace>
  /** Archive the root's workspace once nothing needs it. True when there was one. */
  releaseWorkspace(rootId: string): Promise<boolean>
}
