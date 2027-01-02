import { unverifiedPersonalSinkContext } from "@/lib/execution/personal-sink"
import type { IntegrationEventEnvelope } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { createDiagnostic } from "@cognia/diagnostics"
import {
  appendIntegrationAudit,
  claimIntegrationEventProjection,
  getIntegrationAccount,
  insertIntegrationEvent,
  listDueIntegrationEventProjections,
  listIntegrationEventAccounts,
  reconcileWaitingIntegrationEvents,
  recordIntegrationEventProjection,
  requeueFailedIntegrationEvent,
  saveIntegrationEventStep,
  type ClaimedIntegrationEvent,
} from "@/lib/db/integrations"
import {
  INTEGRATION_PROJECTION_STEPS,
  integrationDigest,
  type IntegrationEventRow,
  type IntegrationProjectionState,
  type IntegrationProjectionStep,
  type IntegrationProjectionSteps,
  type IntegrationTargetSkipReason,
  type IntegrationTargetState,
  type IntegrationWorkflowTarget,
} from "@/lib/db/integration-types"
import { dispatchDiagnostic } from "@/lib/diagnostics/bus"
import { getDb } from "@/lib/db/schema"
import { createSession, findIntegrationSession, updateSession } from "@/lib/db/sessions"
import { commitMessageDelta, stampSessionLastMessage } from "@/lib/db/messages"
import {
  dispatchTrigger,
  type TriggerDispatchOutcome,
  type TriggerIgnoredReason,
} from "@/lib/workflow/runtime/trigger-bridge"
import type { TriggerEvent } from "@cognia/plugin-contract/types/workflow/visual"
import {
  integrationEventEnvelope,
  refreshesIssueBoard,
  resolveBotTargets,
  resolveCoveringSubscriptions,
  resolveInboxTargets,
  resolveWorkflowTargets,
  type ResolvedInboxTarget,
} from "./event-targets"
import { getRegisteredIntegration } from "./registry"
import { reconcileGithubLifecycle } from "./github-lifecycle"
import { withSyncLease, type SyncLease } from "@/lib/external-services/sync-lease"
import { SyncLeaseLost } from "@/lib/db/sync-leases"

/** What became of the event at each target of one consumer. */
export interface IntegrationTargetCounts {
  matched: number
  /** The consumer took the work durably. */
  admitted: number
  /** Settled without running: paused, gone or declined. */
  skipped: number
  /** The last attempt failed; the target is still owed the event. */
  failed: number
}

export interface PublishIntegrationEventResult {
  inserted: boolean
  workflows: IntegrationTargetCounts
  inbox: IntegrationTargetCounts
  /** Bot deliveries enqueued for this event by this pass. */
  botDeliveries: number
  /**
   * True when the event was already stored but had unfinished projections,
   * and this call (a redelivery) worked on them.
   */
  resumed?: boolean
  /** Projection steps still unfinished after this pass; recovery retries them. */
  pendingSteps?: IntegrationProjectionStep[]
}

export async function publishIntegrationEvent(
  pluginId: string,
  event: IntegrationEventEnvelope,
  options: { syncLease?: SyncLease } = {}
): Promise<PublishIntegrationEventResult> {
  if (event.pluginId !== pluginId) {
    throw new Error("An Integration plugin cannot publish events for another plugin")
  }
  const registered = getRegisteredIntegration(pluginId, event.integrationId)
  if (!registered) throw new Error(`Integration "${event.integrationId}" is not registered`)
  if (!registered.definition.eventTypes.some((candidate) => candidate.id === event.eventType)) {
    throw new Error(`Integration event type "${event.eventType}" is not declared`)
  }
  const account = await getIntegrationAccount(pluginId, event.accountId)
  if (!account || !account.enabled || account.integrationId !== event.integrationId) {
    throw new Error(`Integration account "${event.accountId}" does not belong to this integration`)
  }
  const insert = () => insertIntegrationEvent(event, undefined, { requireActiveAccount: true })
  const db = getDb()
  const stored = options.syncLease
    ? await options.syncLease.commit([db.integrationEvents, db.integrationAccounts], insert)
    : await insert()
  if (stored.inserted) {
    return { inserted: true, ...(await projectStoredEvent(stored.row, options)) }
  }
  // A redelivery of an event that is not finished (the process died, a consumer
  // threw, or it was given up on) resumes it instead of being dropped as a
  // duplicate. A finished event is a plain duplicate.
  const claim = () => claimIntegrationEventProjection(stored.row.id, undefined, { resume: true })
  const claimed = options.syncLease
    ? await options.syncLease.commit([db.integrationEvents], claim)
    : await claim()
  if (!claimed) {
    return { inserted: false, workflows: countTargets(), inbox: countTargets(), botDeliveries: 0 }
  }
  return {
    inserted: false,
    resumed: true,
    ...(await projectStoredEvent(claimed, { retry: true, ...options })),
  }
}

