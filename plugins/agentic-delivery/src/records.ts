/**
 * Delivery records, in the plugin's own tables (ADR-0264 §1).
 *
 * `ctx.dexie` namespaces every table to `agentic-delivery:<name>`, so nothing
 * here is reachable from the host schema or another plugin. These rows are
 * the plugin's view of a delivery: its stage, what it waits on and the
 * evidence it gathered. Everything that must hold without the plugin (the
 * root, its obligation, the decisions, the changeset, the issue's hold) lives
 * in the host and is only referenced here by id.
 */
import type { PluginContext, PluginDexieAPI, PluginDeliveryDecision } from "@cognia/plugin-sdk"
import type { IssueStatus } from "@cognia/plugin-sdk/api/issues"

import type { DeliveryProfile } from "./config"
import type { DecisionKind, DeliveryStage } from "./template"

export const DELIVERIES_TABLE = "deliveries"
export const DELIVERY_EVENTS_TABLE = "deliveryEvents"

/** `plugin.json`'s `dexie.tables`, kept here so the manifest and the store agree. */
export const DEXIE_TABLES = [
  { name: DELIVERIES_TABLE, schema: "&id, issueId, rootId, status, updatedAt" },
  { name: DELIVERY_EVENTS_TABLE, schema: "&id, deliveryId, at" },
] as const

export type DeliveryEngine = "agent-task" | "agent-team"

export type DeliveryStatus = "active" | "waiting" | "completed" | "stopped" | "rejected" | "failed"

export const TERMINAL_DELIVERY_STATUSES: readonly DeliveryStatus[] = [
  "completed",
  "stopped",
  "rejected",
  "failed",
]

export function isTerminalDelivery(delivery: Pick<Delivery, "status">): boolean {
  return TERMINAL_DELIVERY_STATUSES.includes(delivery.status)
}

/** What a waiting delivery waits on; the watch wakes it when that changes. */
export type DeliveryWait =
  | { kind: "decision"; decisionKind: DecisionKind; requestKey: string; since: number }
  | { kind: "run"; issueRunId: string; since: number }
  /** The root is paused, or the issue already has another run going. */
  /** `settling`: closing the root's obligation kept racing; the watch tries again. */
  | { kind: "control"; reason: "paused" | "run-active" | "team-busy" | "settling"; since: number }
  | { kind: "project-paused"; issueProjectId: string; since: number }
  /** The outbound policy holds the publish, or GitHub reported another head: publish again. */
  | { kind: "publish-retry"; reason: "held" | "head_mismatch"; since: number }
  /** Profile `merged`: accepted, a person merges the pull request. */
  | { kind: "merge"; changesetId: string; since: number }

/** A wait as a stage names it; the store stamps `since`. */
export type DeliveryWaitInput = DeliveryWait extends infer Wait
  ? Wait extends DeliveryWait
    ? Omit<Wait, "since">
    : never
  : never

export type DeliveryNoteSource = "clarification" | "plan" | "acceptance" | "recovery" | "verify"

/** Text a person (or a failed check) gave the next attempt. */
export interface DeliveryNote {
  source: DeliveryNoteSource
  text: string
  at: number
}

export type DeliveryCleanupStep =
  | "cancel-run"
  | "restore-issue-status"
  | "release-hold"
  | "stop-root"
  | "abandon-changeset"
  | "release-workspace"

export interface DeliveryTargetRoot {
  rootId: string
  path: string
  label?: string
  explicit: boolean
}

export interface DeliveryPlan {
  revision: number
  digest: string
  /**
   * Digest of the execution-affecting issue/project/target-root inputs this
   * plan was drafted for (`planInputDigest`). A plan is approved and run only
   * while the live inputs still have it; a plan without one is stale.
   */
  inputDigest: string
  summary: string
  steps: string[]
  risks: string[]
  draftedAt: number
  approvedAt?: number
  /** A person sent it back with notes: the next revision is drafted. */
  sentBackAt?: number
}

