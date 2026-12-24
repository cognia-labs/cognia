/**
 * Project a delegation's children onto the delegation itself.
 *
 * One delegation is one card. Without this, every engine run a delegation
 * spawns would open its own binding and the person who asked one question
 * would be watching three cards drift apart — which is precisely the failure
 * mode "hand this off" was supposed to remove.
 *
 * Shaped as a RECONCILER rather than an event subscription, and that is the
 * load-bearing choice. A subscription only sees transitions it was alive for;
 * a delegation outlives page reloads, host switches, and crashes by design, so
 * the bridge has to be able to derive the parent's journal from the children's
 * CURRENT rows at any moment. Every emission carries a `sourceEventId` keyed by
 * `(child, state)`, so re-running is a no-op — replay safety comes from the
 * journal's own idempotency, not from remembering what we already sent.
 */

import Dexie from "dexie"

import {
  currentRunBinding,
  finishExecutionRunInterrupt,
  getExecutionRun,
  listChildExecutionRuns,
  listExecutionRunBindings,
  listExecutionRunEvents,
  runEventJournal,
  semanticRunEvent,
} from "@/lib/db/execution-runs"
import { getDb } from "@/lib/db/schema"
import { safeStableActivityId } from "@/lib/execution/run-activity"
import type {
  ExecutionRun,
  ExecutionRunCompletionReceipt,
  ExecutionRunStatus,
  RunEventType,
} from "@cognia/plugin-contract/types/execution/run"

import { currentDelegationAttempts, settleDelegation } from "./delegation"

const TERMINAL: ReadonlySet<ExecutionRunStatus> = new Set<ExecutionRunStatus>([
  "completed",
  "failed",
  "cancelled",
])

const OPEN: ReadonlySet<ExecutionRunStatus> = new Set<ExecutionRunStatus>([
  "queued",
  "running",
  "waiting",
  "paused",
  "recovery_required",
])

export const DELEGATION_RECONCILE_INTERVAL_MS = 60_000
/** Changes that arrive together are answered together. */
const RECONCILE_DELAY_MS = 400

/** Milestone id for a child run — stable, opaque, and safe to render. */
export function delegationStepId(childRunId: string): string {
  return safeStableActivityId(`child-${childRunId}`)
}

function childEventType(status: ExecutionRunStatus): RunEventType {
  switch (status) {
    case "queued":
      return "step.added"
    case "completed":
      return "step.completed"
    case "failed":
      return "step.failed"
    case "cancelled":
      return "step.skipped"
    default:
      // running / waiting / paused / recovery_required are all "this milestone
      // is the one being worked on". Their nuance belongs to the child's own
      // card, not to the parent's milestone list.
      return "step.started"
  }
}

/**
 * Bring the delegation's milestone list level with its children.
 *
 * Emits at most one event per child per state, and only forward: a child that
 * is already `completed` on the parent does not go back to `in_progress`
 * because a stale row was read late.
 */
export async function syncDelegationChildren(delegationRunId: string): Promise<number> {
  const parent = await getExecutionRun(delegationRunId)
  if (!parent || parent.kind !== "delegation" || TERMINAL.has(parent.status)) return 0

  const children = currentDelegationAttempts(await listChildExecutionRuns(delegationRunId))
  let emitted = 0
  // Oldest first so the milestone order on the card matches the order the work
  // was actually taken on.
  for (const child of [...children].sort((left, right) => left.startedAt - right.startedAt)) {
    const stepId = delegationStepId(child.obligationId ?? child.id)
    const type = childEventType(child.status)
    try {
      await runEventJournal.append(
        delegationRunId,
        semanticRunEvent(
          type,
          {
            stepId,
            title: child.title,
            safeTitle: true,
            childRunId: child.id,
            childKind: child.kind,
          },
          { sourceEventId: `delegation-child:${child.id}:${child.status}` }
        )
      )
      emitted += 1
    } catch {
      // The parent settled underneath us (or the row vanished). Nothing about
      // a child's progress justifies reopening a closed commitment.
      return emitted
    }
  }
  return emitted
}