type ProjectionCounts = Omit<PublishIntegrationEventResult, "inserted" | "resumed">

function countTargets(targets: readonly IntegrationTargetState[] = []): IntegrationTargetCounts {
  const count = (status: IntegrationTargetState["status"]) =>
    targets.filter((target) => target.status === status).length
  return {
    matched: targets.length,
    admitted: count("admitted"),
    skipped: count("skipped"),
    failed: count("failed"),
  }
}

/** A bounded class for the row, the audit and the UI; never the message. */
function projectionErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === "string" && /^[a-z0-9_-]{1,64}$/i.test(code)) return code
  if (error instanceof Error && error.name && error.name !== "Error") return error.name
  return "projection_failed"
}

function reportProjectionFailure(
  row: IntegrationEventRow,
  step: IntegrationProjectionStep,
  error: unknown
): void {
  dispatchDiagnostic(
    createDiagnostic("serverError", {
      source: "connector",
      message: error instanceof Error ? error.message : String(error),
      meta: {
        extra: {
          stage: "integration-event-projection",
          step,
          pluginId: row.pluginId,
          integrationId: row.integrationId,
          eventId: row.eventId,
          eventType: row.eventType,
        },
      },
    }),
    { kind: "background" },
    unverifiedPersonalSinkContext(
      "integration projection error may contain plugin/run output without a producer"
    )
  )
}

const SKIP_REASONS: Record<TriggerIgnoredReason, IntegrationTargetSkipReason> = {
  paused: "paused",
  "not-deployed": "gone",
  "trigger-binding-invalid": "gone",
  "slot-taken": "ignored",
}

function isSettled(target: IntegrationTargetState): boolean {
  return target.status === "admitted" || target.status === "skipped"
}

/** A step is done when none of its targets is still owed the event. */
function stepOf<T extends IntegrationTargetState>(targets: T[]) {
  const failed = targets.find((target) => target.status === "failed")
  return {
    status: targets.every(isSettled) ? ("complete" as const) : ("pending" as const),
    targets,
    ...(failed ? { errorCode: failed.errorCode } : {}),
  }
}

/**
 * Resolves once the occurrence is durably admitted or declined. The run goes on
 * without us: how it ends is the run's own record, not this event's.
 */
function admitTrigger(event: TriggerEvent): Promise<TriggerDispatchOutcome> {
  return new Promise((resolve, reject) => {
    dispatchTrigger(event, {
      onAdmitted: (receipt) => resolve({ kind: "admitted", receipt }),
    }).then(resolve, reject)
  })
}

/**
 * Put the event into its conversation, found by the thread or opened for it.
 * The message's id comes from the event and the conversation, so replaying the
 * event adds nothing, and it is appended without reading the conversation.
 */
