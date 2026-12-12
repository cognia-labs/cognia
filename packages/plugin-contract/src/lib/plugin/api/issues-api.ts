/**
 * The plugin contract's share of `lib/plugin/api/issues-api.ts`, which re-exports these.
 */
import type { CreateIssueRequest, IssueQuery, IssueWire } from "../../issues/service"
import type {
  IssueActor,
  IssueEvent,
  IssueEventKind,
  IssueProject,
  IssueRunArtifact,
  IssueRunStatus,
  IssueTriageState,
} from "../../../types/issues/index"
import type { IssueBulkOutcome } from "../../issues/bulk-actions"
import type { IssueEventListener } from "../../issues/event-bus"
import type { PluginIssueSyncProvider } from "../../issues/sync/types"

export type PluginIssueCreateInput = Omit<CreateIssueRequest, "by" | "origin">

export type PluginIssueQuery = IssueQuery

export interface PluginIssueUpdatePatch {
  title?: string
  description?: string
  status?: string
  priority?: string
  /** `null` clears. */
  dueDate?: number | null
  estimate?: number | null
  cycleId?: string | null
  /** Sub-issue stage, 1 to `ISSUE_STAGE_MAX`. `null` unstages. */
  stage?: number | null
  /** `"pending"` sends it into triage, `null` accepts it out. */
  triage?: IssueTriageState | null
}

export interface PluginIssueEventOptions {
  kinds?: readonly IssueEventKind[]
  issueId?: string
}

/** The engines a plugin may start on an issue (ADR-0264 §7). */
export type PluginIssueRunEngine = "agent-task" | "agent-team"

/**
 * Why the Host refused to start a run: the tracker's own reasons, the same
 * ones the Run dialog explains (`issues.run.refusal.<reason>`).
 */
export type PluginIssueRunRefusalReason =
  | "assignee-kind-mismatch"
  | "assignee-not-found"
  | "team-busy"
  | "no-github-ref"
  | "no-github-repo"
  | "desktop-only"
  | "no-github-account"
  | "run-active"
  | "issue-finished"
  | "blocked"
  /** The issue waits in triage: a plugin's start is derived, never named by a person. */
  | "issue-in-triage"
  /** The issue's project is paused; a derived start waits until it is resumed. */
  | "project-paused"
  /** The issue's project is completed or canceled. */
  | "project-closed"
  | "adapter-missing"
  | "run-tree-unsupported"
  | "parent-run-unavailable"
  | "workspace-unavailable"
  | "workspace-not-clean"
  | "workspace-detached"
  | "multi-repository"
  | "team-cannot-write"

/** An issue's run as a plugin sees it. */
export interface PluginIssueRun {
  id: string
  issueId: string
  /** The engine that runs it (`agent-task`, `agent-team`, `github-loop`, …). */
  engine: string
  status: IssueRunStatus
  startedAt: number
  updatedAt: number
  endedAt?: number
  /** Short outcome text from the engine. */
  summary?: string
  error?: string
  artifacts: IssueRunArtifact[]
  /** The execution run it was started under: a delivery's root. */
  parentRunId?: string
  /** The execution run of the engine work, once it started. */
  executionRunId?: string
  /** The plugin's own key, on the runs this plugin started. */
  requestKey?: string
}

export interface PluginIssueStartRunInput {
  engine: PluginIssueRunEngine
  /**
   * The plugin's idempotency key: a start with a key that already started a
   * run on this issue answers that run, whatever state it reached.
   */
  requestKey: string
  /**
   * One of this plugin's execution roots (`ctx.executionRoots`), or the run
   * the plugin was invoked under. The engine work runs as its child.
   */
  parentRunId?: string
  /** The root's workspace (`ctx.executionRoots.acquireWorkspace`). Needs that root as `parentRunId`. */
  workspace?: { bundleId: string }
  /** Text appended to what the engine receives. */
  brief?: string
}

export type PluginIssueStartRunResult =
  /** `created` is false when `requestKey` already named this run. */
  | { started: true; run: PluginIssueRun; created: boolean }
  | { started: false; reason: PluginIssueRunRefusalReason; detail?: string }

