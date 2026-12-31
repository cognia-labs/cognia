import type { SideEffectClass } from "@cognia/agent"
import type { ResolvedCaller } from "@/lib/ai/agent/execution/delegation/dispatch-run"
import type { PluginSubagentDef } from "@cognia/plugin-contract/types/plugin/plugin-subagent"
import { startLeaseHeartbeat } from "@/lib/runtime/lease-heartbeat"

export type BackgroundTaskHost = "renderer" | "cli"
/**
 * `shell-job` and `monitor` are the outbox's two kinds that are not runs
 * (ADR-0249, ADR-0252 §9): an agent-started background shell or watch whose
 * end is owed to the conversation that started it. They store their own
 * status and carry the supervisor's facts in `job`.
 *
 * `squad-handoff` is a Squad run a room member handed work to (ADR-0252 §4):
 * its end is owed to that member, in the room. Written once, settled, by the
 * squads module, with its facts in `squadHandoff`; it stores its own status.
 */
export type BackgroundTaskKind =
  "subagent" | "plugin-agent" | "team-delegation" | "shell-job" | "monitor" | "squad-handoff"
export type BackgroundTaskStatus = "running" | "done" | "error" | "interrupted"

/**
 * Parent-session delivery state for a settled run's result re-injection:
 * `pending` (settled, not yet deliverable), `delivered` (injected into the
 * parent chat), `notified` (surfaced via notification only), `orphaned`
 * (parent session no longer exists), `skipped` (owed nothing here: a job the
 * agent asked not to hear from, stopped itself, or whose watch already
 * returned its outcome inline, ADR-0249 §5; or one another device or the Host
 * brain claimed the delivery of, §7).
 */
export type BackgroundTaskDeliveryState =
  "pending" | "delivered" | "notified" | "orphaned" | "skipped"

/** Who ended a background shell before it exited on its own. */
export type BackgroundJobStopCause = "agent" | "person" | "owner" | "shutdown" | "expired"

/**
 * What the job supervisor reported about a `shell-job` or `monitor` entry's
 * end. A shell carries its exit; a monitor its verdict.
 */
export type BackgroundJobSettlementFacts =
  | {
      kind: "shell-job"
      /** The run that started it, when the send named one. */
      runId?: string
      status: "exited" | "killed" | "interrupted" | "failed"
      exitCode?: number
      command: string
      /** A bounded tail of the output; the full log stays in `bash_output`. */
      outputTail?: string
      notify: "on_exit" | "none"
      stoppedBy?: BackgroundJobStopCause
    }
  | {
      kind: "monitor"
      runId?: string
      status: "fired" | "unsatisfiable" | "cancelled" | "expired"
      condition: string
      detail?: string
      /** The blocking `Monitor` call already returned this outcome. */
      deliveredInline: boolean
    }

/** What a `squad-handoff` entry reports: whose hand-off it was, and how its attempt ended. */
export interface BackgroundSquadHandoffFacts {
  /** The room member who proposed it; the result is delivered to them. */
  proposerId: string
  /** The proposal (the member's `room_handoff_to_squad` call). */
  toolUseId: string
  squadId: string
  squadName: string
  /** `execution:delegation:room-handoff:<toolUseId>`. */
  delegationRunId: string
  /** The attempt's execution run id (`execution:team:<runId>`). */
  squadRunId: string
  outcome: "completed" | "failed" | "cancelled"
}

export interface BackgroundTaskUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  totalCostUsd?: number
}

/** Replay proof owned by the dispatch adapter, not inferred from tool names. */
export interface BackgroundDispatchRecovery {
  version: 1
  phase: "accepted" | "dispatched"
  namespaceId: string
  hostId: string
  contextFingerprint: string
  executionSessionId: string
  caller: ResolvedCaller
  target: PluginSubagentDef
  sideEffect: SideEffectClass
}