async function deliverToInbox(eventId: string, target: ResolvedInboxTarget): Promise<string> {
  const { title, text, binding, threadKey } = target
  const messageId = integrationDigest([eventId, threadKey])
  const session =
    (await findIntegrationSession(threadKey)) ??
    (await createSession({
      title,
      integrationBinding: binding,
      integrationThreadKey: threadKey,
      programmaticCreator: "integration-event",
    }))
  if (await getDb().messages.get(messageId)) return session.id
  if (session.title !== title) await updateSession(session.id, { title })
  const createdAt = Date.now()
  const parts = [{ type: "text" as const, text }]
  await commitMessageDelta(session.id, {
    upserts: [{ id: messageId, role: "assistant", parts, metadata: { createdAt } }],
    requireSession: true,
  })
  await stampSessionLastMessage(session.id, { parts, createdAt })
  return session.id
}

/** A person switched the subscription off, as opposed to removing it. */
async function isSubscriptionPaused(subscriptionId: string): Promise<boolean> {
  return (await getDb().integrationSubscriptions.get(subscriptionId))?.enabled === false
}

/** Another pass took the event over; nothing more may be dispatched for it here. */
class ProjectionClaimLost extends Error {}

/**
 * Hand a claimed event to every consumer that is not finished with it, and
 * record the outcome. `lifecycle` goes first because it can change the
 * subscriptions; the others run side by side, each in its own try, so a slow or
 * failing one neither holds back nor stops the rest. The first pass writes each
 * consumer's targets before it dispatches, and later passes work only on those
 * still owed. Every hand-off is idempotent per event.
 */