export type DeliveryOutcomeKind = "completed" | "stopped" | "rejected" | "failed"

export interface Delivery {
  id: string
  issueId: string
  issueIdentifier: string
  issueTitle: string
  /** The Workspace the issue belongs to. */
  projectId: string
  /** The IssueProject (delivery container) whose bound repository/root is targeted. */
  issueProjectId?: string
  /** Resolved repository root within the Workspace for this delivery's worktree. */
  targetRoot?: DeliveryTargetRoot
  /** 1 for an issue's first delivery; a reopened issue starts the next. */
  cycle: number
  template: "coding"
  templateRevision: number
  profile: DeliveryProfile
  /** Chosen at readiness from the issue's assignee. */
  engine?: DeliveryEngine
  installationId: string
  rootId: string
  branch: string
  stage: DeliveryStage
  status: DeliveryStatus
  wait?: DeliveryWait
  /** Engine attempts started. */
  attempt: number
  /** Automatic reworks taken (verification feedback). */
  reworks: number
  /** Captures taken: names each capture step, so a recapture is a new step. */
  captures: number
  /** Per decision kind, how many were asked: the next request key's counter. */
  asked: Partial<Record<DecisionKind, number>>
  notes: DeliveryNote[]
  plan?: DeliveryPlan
  workspace?: {
    bundleId: string
    workspaceId: string
    branch: string | null
    /** Confirmed mounted WorkspaceRoot.id checked out by this bundle. */
    sourceRootId?: string
    /** Digest of Project repository bindings when the bundle was acquired. */
    repoBindingsDigest?: string
  }
  issueRun?: { id: string; requestKey: string; attempt: number }
  changeset?: { id: string; headSha: string; state: string }
  /** The head a person must approve before it is published (the review asked for it). */
  publishApproval?: { headSha: string; decisionId?: string }
  pullRequest?: { url: string; number: number; headSha: string; repository: string }
  acceptance?: { decisionId: string; headSha: string; at: number }
  receipt?: { kind: string; ref: string }
  /**
   * Issue status immediately before `complete` moved it to `done`, kept until
   * the obligation closes so a Stop or rival close before settlement can
   * restore the issue instead of leaving it Done under a stopped delivery.
   */
  statusBeforeDone?: IssueStatus
  /** The run advancing it now; a second run leaves it alone while this one lives. */
  lease?: { runId: string; at: number }
  outcome?: { kind: DeliveryOutcomeKind; reason: string; at: number }
  /**
   * Cleanup steps that failed when the delivery ended (e.g. releasing its
   * completion hold or worktree). Kept on the terminal row so watch, manual
   * advance, and new starts retry them scoped to this delivery's root until
   * every resource is released.
   */
  pendingCleanup?: DeliveryCleanupStep[]
  /** Issue status to restore if `restore-issue-status` remains in `pendingCleanup`. */
  cleanupRestoreStatus?: IssueStatus
  createdAt: number
  updatedAt: number
  endedAt?: number
}

export function needsDeliveryCleanup(delivery: Pick<Delivery, "pendingCleanup">): boolean {
  return Boolean(delivery.pendingCleanup && delivery.pendingCleanup.length > 0)
}

export type DeliveryEventDetail = Record<string, string | number | boolean>

export interface DeliveryEvent {
  /** `<deliveryId>:<kind>:<key>`: the same fact recorded twice is one row. */
  id: string
  deliveryId: string
  at: number
  stage: DeliveryStage
  kind: string
  detail?: DeliveryEventDetail
}

/** The slice of a Dexie table the store uses; a Map stands in for it in tests. */
export interface RowTable<T> {
  get(id: string): Promise<T | undefined>
  put(row: T): Promise<unknown>
  toArray(): Promise<T[]>
  where(index: string): { equals(value: string): { toArray(): Promise<T[]> } }
}