export interface BackgroundTaskJournalRecord {
  /** Renderer execution ownership; persisted without another table or index. */
  ownerLease?: { ownerId: string; epoch: number; expiresAt: number }
  cancelRequestedAt?: number
  recovery?: BackgroundDispatchRecovery
  runId: string
  kind: BackgroundTaskKind
  subagentId: string
  prompt: string
  sessionId: string
  /**
   * The root of `sessionId` when that is itself an ephemeral subagent session
   * (`lib/ai/agent/team/root-session.ts`). Persisted because the parent's
   * in-memory route is gone after a restart, and a re-dispatched grandchild
   * must still surface its approvals in the session the user looks at.
   */
  rootSessionId?: string
  /** Owning parent execution run id when launched under a run tree. */
  parentExecutionRunId?: string
  host: BackgroundTaskHost
  /**
   * For a renderer entry this is a read model: the entry stores no status, its
   * run's `execution:job:<runId>` row is the status (ADR-0252 §2), read back by
   * `listBackgroundTaskRecords` / `getBackgroundTaskRecord`. A CLI-host entry
   * stores it (the CLI journal has no execution runs).
   */
  status: BackgroundTaskStatus
  startedAt: number
  /** When the result was recorded: the outbox's own "settled" fact. */
  settledAt?: number
  /**
   * When the host stopped before the result arrived (boot reconciliation).
   * The run row reads `cancelled`; this is what tells an interruption from a
   * cancel, so only interrupted work is offered for replay.
   */
  interruptedAt?: number
  resultText?: string
  error?: string
  usage?: BackgroundTaskUsage
  // ── Optional, non-indexed extensions (no Dexie schema bump required) ──────
  /** Foreground dispatches are journaled too; absent ≡ "background" (legacy rows). */
  mode?: "foreground" | "background"
  /** Tool-loop flag of the original dispatch — needed to re-dispatch faithfully. */
  toolsEnabled?: boolean
  /** Explicit per-dispatch model override, preserved on rerun. */
  model?: string
  /** Last successful collect (results stay collectable; rows prune by age/cap). */
  collectedAt?: number
  /** Parent re-injection state for settled done|error rows. */
  deliveryId?: string
  deliveryState?: BackgroundTaskDeliveryState
  deliveredAt?: number
  /** Provenance: this row is a resume/re-run of that run. */
  resumeOfRunId?: string
  /** Set on the ORIGINAL row when a resume/re-run was dispatched from it. */
  resumedByRunId?: string
  /** Chained auto-resume attempt counter (crash-loop cap; 0/absent = fresh). */
  resumeAttempt?: number
  /** Owning plugin for plugin-agent runs (cancelByPlugin selector). */
  pluginId?: string
  /** Optional human label (plugin-agent / team-delegation rows). */
  label?: string
  /** The supervisor's facts for a `shell-job` or `monitor` entry. */
  job?: BackgroundJobSettlementFacts
  /** A `squad-handoff` entry's facts. */
  squadHandoff?: BackgroundSquadHandoffFacts
}

/** Journal fields mutable after start (settle + post-settle bookkeeping). */
export type BackgroundTaskJournalPatch = Partial<
  Pick<
    BackgroundTaskJournalRecord,
    | "status"
    | "settledAt"
    | "interruptedAt"
    | "resultText"
    | "error"
    | "usage"
    | "collectedAt"
    | "deliveryId"
    | "deliveryState"
    | "deliveredAt"
    | "resumedByRunId"
    | "cancelRequestedAt"
  >
>

export interface BackgroundTaskJournalProjection {
  text: string
  error?: string
  /** True when the run stopped due to cancellation/interruption rather than completion or failure. */
  interrupted?: boolean
  /** True when a remote task paused awaiting user input/auth and has NOT settled yet (ADV05). */
  waiting?: boolean
  usage?: BackgroundTaskUsage
}

export interface BackgroundTaskJournalWriter {
  renewLease?(runId: string): Promise<boolean>
  leaseIntervalMs?: number
  recordStart(record: BackgroundTaskJournalRecord): void | Promise<void>
  recordSettle(runId: string, patch: BackgroundTaskJournalPatch): void | Promise<void>
}