/**
 * Decide whether a delegation is finished, and close it if so.
 *
 * Deliberately conservative. A delegation is NOT closed because its children
 * ran out: it is closed when nothing can still make progress AND nobody has
 * been asked a question. A delegation parked on a `human_handoff` has no
 * active children by construction — settling on "no active children" alone
 * would close every handoff the moment it was made.
 *
 * A root with a completion obligation (ADR-0264 §3) goes further: completed
 * children never close it, only the receipt `closeCompletionObligation`
 * records does. Once that receipt is in, it settles as completed as soon as
 * no child is still working.
 */
export async function maybeSettleDelegation(delegationRunId: string): Promise<boolean> {
  const parent = await getExecutionRun(delegationRunId)
  if (!parent || parent.kind !== "delegation" || TERMINAL.has(parent.status)) return false

  const pendingInterrupts = await getDb()
    .executionRunInterrupts.where("[runId+status]")
    .equals([delegationRunId, "pending"])
    .toArray()

  const children = currentDelegationAttempts(await listChildExecutionRuns(delegationRunId))
  const stillWorking = children.some((child) => !TERMINAL.has(child.status))

  // A recorded `stop` is a withdrawn commitment, and it has to close the
  // delegation even when there was never a child to stop or a human handoff
  // interrupt was still pending when stop landed (ADV03). The delegation
  // control handler cannot close it itself: settling appends a terminal event,
  // and the control gate must still append `control.accepted` afterwards — a
  // terminal journal refuses that, correctly. So the intent is read back from
  // the journal here, which is also what makes it survive a crash in between.
  if (!stillWorking && (await stopWasRequested(delegationRunId))) {
    if (pendingInterrupts.length > 0) {
      if (pendingInterrupts.some((row) => row.type === "human_handoff")) {
        const bindings = await listExecutionRunBindings(delegationRunId)
        const binding = currentRunBinding(bindings)
        if (binding) {
          const { setAssignee } = await import("@/lib/db/conversation-overrides")
          await setAssignee(binding.conversationKey, null, {
            adapterId: binding.adapterId,
            via: "delegation-handoff-stop",
          }).catch(() => undefined)
        }
      }
      const stopNow = Date.now()
      for (const interrupt of pendingInterrupts) {
        await finishExecutionRunInterrupt(delegationRunId, interrupt.id, "expired", stopNow, {
          sourceWinner: true,
        }).catch(() => undefined)
      }
    }
    await settleDelegation({ runId: delegationRunId, status: "cancelled" })
    return true
  }

  const obligation = parent.completionObligation
  // The commitment is discharged: an acceptance the host asked again after a
  // late opinion has nothing left to authorize, and must not hold the root.
  const moot = obligation?.closed
    ? pendingInterrupts.filter((row) => row.deliveryDecision?.scope?.renews !== undefined)
    : []
  for (const row of moot) {
    await finishExecutionRunInterrupt(delegationRunId, row.id, "expired", Date.now())
  }
  if (pendingInterrupts.length > moot.length) return false

  if (obligation?.closed) {
    // The receipt discharged the commitment. A failed attempt along the way
    // does not undo a merge or an acceptance that happened since.
    if (stillWorking) return false
    await settleDelegation({ runId: delegationRunId, status: "completed" })
    return true
  }

  if (children.length === 0) return false
  if (stillWorking) return false

  const unresolved = children.filter((child) => child.status !== "completed")
  if (unresolved.length) {
    // A failed obligation keeps the commitment open for retry or human
    // takeover. A successful sibling cannot erase it.
    await runEventJournal.append(
      delegationRunId,
      semanticRunEvent(
        "run.recovery_required",
        {},
        {
          sourceEventId: `delegation-recovery:${unresolved
            .map((child) => child.id)
            .sort()
            .join(":")}`,
        }
      )
    )
    return false
  }
  // An open obligation outlives its children: the next attempt joins the same
  // root, and only a receipt closes it.
  if (obligation) return false
  await settleDelegation({ runId: delegationRunId, status: "completed" })
  return true
}