export interface DeliveryStore {
  get(id: string): Promise<Delivery | undefined>
  put(delivery: Delivery): Promise<void>
  list(): Promise<Delivery[]>
  forIssue(issueId: string): Promise<Delivery[]>
  forRoot(rootId: string): Promise<Delivery | undefined>
  events(deliveryId: string): Promise<DeliveryEvent[]>
  record(event: DeliveryEvent): Promise<void>
}

export function createDeliveryStore(tables: {
  deliveries: RowTable<Delivery>
  events: RowTable<DeliveryEvent>
}): DeliveryStore {
  return {
    get: (id) => tables.deliveries.get(id),
    put: async (delivery) => {
      await tables.deliveries.put(delivery)
    },
    list: async () =>
      (await tables.deliveries.toArray()).sort(
        (left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id)
      ),
    forIssue: async (issueId) =>
      (await tables.deliveries.where("issueId").equals(issueId).toArray()).sort(
        (left, right) => left.cycle - right.cycle
      ),
    forRoot: async (rootId) =>
      (await tables.deliveries.where("rootId").equals(rootId).toArray())[0],
    events: async (deliveryId) =>
      (await tables.events.where("deliveryId").equals(deliveryId).toArray()).sort(
        (left, right) => left.at - right.at || left.id.localeCompare(right.id)
      ),
    record: async (event) => {
      // The first recording of a fact keeps its time: a replayed run must not
      // move it on the timeline.
      if (await tables.events.get(event.id)) return
      await tables.events.put(event)
    },
  }
}

/** The store over the plugin's namespaced tables. */
export function deliveryStoreOf(dexie: PluginDexieAPI | undefined): DeliveryStore {
  if (!dexie) throw new Error("The delivery tables are not declared in this plugin's manifest")
  return createDeliveryStore({
    deliveries: dexie.table<Delivery, string>(DELIVERIES_TABLE) as unknown as RowTable<Delivery>,
    events: dexie.table<DeliveryEvent, string>(
      DELIVERY_EVENTS_TABLE
    ) as unknown as RowTable<DeliveryEvent>,
  })
}

/** A delivery decision's answer, as a stage reads it. */
export type DecisionAnswer =
  | { outcome: "approve"; decision: PluginDeliveryDecision }
  | { outcome: "revise"; text: string; decision: PluginDeliveryDecision }
  | { outcome: "reject"; decision: PluginDeliveryDecision }
  /** A newer question about the same subject retired it. */
  | { outcome: "superseded"; decision: PluginDeliveryDecision }

/** Read a settled decision; `null` while it is pending. */
export function answerOf(decision: PluginDeliveryDecision): DecisionAnswer | null {
  if (decision.status === "pending") return null
  if (decision.status === "expired") return { outcome: "superseded", decision }
  const answer = decision.outcome
  if (decision.status === "approved" || answer?.outcome === "approve") {
    return { outcome: "approve", decision }
  }
  if (answer?.outcome === "revise") {
    return { outcome: "revise", text: answer.text?.trim() ?? "", decision }
  }
  return { outcome: "reject", decision }
}

/**
 * The question the Host asked again after a new opinion voided an acceptance
 * whose head had not moved (ADR-0264 §4).
 */
export interface DecisionRenewal {
  decisionId: string
  status: PluginDeliveryDecision["status"]
  outcome?: { outcome: "approve" | "revise" | "reject"; text?: string }
}

/** Absent while the acceptance stands, and on a Host that does not renew one. */
export async function acceptanceRenewal(
  ctx: Pick<PluginContext, "deliveryDecisions">,
  delivery: Pick<Delivery, "rootId" | "acceptance">
): Promise<DecisionRenewal | undefined> {
  if (!delivery.acceptance) return undefined
  const decisions = await ctx.deliveryDecisions.list(delivery.rootId)
  const accepted = decisions.find((entry) => entry.id === delivery.acceptance!.decisionId)
  // The kit this plugin builds with may be older than the Host that sets it.
  return (accepted as { renewal?: DecisionRenewal } | undefined)?.renewal
}