export interface BackgroundTaskJournal extends BackgroundTaskJournalWriter {
  list(): Promise<BackgroundTaskJournalRecord[]>
  get(runId: string): Promise<BackgroundTaskJournalRecord | undefined>
  update(runId: string, patch: BackgroundTaskJournalPatch): void | Promise<void>
  clearSettled(): void | Promise<void>
}

export type BackgroundTaskStartMeta = Omit<
  BackgroundTaskJournalRecord,
  | "runId"
  | "status"
  | "settledAt"
  | "interruptedAt"
  | "resultText"
  | "error"
  | "usage"
  | "collectedAt"
  | "deliveryId"
  | "deliveryState"
  | "deliveredAt"
  | "resumedByRunId"
>

export interface BackgroundTaskListEntry extends BackgroundTaskJournalRecord {
  cancelled?: boolean
}

/** Terminal payload handed to {@link BackgroundTaskRegistryOptions.onSettle}. */
export interface BackgroundTaskSettleInfo {
  status: "done" | "error"
  settledAt: number
  resultText?: string
  error?: string
  interrupted?: boolean
  usage?: BackgroundTaskUsage
}

export interface BackgroundTaskRegistryOptions<T> {
  journal?: BackgroundTaskJournalWriter
  projectForJournal: (value: T) => BackgroundTaskJournalProjection
  now?: () => number
  /** Stop local progress observers without publishing an uncommitted result. */
  onDiscard?: (runId: string) => void
  /**
   * Best-effort terminal hook fired when a tracked run settles (done | error).
   * Receives the settle payload directly — never races the async journal
   * write. A throwing listener is swallowed; the lifecycle contract holds.
   */
  onSettle?: (
    runId: string,
    meta: BackgroundTaskStartMeta,
    settle: BackgroundTaskSettleInfo
  ) => void
  /**
   * The value a run paused at an external agent has once that ends, for whoever
   * collects it then. Without it a pause is collected like any other result.
   */
  resultOfSettlement?: (runId: string, settle: BackgroundTaskSettleInfo) => T
}

export interface BackgroundTaskControls {
  cancel?: () => void | Promise<void>
  /** Ownership loss aborts execution without trying to cancel the new owner. */
  onLeaseLost?: () => void
}

interface Entry<T> {
  promise: Promise<T>
  meta: BackgroundTaskStartMeta
  status: BackgroundTaskStatus
  settledAt?: number
  resultText?: string
  error?: string
  usage?: BackgroundTaskUsage
  controls?: BackgroundTaskControls
  cancelled?: boolean
  /** The promise resolved with a pause, not with an end: see `settleWaiting`. */
  waiting?: boolean
  stopLease?: () => void
}

const INTERRUPTED_ERROR = "Background task interrupted because its host process stopped."

export class BackgroundTaskRegistry<T> {
  private readonly runs = new Map<string, Entry<T>>()
  private readonly projectForJournal: (value: T) => BackgroundTaskJournalProjection
  private readonly journal?: BackgroundTaskJournalWriter
  private readonly now: () => number
  private readonly onDiscard?: (runId: string) => void
  private readonly onSettle?: (
    runId: string,
    meta: BackgroundTaskStartMeta,
    settle: BackgroundTaskSettleInfo
  ) => void

  private readonly resultOfSettlement?: (runId: string, settle: BackgroundTaskSettleInfo) => T

  constructor(options: BackgroundTaskRegistryOptions<T>) {
    this.projectForJournal = options.projectForJournal
    this.journal = options.journal
    this.now = options.now ?? Date.now
    this.onDiscard = options.onDiscard
    this.onSettle = options.onSettle
    this.resultOfSettlement = options.resultOfSettlement
  }