export type CloseCompletionObligationResult =
  | { outcome: "closed"; settled: boolean }
  /** Already closed; `receipt` is the one that closed it (this one, on a repeat). */
  | { outcome: "already-closed"; receipt: ExecutionRunCompletionReceipt }
  /** The root moved past `expectedRevision`: re-read it and decide again. */
  | { outcome: "stale"; currentRevision: number }
  | { outcome: "not-found" | "no-obligation" | "settled" }

/**
 * Close a delegation root's completion obligation with the receipt that
 * discharged it (ADR-0264 §3), then settle the root if nothing still works.
 *
 * Checked against `expectedRevision` in the same transaction as the write: a
 * caller that decided on an older view of the root (a stop it did not see, a
 * child that failed meanwhile) is told so instead of closing on stale facts.
 * Repeating the call with the same receipt is a no-op; any later close reports
 * the receipt that won.
 */
export async function closeCompletionObligation(input: {
  runId: string
  receipt: ExecutionRunCompletionReceipt
  expectedRevision: number
  now?: number
}): Promise<CloseCompletionObligationResult> {
  const kind = input.receipt.kind.trim()
  const ref = input.receipt.ref.trim()
  if (!kind || !ref) throw new Error("A completion receipt needs a kind and a ref")
  const now = input.now ?? Date.now()
  const db = getDb()
  const result = await db.transaction(
    "rw",
    db.executionRuns,
    async (): Promise<CloseCompletionObligationResult> => {
      const run = await db.executionRuns.get(input.runId)
      if (!run || run.kind !== "delegation") return { outcome: "not-found" }
      const obligation = run.completionObligation
      if (!obligation) return { outcome: "no-obligation" }
      if (obligation.closed) {
        return {
          outcome: "already-closed",
          receipt: { kind: obligation.closed.kind, ref: obligation.closed.ref },
        }
      }
      if (TERMINAL.has(run.status)) return { outcome: "settled" }
      if (run.currentRevision !== input.expectedRevision) {
        return { outcome: "stale", currentRevision: run.currentRevision }
      }
      await db.executionRuns.update(run.id, {
        completionObligation: {
          ...obligation,
          closed: { kind, ref, at: now, revision: run.currentRevision },
        },
        updatedAt: now,
      })
      return { outcome: "closed", settled: false }
    }
  )
  if (result.outcome !== "closed") return result
  // The reconciler watches status and revision, not this field, so settle
  // here rather than wait for its next tick.
  return { outcome: "closed", settled: await maybeSettleDelegation(input.runId) }
}

/** True when someone already asked this delegation to stop. */
async function stopWasRequested(delegationRunId: string): Promise<boolean> {
  const events = await listExecutionRunEvents(delegationRunId)
  return events.some(
    (event) => event.type === "control.accepted" && event.payload.action === "stop"
  )
}

/** Every delegation that could still change, however many there are. */
async function openDelegations(): Promise<ExecutionRun[]> {
  return getDb()
    .executionRuns.where("status")
    .anyOf([...OPEN])
    .filter((run) => run.kind === "delegation")
    .toArray()
}

/**
 * Reconcile the open delegations, or only those of `runIds`.
 *
 * Called for all of them once at startup and on a timer, and for the affected
 * ones on Dexie change — the same triad `lib/issues/run/install.ts` uses, for
 * the same reason: the interesting case is the one where the process that
 * would have watched the transition was not running when it happened.
 *
 * One delegation that cannot be read or settled is reported and passed over.
 * It must not keep every later one from being looked at, tick after tick.
 */
