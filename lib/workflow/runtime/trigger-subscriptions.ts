/**
 * Trigger subscription cache — keeps an in-memory index of every PUBLISHED
 * workflow's TS-hook trigger nodes so callers along the chat-send,
 * inbound-bus, terminal-command, and goal-completion paths can route to
 * matching workflows in a single map lookup instead of scanning Dexie on every
 * event.
 *
 * The index is built from the ACTIVE production deployments of the current
 * account and the immutable version each one points at — the same artifact
 * `executeDeployedWorkflow` admits. It used to be built from the `workflows`
 * draft rows, so saving a draft (without publishing) changed which events
 * matched while admission still ran the published version: the old filter
 * stopped firing and the new one started the old graph. A Dexie `liveQuery`
 * over `workflowDeployments` + `workflowVersions` rebuilds the index on every
 * publish, unpublish and rollback. `WorkflowRuntimeProvider` (and the brain's
 * workflow runtime) call `initTriggerSubscriptions()` once on boot;
 * `disposeTriggerSubscriptions()` unwinds the subscription.
 *
 * An index that is not loaded answers like one nobody subscribed to. A caller
 * that settles a stored record from "no match" must therefore await
 * `ensureTriggerSubscriptions()` first and keep the record when it rejects.
 *
 * The cache is intentionally only used for triggers that ride existing TS
 * hooks. `trigger.cron` and webhook triggers go through the Rust router, so
 * they don't need this lookup table.
 */

import Dexie, { type Subscription } from "dexie"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { getDb } from "@/lib/db/schema"
import type {
  VisualWorkflow,
  WorkflowNodeKind,
} from "@cognia/plugin-contract/types/workflow/visual"
import { loggers } from "@cognia/logging"

const log = loggers.scheduler

export interface SubscribedTrigger {
  workflowId: string
  nodeId: string
  params: Record<string, unknown>
}

/** One trigger node, the same across versions of its workflow. */
export function triggerKey({
  workflowId,
  nodeId,
}: Pick<SubscribedTrigger, "workflowId" | "nodeId">): string {
  return `${workflowId}:${nodeId}`
}

/** Kinds we actually index — cron/webhook triggers go through the Rust router. */
const INDEXED_KINDS: readonly WorkflowNodeKind[] = [
  "trigger.connector.inbound",
  "trigger.connector.system",
  "trigger.chat.message",
  "trigger.goal.completed",
  "trigger.terminal.command",
  "trigger.team",
  "trigger.desktop.event",
  "trigger.issue.event",
  "trigger.workflow.completed",
  "trigger.integration.event",
  "trigger.plan.event",
  "trigger.scheduler.taskCompleted",
  "trigger.capture.item",
  "trigger.memory.written",
]

/**
 * `idle`: nothing follows the published workflows (before boot, after dispose).
 * `loading`: the live query has not answered yet.
 * `failed`: its last read failed, so what the index holds may be out of date.
 * `ready`: the index is what the live query last read.
 */
export type TriggerSubscriptionStatus = "idle" | "loading" | "failed" | "ready"

interface SubscriptionState {
  status: TriggerSubscriptionStatus
  byKind: Map<WorkflowNodeKind, SubscribedTrigger[]>
  subscription?: Subscription
  /** One read shared by every caller waiting for an index that is not ready. */
  reading?: Promise<void>
  retryTimer?: ReturnType<typeof setTimeout>
  retryDelayMs: number
}

const FIRST_RETRY_MS = 1_000
const MAX_RETRY_MS = 30_000

const state: SubscriptionState = {
  status: "idle",
  byKind: new Map(),
  retryDelayMs: FIRST_RETRY_MS,
}

const changeListeners = new Set<() => void>()

/** One published definition the index is built from. */
export interface DeployedTriggerDefinition {
  workflowId: string
  /** The immutable version's definition — what admission will execute. */
  definition: Pick<VisualWorkflow, "nodes" | "isTemplate" | "isBuiltIn"> &
    Partial<Pick<VisualWorkflow, "name">>
}