  start(
    runId: string,
    meta: BackgroundTaskStartMeta,
    promise: Promise<T>,
    controls?: BackgroundTaskControls
  ): void {
    if (this.runs.has(runId)) {
      void promise.catch(() => undefined)
      throw new Error("Background run already tracked")
    }
    if (this.journal?.renewLease) {
      const journal = this.journal
      let admissionCommitted = false
      // Admission precedes settlement even for an already-resolved producer.
      // Attach rejection handling immediately while the storage write is pending.
      const outcome = promise.then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      )
      let admitted: Promise<void>
      try {
        admitted = Promise.resolve(journal.recordStart({ runId, ...meta, status: "running" }))
      } catch (error) {
        admitted = Promise.reject(error)
      }
      admitted = admitted.catch((error) => {
        if (controls?.onLeaseLost) controls.onLeaseLost()
        else
          void Promise.resolve()
            .then(() => controls?.cancel?.())
            .catch(() => undefined)
        throw error
      })
      const execution = admitted.then(async () => {
        admissionCommitted = true
        const result = await outcome
        if ("error" in result) throw result.error
        return result.value
      })
      this.startAccepted(
        runId,
        meta,
        execution,
        {
          ...journal,
          recordSettle: (id, patch) => {
            if (!admissionCommitted) throw new Error("Background admission did not commit")
            return journal.recordSettle(id, patch)
          },
        },
        controls
      )
      return
    }
    this.track(runId, meta, promise, controls, true)
  }

  /** The caller already committed admission; settlement must precede delivery. */
  startAccepted(
    runId: string,
    meta: BackgroundTaskStartMeta,
    promise: Promise<T>,
    journal: BackgroundTaskJournalWriter,
    controls?: BackgroundTaskControls
  ): void {
    if (this.runs.has(runId)) {
      void promise.catch(() => undefined)
      throw new Error("Background run already tracked")
    }
    let settlementCommitted = false
    let ownershipLost = false
    let rejectOwnership!: (error: Error) => void
    const loss = new Promise<never>((_, reject) => {
      rejectOwnership = reject
    })
    const stopLease = journal.renewLease
      ? startLeaseHeartbeat({
          intervalMs: journal.leaseIntervalMs ?? 20_000,
          renew: async () => ((await journal.renewLease!(runId)) ? "renewed" : "lost"),
          onLeaseLost: () => {
            ownershipLost = true
            rejectOwnership(new Error("Background task ownership lost"))
            if (controls?.onLeaseLost) controls.onLeaseLost()
            else
              void Promise.resolve()
                .then(() => controls?.cancel?.())
                .catch(() => undefined)
          },
        })
      : () => {}
    const committed = Promise.race([promise, loss])
      .then(
        async (value) => {
          if (ownershipLost) throw new Error("Background task ownership lost")
          const projection = this.projectForJournal(value)
          if (projection.waiting) {
            // Remote task is paused awaiting input/auth (ADV05): keep the
            // outbox entry unsettled instead of falsely marking it `done`.
            return value
          }
          await journal.recordSettle(runId, {
            status: projection.error ? "error" : "done",
            settledAt: this.now(),
            resultText: projection.text,
            ...(projection.error ? { error: projection.error } : {}),
            ...(projection.usage ? { usage: projection.usage } : {}),
          })
          settlementCommitted = true
          return value
        },
        async (error) => {
          if (ownershipLost) throw error
          await journal.recordSettle(runId, {
            status: "error",
            settledAt: this.now(),
            error: errorMessage(error),
          })
          settlementCommitted = true
          throw error
        }
      )
      .finally(stopLease)
    this.track(runId, meta, committed, controls, false, () => settlementCommitted)
    this.runs.get(runId)!.stopLease = stopLease
  }

  private track(
    runId: string,
    meta: BackgroundTaskStartMeta,
    promise: Promise<T>,
    controls: BackgroundTaskControls | undefined,
    writeJournal: boolean,
    failureCommitted: () => boolean = () => false
  ): void {
    const entry: Entry<T> = {
      promise,
      meta,
      status: "running",
      ...(controls ? { controls } : {}),
    }
    this.runs.set(runId, entry)
    if (writeJournal)
      this.writeJournal(() =>
        this.journal?.recordStart({
          runId,
          ...meta,
          status: "running",
        })
      )

    promise.then(
      (value) => {
        const projection = this.projectForJournal(value)
        if (projection.waiting) {
          // Remote task paused awaiting user input/auth (ADV05): do not mark
          // the background record `done` or emit a completion settlement.
          entry.waiting = true
          entry.resultText = projection.text
          entry.usage = projection.usage
          return
        }
        const settledAt = this.now()
        // A run whose promise RESOLVES with an error-shaped projection (the
        // dispatch path never rejects) settles as "error", not "done" — the
        // journal must be honest for collect/delivery/UI consumers.
        const status = projection.error ? ("error" as const) : ("done" as const)
        entry.status = status
        entry.settledAt = settledAt
        entry.resultText = projection.text
        if (projection.error) entry.error = projection.error
        entry.usage = projection.usage
        const journalSettle = {
          status,
          settledAt,
          resultText: projection.text,
          ...(projection.error ? { error: projection.error } : {}),
          ...(projection.usage ? { usage: projection.usage } : {}),
        }
        const settle: BackgroundTaskSettleInfo = {
          ...journalSettle,
          ...(projection.interrupted ? { interrupted: true } : {}),
        }
        if (writeJournal) this.writeJournal(() => this.journal?.recordSettle(runId, journalSettle))
        this.fireOnSettle(runId, meta, settle)
      },
      (error) => {
        const message = errorMessage(error)
        const settledAt = this.now()
        entry.status = "error"
        entry.settledAt = settledAt
        entry.error = message
        if (writeJournal)
          this.writeJournal(() =>
            this.journal?.recordSettle(runId, {
              status: "error",
              settledAt,
              error: message,
            })
          )
        if (writeJournal || failureCommitted())
          this.fireOnSettle(runId, meta, { status: "error", settledAt, error: message })
        else {
          try {
            this.onDiscard?.(runId)
          } catch {
            // Local observers cannot turn a rejected result into a delivery.
          }
        }
      }
    )
  }

  has(runId: string): boolean {
    return this.runs.has(runId)
  }

  /** Inspect live run metadata without consuming or mutating the entry. */
  peekMeta(runId: string): BackgroundTaskStartMeta | undefined {
    return this.runs.get(runId)?.meta
  }

  /**
   * Take a run's result, which ends its tracking here. A run that is paused
   * answers with the pause and stays: its result is still to come.
   */
  async collect(
    runId: string,
    options?: { authorize?: (meta: BackgroundTaskStartMeta) => boolean | Promise<boolean> }
  ): Promise<T | undefined> {
    const entry = this.runs.get(runId)
    if (!entry) return undefined
    if (options?.authorize && !(await options.authorize(entry.meta))) return undefined
    try {
      return await entry.promise
    } finally {
      const paused = this.resultOfSettlement && entry.waiting && entry.status === "running"
      if (!paused && this.runs.get(runId) === entry) this.runs.delete(runId)
    }
  }

  list(): BackgroundTaskListEntry[] {
    return [...this.runs.entries()].map(([runId, entry]) => ({
      runId,
      ...entry.meta,
      status: entry.status,
      ...(entry.settledAt !== undefined ? { settledAt: entry.settledAt } : {}),
      ...(entry.resultText !== undefined ? { resultText: entry.resultText } : {}),
      ...(entry.error !== undefined ? { error: entry.error } : {}),
      ...(entry.usage !== undefined ? { usage: entry.usage } : {}),
      ...(entry.cancelled ? { cancelled: entry.cancelled } : {}),
    }))
  }

  countRunning(): number {
    let count = 0
    for (const entry of this.runs.values()) {
      if (entry.status === "running") count += 1
    }
    return count
  }

  /**
   * Settle an unsettled waiting entry once its parked external task finishes
   * or is cancelled via generic job controls (ADV05/O1).
   */
  settleWaiting(
    runId: string,
    patch: { status: "done" | "error"; resultText?: string; error?: string; interrupted?: boolean }
  ): boolean {
    const entry = this.runs.get(runId)
    if (!entry || entry.status !== "running") return false
    const settledAt = this.now()
    entry.status = patch.status
    entry.settledAt = settledAt
    if (patch.resultText !== undefined) entry.resultText = patch.resultText
    if (patch.error !== undefined) entry.error = patch.error
    const settle: BackgroundTaskSettleInfo = {
      status: patch.status,
      settledAt,
      ...(patch.resultText !== undefined ? { resultText: patch.resultText } : {}),
      ...(patch.error !== undefined ? { error: patch.error } : {}),
      ...(patch.interrupted ? { interrupted: true } : {}),
    }
    if (this.resultOfSettlement) {
      entry.promise = Promise.resolve(this.resultOfSettlement(runId, settle))
    }
    this.fireOnSettle(runId, entry.meta, settle)
    return true
  }

  cancel(runId: string): boolean {
    const requested = this.requestCancellation(runId)
    return typeof requested === "boolean" ? requested : true
  }

  /** Await the durable cancellation receipt before a caller announces success. */
  async cancelAndWait(runId: string): Promise<boolean> {
    return this.requestCancellation(runId)
  }

  private requestCancellation(runId: string): boolean | Promise<boolean> {
    const entry = this.runs.get(runId)
    if (!entry || entry.status !== "running" || !entry.controls?.cancel) return false
    try {
      const requested = entry.controls.cancel()
      if (requested && typeof requested.then === "function") {
        return requested.then(
          () => {
            entry.cancelled = true
            return true
          },
          (error) => {
            entry.error = errorMessage(error)
            return false
          }
        )
      }
      entry.cancelled = true
      return true
    } catch (error) {
      entry.error = errorMessage(error)
      return false
    }
  }

  /** Cancel every running entry matching the predicate; returns the count. */
  cancelWhere(predicate: (entry: BackgroundTaskListEntry) => boolean): number {
    let cancelled = 0
    for (const entry of this.list()) {
      if (entry.status === "running" && predicate(entry) && this.cancel(entry.runId)) {
        cancelled += 1
      }
    }
    return cancelled
  }

  __clearForTesting(): void {
    for (const entry of this.runs.values()) entry.stopLease?.()
    this.runs.clear()
  }

  private fireOnSettle(
    runId: string,
    meta: BackgroundTaskStartMeta,
    settle: BackgroundTaskSettleInfo
  ): void {
    try {
      this.onSettle?.(runId, meta, settle)
    } catch {
      // Settle listeners are best-effort observers; never break the lifecycle.
    }
  }

  private writeJournal(write: () => void | Promise<void>): void {
    try {
      const maybePromise = write()
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
        ;(maybePromise as Promise<void>).catch(() => undefined)
      }
    } catch {
      // Journal writes are best-effort; task lifecycle must keep its old in-memory contract.
    }
  }
}

/**
 * Flip every `running` journal row to `interrupted` (host process restarted
 * mid-run). Returns the freshly transitioned records — with the patch applied —
 * so boot-time reconciliation (e.g. opt-in auto-resume) can act on THIS boot's
 * interruptions only, never on stale history.
 */
export async function interruptRunningTasks(
  journal: BackgroundTaskJournal,
  options: { now?: () => number } = {}
): Promise<BackgroundTaskJournalRecord[]> {
  const now = options.now ?? Date.now
  const records = await journal.list()
  const interrupted = await Promise.all(
    records
      .filter((record) => record.status === "running")
      .map(async (record) => {
        const patch = {
          status: "interrupted" as const,
          settledAt: now(),
          error: INTERRUPTED_ERROR,
        }
        await journal.update(record.runId, patch)
        return { ...record, ...patch }
      })
  )
  return interrupted
}

export function backgroundTaskInterruptedMessage(runId: string): string {
  return `Background run "${runId}" was interrupted before it finished.`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