export async function reconcileDelegationRuns(
  runIds?: ReadonlySet<string>
): Promise<{ synced: number; settled: number; errors: unknown[] }> {
  const ids = runIds ? [...runIds] : (await openDelegations()).map((run) => run.id)
  let synced = 0
  let settled = 0
  const errors: unknown[] = []
  const { announcePendingDeliveryOutcomes } = await import("./delivery-decision")
  for (const id of ids) {
    try {
      synced += await syncDelegationChildren(id)
      // An answer whose announcement did not land still reaches the handler
      // parked on it (ADR-0264 §4), before the root can settle under it.
      await announcePendingDeliveryOutcomes(id).catch(() => 0)
      if (await maybeSettleDelegation(id)) settled += 1
    } catch (error) {
      errors.push(error)
    }
  }
  if (!runIds) {
    // Handoffs and delivery decisions past their due time read as overdue
    // within a tick, not only after a restart.
    const { markOverdueParkedInterrupts } = await import("./delegation-handoff")
    await markOverdueParkedInterrupts().catch(() => 0)
  }
  return { synced, settled, errors }
}

/**
 * What the reconciler depends on, per open delegation. Reads the unfinished
 * runs and the children of open delegations only: history grows without bound
 * and has nothing left to decide.
 */
async function readDelegationSignatures(): Promise<Map<string, string>> {
  const open = await openDelegations()
  // A child changing state is the usual trigger, and the delegation itself
  // changing is how a recorded `stop` (or a fresh accept) reaches the
  // reconciler as soon as the user acted.
  const signatures = new Map(open.map((run) => [run.id, [`${run.status}:${run.currentRevision}`]]))
  const children = await getDb()
    .executionRuns.where("parentRunId")
    .anyOf([...signatures.keys()])
    .toArray()
  for (const child of children) {
    signatures.get(child.parentRunId!)?.push(`${child.id}:${child.status}`)
  }
  return new Map([...signatures].map(([id, parts]) => [id, parts.join("|")]))
}

export interface InstallDelegationBridgeOptions {
  intervalMs?: number
  onError?: (error: unknown) => void
}

/**
 * Wire the reconciler to its three triggers and return the disposer.
 */
export function installDelegationBridge(options: InstallDelegationBridgeOptions = {}): () => void {
  let disposed = false
  let running = false
  let timer: ReturnType<typeof setTimeout> | null = null
  /** What the next pass has to look at. */
  let due: Set<string> | "all" = "all"
  const onError = options.onError ?? (() => undefined)

  const drain = async () => {
    // One pass at a time: a change fired BY the reconciler must not re-enter
    // it. What arrives meanwhile stays due and gets its own pass.
    if (disposed || running || (due !== "all" && due.size === 0)) return
    const batch = due
    due = new Set()
    running = true
    try {
      const { errors } = await reconcileDelegationRuns(batch === "all" ? undefined : batch)
      errors.forEach(onError)
    } catch (error) {
      onError(error)
    } finally {
      running = false
    }
    schedule()
  }
  const schedule = () => {
    if (disposed || running || timer || (due !== "all" && due.size === 0)) return
    timer = setTimeout(() => {
      timer = null
      void drain()
    }, RECONCILE_DELAY_MS)
  }
  const reconcileAll = () => {
    due = "all"
    void drain()
  }

  let unsubscribe: (() => void) | null = null
  let seen = new Map<string, string>()
  try {
    // `Dexie.liveQuery`, not a named `liveQuery` import: dexie's CJS build
    // makes `liveQuery` non-enumerable and SWC's wildcard interop drops it
    // the moment a module also imports the `Dexie` default.
    const subscription = Dexie.liveQuery(readDelegationSignatures).subscribe({
      next: (signatures) => {
        for (const [id, signature] of signatures) {
          if (due !== "all" && seen.get(id) !== signature) due.add(id)
        }
        seen = signatures
        schedule()
      },
      error: onError,
    })
    unsubscribe = () => subscription.unsubscribe()
  } catch (error) {
    onError(error)
  }

  const interval = setInterval(reconcileAll, options.intervalMs ?? DELEGATION_RECONCILE_INTERVAL_MS)
  // Reload recovery: settle whatever finished while we were away.
  reconcileAll()

  return () => {
    if (disposed) return
    disposed = true
    if (timer) clearTimeout(timer)
    clearInterval(interval)
    unsubscribe?.()
  }
}