async function projectStoredEvent(
  row: ClaimedIntegrationEvent,
  options: { retry?: boolean; syncLease?: SyncLease }
): Promise<ProjectionCounts> {
  const event = integrationEventEnvelope(row)
  const steps: IntegrationProjectionSteps = { ...row.projectionSteps }
  let wait: "account" | "plugin" | undefined
  let claimLost = false
  let botDeliveries = 0

  async function run<Step extends IntegrationProjectionStep>(
    step: Step,
    body: () => Promise<IntegrationProjectionSteps[Step]>
  ): Promise<void> {
    if (steps[step].status === "complete") return
    if (options.syncLease) await options.syncLease.commit([], async () => undefined)
    if (!(await getIntegrationAccount(event.pluginId, event.accountId))?.enabled) wait ??= "account"
    else if (!getRegisteredIntegration(event.pluginId, event.integrationId)) wait ??= "plugin"
    if (wait || claimLost) return
    try {
      steps[step] = await body()
    } catch (error) {
      if (error instanceof ProjectionClaimLost) {
        claimLost = true
        return
      }
      steps[step] = { ...steps[step], status: "pending", errorCode: projectionErrorCode(error) }
      reportProjectionFailure(row, step, error)
    }
  }

  /** Fix a consumer's targets before the first of them is dispatched. */
  async function saveTargets<Step extends IntegrationProjectionStep>(
    step: Step,
    state: IntegrationProjectionSteps[Step]
  ): Promise<void> {
    const save = () => saveIntegrationEventStep(row.id, row.projectionClaim, step, state)
    const saved = options.syncLease
      ? await options.syncLease.commit([getDb().integrationEvents], save)
      : await save()
    if (!saved) throw new ProjectionClaimLost()
    steps[step] = state
  }

  /** One target's failure is recorded on it and leaves its siblings alone. */
  async function attempt<T extends IntegrationTargetState>(
    step: IntegrationProjectionStep,
    target: T,
    deliver: () => Promise<Partial<T>>
  ): Promise<T> {
    if (isSettled(target)) return target
    try {
      return { ...target, errorCode: undefined, ...(await deliver()) }
    } catch (error) {
      reportProjectionFailure(row, step, error)
      return { ...target, status: "failed", errorCode: projectionErrorCode(error) }
    }
  }

  await run("lifecycle", async () => {
    await reconcileGithubLifecycle(event)
    return { status: "complete" }
  })

  const workflow = async () => {
    let targets = steps.workflow.targets
    if (!targets) {
      targets = (await resolveWorkflowTargets(event)).targets.map(({ workflowId, nodeId }) => ({
        workflowId,
        nodeId,
        status: "pending" as const,
      }))
      await saveTargets("workflow", { status: "pending", targets })
    }
    const subscriptionIds = (await resolveCoveringSubscriptions(event)).map(({ id }) => id).sort()
    const payload = { ...event, subscriptionId: subscriptionIds[0], subscriptionIds }
    return stepOf(
      await Promise.all(
        targets.map((target) =>
          attempt("workflow", target, async (): Promise<Partial<IntegrationWorkflowTarget>> => {
            const outcome = await admitTrigger({
              workflowId: target.workflowId,
              kind: "trigger.integration.event",
              triggerId: target.nodeId,
              payload,
              originAt: Date.now(),
              // The event's own identity, so a redelivered or recovered event
              // never starts a second run and two events in the same second
              // never share one (ADR-0224).
              occurrenceKey: row.id,
            })
            if (outcome.kind === "ignored")
              return { status: "skipped", reason: SKIP_REASONS[outcome.reason] }
            const { receipt } = outcome
            return {
              status: "admitted",
              ...(receipt.kind === "run"
                ? { runId: receipt.runId }
                : { dispatchId: receipt.dispatchId }),
            }
          })
        )
      )
    )
  }

  const bots = async (): Promise<IntegrationProjectionSteps["bots"]> => {
    let owed = steps.bots.retryInstallationIds
    if (!owed) {
      const recipients = await resolveBotTargets(
        event,
        options.retry ? { installedBefore: epochMs(event.receivedAt) } : {}
      )
      owed = [
        ...new Set([
          ...recipients.deliveries.map((delivery) => delivery.installationId),
          ...recipients.retryable,
        ]),
      ]
      await saveTargets("bots", { status: "pending", retryInstallationIds: owed })
    }
    if (owed.length === 0) return { status: "complete" }
    const { dispatchIntegrationEventToBots } = await import("@/lib/bot/sources/integration-event")
    const result = await dispatchIntegrationEventToBots(event, { installationIds: owed })
    botDeliveries = result.enqueued.length
    // An installation whose plugin has not registered its definition or handler
    // yet is owed this event; it is not a zero-match success.
    return result.retryable.length > 0
      ? {
          status: "pending",
          errorCode: "bot_not_ready",
          retryInstallationIds: result.retryable,
        }
      : { status: "complete" }
  }

  // The issue board: a GitHub issue event schedules a refresh of that
  // repository's mirror / import bindings, so a webhook shows up on the board
  // without waiting for the 15-minute poll.
  const issues = async (): Promise<IntegrationProjectionSteps["issues"]> => {
    if (await refreshesIssueBoard(event)) {
      const { getGithubEventIssueRefresher } = await import("@/lib/issues/github-event-refresh")
      await getGithubEventIssueRefresher().handle(event)
    }
    return { status: "complete" }
  }

  const inbox = async () => {
    const resolved = (await resolveInboxTargets(event)).targets
    let targets = steps.inbox.targets
    if (!targets) {
      targets = resolved.map(({ subscriptionId, projectionId }) => ({
        subscriptionId,
        projectionId,
        status: "pending" as const,
      }))
      await saveTargets("inbox", { status: "pending", targets })
    }
    const settled = []
    // In turn: two subscriptions can put the same event in one conversation.
    for (const target of targets) {
      const delivery = resolved.find(
        (candidate) =>
          candidate.subscriptionId === target.subscriptionId &&
          candidate.projectionId === target.projectionId
      )
      settled.push(
        await attempt("inbox", target, async () =>
          delivery
            ? { status: "admitted", sessionId: await deliverToInbox(row.id, delivery) }
            : {
                status: "skipped",
                reason: (await isSubscriptionPaused(target.subscriptionId)) ? "paused" : "gone",
              }
        )
      )
    }
    return stepOf(settled)
  }

  // Settle them all before a lost sync lease rejects, so no step is still
  // dispatching after this pass has ended.
  const passes = await Promise.allSettled([
    run("workflow", workflow),
    run("bots", bots),
    run("issues", issues),
    run("inbox", inbox),
  ])
  for (const pass of passes) if (pass.status === "rejected") throw pass.reason

  const workflows = countTargets(steps.workflow.targets)
  const inboxCounts = countTargets(steps.inbox.targets)
  const pendingSteps = INTEGRATION_PROJECTION_STEPS.filter(
    (step) => steps[step].status !== "complete"
  )

  // Share the access writer's tables: an in-flight projection cannot recreate
  // an event summary after terminal cleanup removed its event/account.
  const db = getDb()
  const record = () =>
    db.transaction(
      "rw",
      db.integrationAccounts,
      db.integrationEvents,
      db.integrationAudit,
      async () => {
        const recorded = await recordIntegrationEventProjection(
          row.id,
          row.projectionClaim,
          steps,
          Date.now(),
          wait
        )
        if (!recorded || recorded.projectionState === "waiting") return
        const skipped = workflows.skipped + inboxCounts.skipped
        const taken = workflows.admitted + inboxCounts.admitted + botDeliveries
        await appendIntegrationAudit({
          pluginId: event.pluginId,
          integrationId: event.integrationId,
          accountId: event.accountId,
          kind: `event.${event.eventType}`,
          outcome:
            pendingSteps.length > 0
              ? "failed"
              : skipped > 0 && taken === 0
                ? "skipped"
                : "succeeded",
          detail: {
            eventId: event.id,
            deliveryId: event.deliveryId,
            workflows,
            inbox: inboxCounts,
            botDeliveries,
            ...(skipped > 0
              ? {
                  skipped: [
                    ...(steps.workflow.targets ?? []),
                    ...(steps.inbox.targets ?? []),
                  ].flatMap((target) =>
                    target.status === "skipped"
                      ? [
                          {
                            target:
                              "workflowId" in target ? target.workflowId : target.subscriptionId,
                            reason: target.reason,
                          },
                        ]
                      : []
                  ),
                }
              : {}),
            ...(pendingSteps.length > 0
              ? {
                  pendingSteps,
                  projectionState: recorded.projectionState,
                  errorCodes: Object.fromEntries(
                    pendingSteps.map((step) => [step, steps[step].errorCode ?? "pending"])
                  ),
                }
              : {}),
            ...(options.retry ? { retry: true } : {}),
          },
        })
      }
    )
  if (options.syncLease) {
    await options.syncLease.commit(
      [db.integrationAccounts, db.integrationEvents, db.integrationAudit],
      record
    )
  } else await record()
  return {
    workflows,
    inbox: inboxCounts,
    botDeliveries,
    ...(pendingSteps.length > 0 ? { pendingSteps } : {}),
  }
}