function rebuildIndex(rows: readonly DeployedTriggerDefinition[]): void {
  const next = new Map<WorkflowNodeKind, SubscribedTrigger[]>()
  for (const kind of INDEXED_KINDS) next.set(kind, [])
  for (const { workflowId, definition } of rows) {
    if (definition.isTemplate || definition.isBuiltIn) continue
    for (const node of definition.nodes) {
      if (node.data.disabled || !INDEXED_KINDS.includes(node.type)) continue
      const params = (node.data?.params ?? {}) as Record<string, unknown>
      next.get(node.type)!.push({
        workflowId,
        nodeId: node.id,
        params,
      })
    }
  }
  state.byKind = next
  for (const listener of changeListeners) {
    try {
      listener()
    } catch (err) {
      log.warn("trigger-subscriptions: change listener failed", { error: messageOf(err) })
    }
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Hear every rebuild of the index. Returns the disposer. */
export function onTriggerSubscriptionsChange(listener: () => void): () => void {
  changeListeners.add(listener)
  return () => {
    changeListeners.delete(listener)
  }
}

/** Every published trigger node of a kind. */
export function listSubscribedTriggers(kind: WorkflowNodeKind): readonly SubscribedTrigger[] {
  return state.byKind.get(kind) ?? []
}

/**
 * Read every active production deployment of the active account together
 * with the version it selects. A pointer whose version is missing or belongs
 * to another workflow/account is skipped: admission would refuse it too.
 * Reading both tables inside the liveQuery makes Dexie observe both, so a
 * publish (new version + moved pointer), an unpublish (pointer disabled) or a
 * rollback (pointer moved back) all re-emit.
 */
export async function readDeployedTriggerDefinitions(): Promise<DeployedTriggerDefinition[]> {
  const db = getDb()
  const localAccountId = getActiveAccountId()
  const deployments = (await db.workflowDeployments.where("status").equals("active").toArray())
    .filter(
      (deployment) =>
        deployment.accountId === localAccountId && deployment.environment === "production"
    )
    .sort((a, b) => a.workflowId.localeCompare(b.workflowId))
  if (deployments.length === 0) return []
  const versions = await db.workflowVersions.bulkGet(deployments.map((d) => d.versionId))
  const rows: DeployedTriggerDefinition[] = []
  deployments.forEach((deployment, index) => {
    const version = versions[index]
    if (
      !version ||
      version.workflowId !== deployment.workflowId ||
      version.accountId !== deployment.accountId
    ) {
      return
    }
    rows.push({ workflowId: deployment.workflowId, definition: version.definition })
  })
  return rows
}

/**
 * Open the liveQuery. Idempotent — calling twice closes the previous
 * subscription before opening a new one.
 */
export function initTriggerSubscriptions(): void {
  if (typeof window === "undefined") return
  disposeTriggerSubscriptions()
  follow()
}

function follow(): void {
  state.status = "loading"
  try {
    // The read reports its own failure as a value: Dexie swallows a
    // `DatabaseClosedError` instead of calling `error`, and a first read that
    // failed that way would leave the index loading for good.
    //
    // `Dexie.liveQuery`, not a named `liveQuery` import. Dexie's CJS build (what
    // Jest resolves) defines `liveQuery` as a NON-ENUMERABLE property of
    // `module.exports` and sets no `__esModule` marker. Importing the `Dexie`
    // default alongside it, as this module now does, routes the module through
    // SWC's `_interop_require_wildcard`, which copies enumerable keys only, so a
    // named `liveQuery` binding would silently be `undefined`. The static is the
    // same function (`Dexie.liveQuery === liveQuery` under real ESM) and is
    // correct through either path.
    const observable = Dexie.liveQuery(() =>
      readDeployedTriggerDefinitions().then(
        (rows) => ({ rows }),
        (error: unknown) => ({ error })
      )
    )
    state.subscription = observable.subscribe({
      next: (read) => {
        if ("error" in read) {
          retryLater(read.error)
          return
        }
        state.status = "ready"
        state.retryDelayMs = FIRST_RETRY_MS
        rebuildIndex(read.rows)
      },
      error: retryLater,
    })
  } catch (err) {
    retryLater(err)
  }
}

function retryLater(err: unknown): void {
  log.warn("trigger-subscriptions: reading the published workflows failed", {
    error: messageOf(err),
    retryInMs: state.retryDelayMs,
  })
  closeSubscription()
  state.status = "failed"
  state.retryTimer = setTimeout(() => {
    state.retryTimer = undefined
    follow()
  }, state.retryDelayMs)
  ;(state.retryTimer as { unref?: () => void }).unref?.()
  state.retryDelayMs = Math.min(state.retryDelayMs * 2, MAX_RETRY_MS)
}

function closeSubscription(): void {
  if (state.retryTimer !== undefined) clearTimeout(state.retryTimer)
  state.retryTimer = undefined
  try {
    state.subscription?.unsubscribe()
  } catch {
    // best-effort
  }
  state.subscription = undefined
}

/** Close the liveQuery and reset the cache. */
export function disposeTriggerSubscriptions(): void {
  closeSubscription()
  state.status = "idle"
  state.byKind = new Map()
  state.reading = undefined
  state.retryDelayMs = FIRST_RETRY_MS
}

/**
 * Resolve once the index holds what is published, so that an empty match means
 * "nobody". While the live query has no answer, this reads the deployments
 * itself instead of waiting for one. Rejects when that read fails: the caller
 * keeps its record and tries again.
 */
export async function ensureTriggerSubscriptions(): Promise<void> {
  if (state.status === "ready") return
  const reading: Promise<void> = (state.reading ??= readDeployedTriggerDefinitions()
    .then((rows) => {
      if (state.status === "ready") return
      // The rows may be another account's by now.
      if (state.reading !== reading) throw new Error("the trigger index was reset while loading")
      rebuildIndex(rows)
    })
    .finally(() => {
      if (state.reading === reading) state.reading = undefined
    }))
  await reading
}

/**
 * Context passed by the inbound bus / chat send pipeline. Each property is
 * matched against the corresponding trigger node's params with these rules:
 *
 *   • `adapterId` (connector.inbound) — required match
 *   • `conversationKey` (connector.inbound) — optional match. If the
 *     trigger node didn't specify one, it matches any conversation.
 *   • `characterId` (chat.message) — required match
 *   • `sessionId` (chat.message) — optional. Trigger may scope to a single
 *     session; if unspecified, matches all sessions for the character.
 */
export interface TriggerMatchContext {
  adapterId?: string
  conversationKey?: string
  characterId?: string
  sessionId?: string
  /** Goal id (goal.completed) — optional match; unspecified node matches any goal. */
  goalId?: string
  /**
   * Source workflow id (workflow.completed) — matched against the node's
   * `workflowId` param. A node without the filter matches EVERY workflow's
   * terminal run (self-triggering is still rejected by the fanout emitter).
   */
  sourceWorkflowId?: string
  /**
   * Outcome status — goal.completed sends the terminal goal status (e.g.
   * "completed"); terminal.command sends "success" / "failure", or "unknown"
   * when the shell gave no exit code. Optional equality match against the
   * node's `status` param.
   */
  status?: string
  /** Project id (terminal.command) — optional equality match. */
  projectId?: string
  /** Team id (trigger.team) — optional; unspecified node matches any team. */
  teamId?: string
  /**
   * Desktop UI event kind (trigger.desktop.event) — matched against the
   * node's `kinds` array param ("focus-changed" / …). A node without a
   * `kinds` filter matches every event kind.
   */
  desktopEventKind?: string
  /**
   * Issue trail event kind (trigger.issue.event): created / status_changed /
   * assigned / commented / run_succeeded / ... matched against the node's
   * `kinds` array param. A node without a `kinds` filter matches every kind.
   */
  issueEventKind?: string
  /** Container of the issue (trigger.issue.event), matched against `issueProjectId`. */
  issueProjectId?: string
  /**
   * Plan trail event kind (trigger.plan.event): approved / step_failed /
   * exit / ... matched against the node's `kinds` array param.
   */
  planEventKind?: string
  /** The plan itself (trigger.plan.event) — optional equality match. */
  planId?: string
  /** How the plan was authored (trigger.plan.event) — optional equality match. */
  planSource?: string
  /** The settled task (trigger.scheduler.taskCompleted) — optional equality. */
  taskId?: string
  /** Its type, matched against the node's `taskTypes` array param. */
  taskType?: string
  /** Its structured terminal reason, matched against `terminalReasons`. */
  terminalReason?: string
  /**
   * Captured item kind (trigger.capture.item): text / url / image, matched
   * against the node's `kinds` array param.
   */
  captureItemKind?: string
  /** Source application, matched as a substring against `sourceAppContains`. */
  sourceApp?: string
  /** Host of the source url, matched as a substring against `urlHostContains`. */
  urlHost?: string
  /** Whether the capture was enriched, matched against `enrichedOnly`. */
  hasEnrichment?: boolean
  /** Memory classification (trigger.memory.written), matched against arrays. */
  memoryType?: string
  memoryScope?: string
  memoryProvenance?: string
  /** Memory importance, matched against the node's `minImportance`. */
  importance?: number
  /** The author's dedupe slug, matched as a prefix against `keyPrefix`. */
  memoryKey?: string
  /** Agent that owns the memory, matched against `agentId`. */
  agentId?: string
  /**
   * Platform system-event kind (trigger.connector.system) — reaction_added /
   * reaction_removed / poke / request / lifecycle, matched against the node's
   * `kinds` array param. A node without a `kinds` filter matches every kind.
   */
  connectorSystemKind?: string
  /**
   * Whether the system event's target message was delivered by the bot
   * (trigger.connector.system) — a node with `targetSelfOnly: true` only
   * fires when this is true.
   */
  targetDeliveredByUs?: boolean
  /**
   * Command line (terminal.command) — matched as a *substring* against the
   * node's `commandContains` param. Already PII-gated by the dispatcher;
   * an empty string only matches nodes without a `commandContains` filter.
   */
  command?: string
  /**
   * Platform sender id (connector.inbound) — matched against the node's
   * `senderIds` array param (OR). A node without the filter matches any
   * sender.
   */
  senderId?: string
  /**
   * Channel kind (connector.inbound) — private / group / channel / thread,
   * matched against the node's `channelKinds` array param.
   */
  channelKind?: string
  /**
   * Message plain text (connector.inbound) — matched case-insensitively as
   * a substring against the node's `keywords` array param (OR).
   */
  plainText?: string
  /**
   * Whether the bot itself was @-mentioned (connector.inbound) — a node
   * with `requireMention: true` only fires when this is true.
   */
  selfMentioned?: boolean
  /** Marketplace integration identifiers and normalized event filters. */
  pluginId?: string
  integrationId?: string
  integrationAccountId?: string
  eventType?: string
  resourceKind?: string
  resourceId?: string
}

/**
 * Why a trigger node does not take an event.
 *
 * `absent`: the event says nothing about what the node filters on.
 * `different`: it names another value. `not-listed`: none of the listed ones.
 * `not-contained`: the text lacks what the node looks for. `too-low`: under the
 * node's minimum. `not-true`: the event lacks a property the node requires.
 */
export type TriggerMismatchCode =
  "absent" | "different" | "not-listed" | "not-contained" | "too-low" | "not-true"

export interface TriggerMismatch {
  code: TriggerMismatchCode
  /** The node param whose condition failed first. */
  field: string
}

/** One published trigger node and what it does with an event. */
export interface TriggerMatchExplanation {
  trigger: SubscribedTrigger
  /** The first condition that failed; `undefined` when the node takes the event. */
  mismatch?: TriggerMismatch
}

/**
 * Return the list of triggers that match `kind + ctx`. Synchronous — reads
 * the in-memory cache. Returns an empty array when nothing matches or the
 * cache hasn't been populated yet (see `ensureTriggerSubscriptions`).
 */
export function findMatchingWorkflows(
  kind: WorkflowNodeKind,
  ctx: TriggerMatchContext = {}
): SubscribedTrigger[] {
  const list = state.byKind.get(kind) ?? []
  if (list.length === 0) return []
  return list.filter((entry) => firstMismatch(entry.params, ctx) === undefined)
}

/** What every published trigger node of `kind` does with an event, and why. */
export function explainTriggerMatches(
  kind: WorkflowNodeKind,
  ctx: TriggerMatchContext = {}
): TriggerMatchExplanation[] {
  return listSubscribedTriggers(kind).map((trigger) => {
    const mismatch = firstMismatch(trigger.params, ctx)
    return mismatch ? { trigger, mismatch } : { trigger }
  })
}

/**
 * Whether any published trigger listens to this kind of event at all, for a
 * dispatcher that has to read a record before it can match.
 *
 * It takes only the event kind. The other filters would be asked about facts
 * the record holds and the dispatcher has not read yet, and "not known" would
 * count as "does not match".
 */
export function hasTriggerListener(kind: WorkflowNodeKind, eventKind?: string): boolean {
  return listSubscribedTriggers(kind).some(
    ({ params }) => listed("kinds", params.kinds, eventKind) === undefined
  )
}

function equal(field: string, wanted: unknown, actual: unknown): TriggerMismatch | undefined {
  if (typeof wanted !== "string" || wanted.length === 0 || actual === wanted) return undefined
  return { code: actual === undefined ? "absent" : "different", field }
}

function listed(field: string, wanted: unknown, actual: unknown): TriggerMismatch | undefined {
  if (!Array.isArray(wanted) || wanted.length === 0) return undefined
  if (typeof actual !== "string") return { code: "absent", field }
  return wanted.includes(actual) ? undefined : { code: "not-listed", field }
}

function contained(field: string, wanted: unknown, actual: unknown): TriggerMismatch | undefined {
  if (typeof wanted !== "string" || wanted.length === 0) return undefined
  if (typeof actual !== "string") return { code: "absent", field }
  return actual.includes(wanted) ? undefined : { code: "not-contained", field }
}

function required(field: string, wanted: unknown, actual: unknown): TriggerMismatch | undefined {
  return wanted === true && actual !== true ? { code: "not-true", field } : undefined
}

function atLeast(field: string, wanted: unknown, actual: unknown): TriggerMismatch | undefined {
  if (typeof wanted !== "number") return undefined
  if (typeof actual !== "number") return { code: "absent", field }
  return actual < wanted ? { code: "too-low", field } : undefined
}

function startsWith(field: string, wanted: unknown, actual: unknown): TriggerMismatch | undefined {
  if (typeof wanted !== "string" || wanted.length === 0) return undefined
  if (typeof actual !== "string") return { code: "absent", field }
  return actual.startsWith(wanted) ? undefined : { code: "not-contained", field }
}

function anyKeyword(field: string, wanted: unknown, actual: unknown): TriggerMismatch | undefined {
  if (!Array.isArray(wanted) || wanted.length === 0) return undefined
  if (typeof actual !== "string") return { code: "absent", field }
  const text = actual.toLowerCase()
  const hit = wanted.some(
    (keyword) =>
      typeof keyword === "string" && keyword.length > 0 && text.includes(keyword.toLowerCase())
  )
  return hit ? undefined : { code: "not-contained", field }
}

/**
 * The matching rules. Every filter is optional and all of them must hold. The
 * index is partitioned by trigger kind, so a param name two kinds share
 * (`status`, `kinds`) is only ever asked about the kind being matched.
 */
function firstMismatch(
  p: Record<string, unknown>,
  ctx: TriggerMatchContext
): TriggerMismatch | undefined {
  return (
    equal("adapterId", p.adapterId, ctx.adapterId) ??
    equal("conversationKey", p.conversationKey, ctx.conversationKey) ??
    equal("characterId", p.characterId, ctx.characterId) ??
    equal("sessionId", p.sessionId, ctx.sessionId) ??
    equal("goalId", p.goalId, ctx.goalId) ??
    equal("workflowId", p.workflowId, ctx.sourceWorkflowId) ??
    equal("status", p.status, ctx.status) ??
    equal("projectId", p.projectId, ctx.projectId) ??
    equal("teamId", p.teamId, ctx.teamId) ??
    listed(
      "kinds",
      p.kinds,
      ctx.desktopEventKind ??
        ctx.connectorSystemKind ??
        ctx.issueEventKind ??
        ctx.planEventKind ??
        ctx.captureItemKind
    ) ??
    equal("issueProjectId", p.issueProjectId, ctx.issueProjectId) ??
    equal("planId", p.planId, ctx.planId) ??
    equal("source", p.source, ctx.planSource) ??
    equal("taskId", p.taskId, ctx.taskId) ??
    listed("taskTypes", p.taskTypes, ctx.taskType) ??
    listed("terminalReasons", p.terminalReasons, ctx.terminalReason) ??
    contained("sourceAppContains", p.sourceAppContains, ctx.sourceApp) ??
    contained("urlHostContains", p.urlHostContains, ctx.urlHost) ??
    required("enrichedOnly", p.enrichedOnly, ctx.hasEnrichment) ??
    listed("types", p.types, ctx.memoryType) ??
    listed("scopes", p.scopes, ctx.memoryScope) ??
    listed("provenances", p.provenances, ctx.memoryProvenance) ??
    atLeast("minImportance", p.minImportance, ctx.importance) ??
    startsWith("keyPrefix", p.keyPrefix, ctx.memoryKey) ??
    equal("agentId", p.agentId, ctx.agentId) ??
    contained("commandContains", p.commandContains, ctx.command) ??
    listed("senderIds", p.senderIds, ctx.senderId) ??
    listed("channelKinds", p.channelKinds, ctx.channelKind) ??
    anyKeyword("keywords", p.keywords, ctx.plainText) ??
    required("requireMention", p.requireMention, ctx.selfMentioned) ??
    required("targetSelfOnly", p.targetSelfOnly, ctx.targetDeliveredByUs) ??
    equal("pluginId", p.pluginId, ctx.pluginId) ??
    equal("integrationId", p.integrationId, ctx.integrationId) ??
    // The stored param keeps its wire name; it filters on the integration account.
    equal("accountId", p.accountId, ctx.integrationAccountId) ??
    listed("eventTypes", p.eventTypes, ctx.eventType) ??
    equal("resourceKind", p.resourceKind, ctx.resourceKind) ??
    equal("resourceId", p.resourceId, ctx.resourceId)
  )
}

/**
 * Test-only — directly seed the cache without going through Dexie. Each
 * workflow stands for its published definition (as if deployed as-is).
 */
export function _seedTriggerSubscriptionsForTest(
  rows: ReadonlyArray<Pick<VisualWorkflow, "id" | "nodes" | "isTemplate" | "isBuiltIn">>
): void {
  state.status = "ready"
  rebuildIndex(rows.map((row) => ({ workflowId: row.id, definition: row })))
}

/** Test-only — peek at the current cache. */
export function _peekTriggerSubscriptions(): ReadonlyMap<WorkflowNodeKind, SubscribedTrigger[]> {
  return state.byKind
}