export interface PluginIssueCompletionHoldInput {
  /** One of this plugin's execution roots. */
  rootId: string
  /** The completion profile the root must satisfy, e.g. `merged`. */
  profile: string
}

export interface PluginIssueAcceptCompletionInput {
  /** The plugin's execution root that holds the issue. */
  rootId: string
  /**
   * An acceptance decision a person approved on that root
   * (`ctx.deliveryDecisions`): the recorded decision is the receipt.
   */
  decisionId: string
}

export type PluginIssueAcceptCompletionResult =
  /** The hold is satisfied; `at` is when, also on a repeat. */
  | { outcome: "accepted"; at: number }
  | {
      outcome: "refused"
      /**
       * `not_accepted`: the id names no approved acceptance decision on the
       * root. `no_hold`: the root does not hold the issue's completion.
       */
      reason: "not_accepted" | "no_hold"
    }

export interface PluginIssuesAPI {
  /** By row id or printed identifier (`MERC-12`). `null` when nothing matches. */
  get(ref: string): Promise<IssueWire | null>
  list(query?: PluginIssueQuery): Promise<IssueWire[]>
  /** The trail, newest first. */
  listEvents(ref: string, limit?: number): Promise<IssueEvent[]>
  /** An issue's project (its delivery container) by row id or key (`MERC`). `null` when nothing matches. */
  getProject(ref: string): Promise<IssueProject | null>
  create(input: PluginIssueCreateInput): Promise<IssueWire>
  /** Each given field becomes one board action. The outcome counts them. */
  update(ref: string, patch: PluginIssueUpdatePatch): Promise<IssueBulkOutcome>
  assign(ref: string, assignee: IssueActor | null): Promise<IssueBulkOutcome>
  comment(ref: string, body: string): Promise<IssueBulkOutcome>
  /** Label NAMES. Adds create missing labels, removes never do. */
  label(
    ref: string,
    change: { add?: readonly string[]; remove?: readonly string[] }
  ): Promise<IssueBulkOutcome>
  /** Subscribe to committed trail entries. Returns the disposer. */
  onEvent(handler: IssueEventListener, options?: PluginIssueEventOptions): () => void
  /** Declared in manifest.issueSyncProviders; Host namespaces its id and owns binding resolution. */
  registerSyncProvider(provider: PluginIssueSyncProvider): () => void
  /**
   * Start an engine on the issue, as this plugin, at most once per
   * `requestKey`. A refusal is a result, never a throw.
   */
  startRun(ref: string, input: PluginIssueStartRunInput): Promise<PluginIssueStartRunResult>
  /** `null` for an unknown run id. */
  getRun(runId: string): Promise<PluginIssueRun | null>
  /** The issue's runs, newest first. */
  listRuns(ref: string, options?: { activeOnly?: boolean }): Promise<PluginIssueRun[]>
  /**
   * Cancel a run this plugin started. The settled run, or `null` when it had
   * already ended. A run whose engine has not accepted it yet comes back still
   * `queued` or `running`: the Host stops what the engine accepts and settles
   * the run then, holding the issue's run lock until it does.
   */
  cancelRun(runId: string): Promise<PluginIssueRun | null>
  /**
   * Keep the issue from being completed by anyone but a person until a
   * deliverable of a run started under the root is accepted. `hold-exists`
   * when another root holds it.
   */
  holdCompletion(
    ref: string,
    input: PluginIssueCompletionHoldInput
  ): Promise<"held" | "hold-exists">
  /** End the root's hold early (the delivery stopped). True when there was one. */
  releaseCompletion(ref: string, rootId: string): Promise<boolean>
  /**
   * Satisfy the root's hold with the acceptance a person recorded, so the
   * issue can be completed by automation afterwards. The trail records the
   * acceptance with the person who decided it.
   */
  acceptCompletion(
    ref: string,
    input: PluginIssueAcceptCompletionInput
  ): Promise<PluginIssueAcceptCompletionResult>
}