function epochMs(value: string): number {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : Date.now()
}

/** `held`: another pass has the event. `busy`: its whole connection is being drained. */
type EventRecovery = "projected" | "held" | "gone" | "busy"

/** One recovery pass over one event. */
async function recoverStoredEvent(eventId: string, clock: () => number): Promise<EventRecovery> {
  const db = getDb()
  const row = await db.integrationEvents.get(eventId)
  if (!row) return "gone"
  const account = await getIntegrationAccount(row.pluginId, row.accountId)
  if (!account) {
    // Nobody can receive it any more, and it holds the removed account's data.
    await db.integrationEvents.delete(eventId)
    return "gone"
  }
  const recover = async (syncLease?: SyncLease): Promise<EventRecovery> => {
    // The clock is read for this claim: a lease counted from the start of a
    // long sweep would already be over when its last events are claimed.
    const claim = () => claimIntegrationEventProjection(eventId, clock())
    const claimed = syncLease
      ? await syncLease.commit([db.integrationEvents], claim)
      : await claim()
    if (!claimed) return "held"
    await projectStoredEvent(claimed, { retry: true, syncLease })
    return "projected"
  }
  // The event's retry lease cannot supersede a healthy connection drainer.
  return account.connectionId
    ? ((await withSyncLease(account.connectionId, "ingress", recover)) ?? "busy")
    : recover()
}

interface LaneRecovery {
  projected: number
  failures: unknown[]
}

/** The lanes being worked on now, so that a later sweep joins them and starts the others. */
const recoveringLanes = new Map<string, Promise<LaneRecovery>>()

/** Work through the due events of the accounts that share a lane, one at a time. */
async function recoverLane(
  accountIds: readonly string[],
  clock: () => number,
  limit: number
): Promise<LaneRecovery> {
  const result: LaneRecovery = { projected: 0, failures: [] }
  const now = clock()
  const due = (
    await Promise.all(accountIds.map((id) => listDueIntegrationEventProjections(id, now, limit)))
  )
    .flat()
    .sort((a, b) => a.dueAt - b.dueAt)
    .slice(0, limit)
  for (const { id } of due) {
    try {
      const outcome = await recoverStoredEvent(id, clock)
      // Whoever drains the connection now has these events too; asking again
      // for each of them would only repeat the refusal.
      if (outcome === "busy") break
      if (outcome === "projected") result.projected += 1
    } catch (error) {
      // A lost lease means another pass owns the connection now.
      if (error instanceof SyncLeaseLost) break
      result.failures.push(error)
    }
  }
  return result
}

/**
 * Re-run the unfinished projections of every due event (startup and a
 * periodic sweep). Each connection is a lane of its own with its own share of
 * the sweep: one that is busy, slow or failing, or that has a long backlog,
 * takes nothing from the others. A lane already being worked on is joined, not
 * doubled; the per-event claim keeps two hosts sharing a database from
 * projecting the same event at once. `limit` is per lane.
 */
export async function recoverIntegrationEventProjections(
  options: { now?: () => number; limit?: number } = {}
): Promise<number> {
  const clock = options.now ?? Date.now
  const givenUp = await reconcileWaitingIntegrationEvents(
    (pluginId, integrationId) => Boolean(getRegisteredIntegration(pluginId, integrationId)),
    clock()
  )
  for (const row of givenUp) await auditPluginWaitExpired(row)
  // Accounts on one connection share its sync lease, so they take turns.
  const connectionOf = new Map(
    (await getDb().integrationAccounts.toArray()).map((row) => [row.id, row.connectionId])
  )
  const lanes = new Map<string, string[]>()
  for (const accountId of await listIntegrationEventAccounts()) {
    const lane = connectionOf.get(accountId) ?? accountId
    lanes.set(lane, [...(lanes.get(lane) ?? []), accountId])
  }
  const passes = [...lanes].map(([lane, accountIds]) => {
    const current = recoveringLanes.get(lane)
    if (current) return current
    const pass = recoverLane(accountIds, clock, options.limit ?? 100).finally(() =>
      recoveringLanes.delete(lane)
    )
    recoveringLanes.set(lane, pass)
    return pass
  })
  let projected = 0
  const failures: unknown[] = []
  for (const settled of await Promise.allSettled(passes)) {
    if (settled.status === "rejected") failures.push(settled.reason)
    else {
      projected += settled.value.projected
      failures.push(...settled.value.failures)
    }
  }
  if (failures.length > 0) throw failures[0]
  return projected
}

async function auditPluginWaitExpired(row: IntegrationEventRow): Promise<void> {
  await appendIntegrationAudit({
    pluginId: row.pluginId,
    integrationId: row.integrationId,
    accountId: row.accountId,
    kind: `event.${row.eventType}`,
    outcome: "failed",
    detail: {
      eventId: row.eventId,
      deliveryId: row.deliveryId,
      projectionState: row.projectionState,
      reason: "plugin_unavailable",
    },
  })
}

/**
 * Try a given-up event again now, with a fresh set of attempts. Only the
 * targets still owed it run. Answers with the state the event is left in:
 * `complete`, `pending` when another pass or a later attempt has it, `waiting`
 * when its account is paused or its plugin is not registered, `undefined` when
 * the event is gone.
 */
export async function retryIntegrationEvent(
  eventId: string
): Promise<IntegrationProjectionState | undefined> {
  if (await requeueFailedIntegrationEvent(eventId)) await recoverStoredEvent(eventId, Date.now)
  return (await getDb().integrationEvents.get(eventId))?.projectionState
}
