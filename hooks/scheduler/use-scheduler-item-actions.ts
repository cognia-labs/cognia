"use client"

/**
 * Run now / pause / resume / delete for any scheduled item, with an honest
 * answer every time.
 *
 * Both scheduler pages carried their own copy of this and both reported
 * failures only when a promise rejected. The app store answers "no" by
 * returning `false` / `null` rather than throwing, so a refused pause, a run
 * of a task that no longer existed and a failed delete all looked like
 * success, and success itself said nothing at all.
 *
 * A manual run's terminal reply can take minutes. Bind the optimistic state
 * to its request so overlapping scheduled executions cannot acknowledge it.
 */

import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import { z } from "zod"
import { computeBackoffDelay } from "@cognia/primitives"
import { nanoid } from "nanoid"
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { RECENT_RUN_REFRESH_INTERVAL_MS } from "./use-unified-recent-runs"

import { diagnoseCommandError } from "@/lib/diagnostics/adapters/from-command-error"
import { truncateInline } from "@/lib/error/serialize-error"
import { parseInvokeError } from "@/lib/tauri/command-error"
import { SchedulerApprovalCancelledError } from "@/lib/scheduler/errors"
import { getSchedulerSourceRegistry } from "@/lib/scheduler/sources/registry"
import { activeDatabaseName, activeDatabaseEpoch } from "@/lib/db/schema"
import { getActiveAccountContentCipher } from "@/lib/accounts/content-cipher"
import { accountDatabaseName } from "@/lib/runtime/account-database-name"
import { manualRunTargetWire } from "@/lib/scheduler/task-wire"
import type { ManualRunException } from "@/lib/scheduler/sources/app-task-mapper"
import { readPersistedStorageState, safeLocalStorageRemoveItem } from "@/stores/persist-storage"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { useSchedulerStore } from "@/stores/scheduler/scheduler-store"
import { getSchedulerDataSource } from "@/lib/scheduler/scheduler-data-source"
import {
  isUnsupportedSchedulerAction,
  schedulerPairingKey,
} from "@/lib/scheduler/scheduler-host-target"
import type {
  CreateScheduledTaskInput,
  ScheduledTask,
  TaskExecution,
  UpdateScheduledTaskInput,
} from "@/types/scheduler"
import {
  makeUnifiedId,
  parseUnifiedId,
  unifiedKindForTaskType,
  type UnifiedScheduledItem,
} from "@/types/scheduler/unified"
import { sourceArgs, taskArgs } from "@/lib/scheduler/sources/types"
import {
  matchesTaskPrecondition,
  sameActionDefinition,
  sameTaskRevision,
  taskActionTarget,
  taskOccurrenceTarget,
  type TaskActionTarget,
} from "@/lib/scheduler/task-revision"
import type { UnifiedExecutionRun } from "@/types/scheduler/unified-runs"

/** Kinds whose rows are `ScheduledTask`s in the app scheduler's own table. */
const APP_TABLE_KINDS: ReadonlySet<string> = new Set(["app", "plugin", "connector"])

export function isAppTableKind(kind: string | null | undefined): boolean {
  return Boolean(kind && APP_TABLE_KINDS.has(kind))
}

function usesManagedHost(item: UnifiedScheduledItem): boolean {
  return item.kind === "app" || item.kind === "plugin"
}

export function reviewedAppTask(
  item: UnifiedScheduledItem | null,
  tasks: ReadonlyMap<string, ScheduledTask>
) {
  if (!item?.actionTarget || !usesManagedHost(item)) return
  const task = tasks.get(item.sourceId)
  if (
    task &&
    matchesTaskPrecondition(task, item.actionTarget) &&
    task.nextRunAt?.getTime() === item.nextRunAt
  )
    return task
}

type ExecutionItem = Pick<UnifiedScheduledItem, "kind" | "sourceId" | "name">
const pairedIntent = z.strictObject({
  requestId: z.nanoid(),
  task: z.string().length(64),
  target: manualRunTargetWire.omit({ taskId: true }),
  active: z.boolean(),
})

type PairedStart = z.infer<typeof pairedIntent> & {
  host: string
  name?: string
  toastId: string | number
  inFlight?: Promise<TaskExecution | null | undefined>
  unconfirmed?: boolean
  receiptRead?: Promise<TaskExecution | null>
  receiptChecks: number
  nextReceiptCheck: number
}

// A refused retry cannot settle an earlier attempt whose reply was lost.
const pairedStarts = new Map<string, PairedStart>()
const MAX_AUTOMATIC_RECEIPT_CHECKS = 5

function pairedStartRefusal(error: unknown) {
  const parsed = parseInvokeError(error)
  if (isUnsupportedSchedulerAction(error)) return "hostUpdateRequired"
  switch (parsed.code) {
    case "contract_incompatible":
    case "unknown_command":
    case "command_renamed":
      return "hostUpdateRequired"
    case "not_paired":
      return "hostUnavailable"
    case "unauthenticated":
      return "unauthorized"
    case "missing_capability":
    case "missing_workspace_grant":
      return "forbidden"
    case "headless_host_required":
    case "headless_unsupported":
      return "executionUnavailable"
    case "contract_input_violation":
    case "idempotency_key_required":
    case "validation_failed":
    case "invalid_request":
    case "invalid_json_request":
    case "invalid_arguments":
    case "malformed_request":
    case "unsupported_media_type":
      return "invalidRequest"
  }
  const { code } = diagnoseCommandError(parsed)
  switch (code) {
    case "hostUpdateRequired":
    case "unauthorized":
    case "forbidden":
    case "permissionDenied":
    case "payloadTooLarge":
    case "rateLimited":
    case "executionUnavailable":
    case "hostDataUnavailable":
    case "workspaceUnresolved":
      return code
  }
}

function digestIdentity(scope: string, id: string) {
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify([scope, id]))))
}

function pairedStoragePrefix() {
  const database = activeDatabaseName()
  const account = getActiveAccountContentCipher(database)?.localAccountId
  const prefix = account ? accountDatabaseName(account) + ":" : ""
  return (
    prefix +
    "cognia.scheduler.pending-start:" +
    digestIdentity(database, schedulerPairingKey()) +
    ":"
  )
}

function restorePairedStarts(host: string) {
  let keys: string[]
  try {
    keys = Object.keys(window.localStorage)
  } catch {
    return
  }
  for (const key of keys) {
    if (!key.startsWith(host) || pairedStarts.has(key)) continue
    const stored = pairedIntent.safeParse(readPersistedStorageState(key, 1))
    if (!stored.success || key !== host + stored.data.requestId) continue
    pairedStarts.set(key, {
      ...stored.data,
      host,
      toastId: "manual-" + stored.data.requestId,
      unconfirmed: true,
      receiptChecks: 0,
      nextReceiptCheck: 0,
    })
  }
}

function pairedStart(item: UnifiedScheduledItem, toastId: string | number) {
  if (!usesManagedHost(item) || getSchedulerDataSource().host !== "remote") return
  if (!item.actionTarget) return "taskChanged" as const
  const host = pairedStoragePrefix()
  const task = digestIdentity(host, item.unifiedId)
  let previous: PairedStart | undefined
  for (const start of pairedStarts.values()) {
    if (start.host !== host || start.task !== task) continue
    if (sameActionDefinition(start.target, item.actionTarget)) {
      previous = start
      break
    }
    if (
      item.status === "expired" &&
      start.active &&
      start.target.expectedCreatedAt === item.actionTarget.expectedCreatedAt
    )
      previous = start
  }
  if (previous) {
    previous.toastId = toastId
    return previous
  }
  const intent = {
    requestId: nanoid(),
    task,
    target: item.actionTarget,
    active: item.status === "active",
  }
  const key = host + intent.requestId
  try {
    window.localStorage.setItem(key, JSON.stringify({ version: 1, state: intent }))
  } catch {
    return "requestNotSaved" as const
  }
  const start: PairedStart = {
    ...intent,
    host,
    name: item.name,
    toastId,
    receiptChecks: 0,
    nextReceiptCheck: 0,
  }
  pairedStarts.set(key, start)
  return start
}

function settlePairedStart(start: PairedStart) {
  const key = start.host + start.requestId
  if (pairedStarts.delete(key)) safeLocalStorageRemoveItem(key)
}

function isCurrentPairedStart(request: PairedStart) {
  return (
    pairedStarts.get(request.host + request.requestId) === request &&
    getSchedulerDataSource().host === "remote" &&
    request.host === pairedStoragePrefix()
  )
}

function readPairedReceipt(request: PairedStart) {
  if (request.receiptRead) return request.receiptRead
  const id = "manual-" + request.requestId
  request.receiptRead = getSchedulerDataSource()
    .getExecution(id, { receiptOnly: true })
    .then(
      (receipt) =>
        receipt?.id === id &&
        digestIdentity(
          request.host,
          makeUnifiedId(unifiedKindForTaskType(receipt.taskType), receipt.taskId)
        ) === request.task
          ? receipt
          : null,
      (error: unknown) => {
        if (pairedStartRefusal(error)) request.receiptChecks = MAX_AUTOMATIC_RECEIPT_CHECKS
        return null
      }
    )
    .finally(() => {
      delete request.receiptRead
      if (request.receiptChecks < MAX_AUTOMATIC_RECEIPT_CHECKS) {
        request.nextReceiptCheck =
          Date.now() +
          computeBackoffDelay(request.receiptChecks++, {
            baseDelayMs: RECENT_RUN_REFRESH_INTERVAL_MS,
            maxDelayMs: 60_000,
            jitter: { kind: "ratio", ratio: 0 },
          })
      }
    })
  return request.receiptRead
}

export type PendingItemAction = "starting" | "pausing" | "resuming" | "deleting"

/**
 * Whether a task's own notification will already say how a run ended, in a
 * toast (`notification-integration.ts` reads the same fields). Run now then
 * stays quiet about that outcome instead of saying it twice.
 */
export function taskAnnouncesOutcome(
  task: Pick<ScheduledTask, "notification"> | undefined,
  outcome: "complete" | "error"
): boolean {
  const notification = task?.notification
  if (!notification || !(notification.channels ?? []).includes("toast")) return false
  return outcome === "complete" ? notification.onComplete : notification.onError
}

export interface SchedulerItemActionsDeps {
  runTaskNow: (
    taskId: string,
    options: { requestId: string; target?: PairedStart["target"] }
  ) => Promise<TaskExecution | null>
  pauseTask: (taskId: string, target?: TaskActionTarget) => Promise<boolean>
  resumeTask: (
    taskId: string,
    target?: TaskActionTarget,
    options?: { source?: "user" }
  ) => Promise<boolean>
  deleteTask: (
    taskId: string,
    beforeDispatch?: () => void,
    target?: TaskActionTarget
  ) => Promise<boolean>
  /** Recent runs across kinds; a running one for the item ends `starting`. */
  runs: readonly UnifiedExecutionRun[]
  /** Opens a run's sheet by its unified id. */
  onOpenRun?: (runUnifiedId: string) => void
  /** The item's own notification already toasts this outcome (see {@link taskAnnouncesOutcome}). */
  announcesOutcome?: (item: ExecutionItem, outcome: "complete" | "error") => boolean
  /** Injected in tests. */
  registry?: ReturnType<typeof getSchedulerSourceRegistry>
}

export interface SchedulerItemActions {
  /** In-flight action per `unifiedId`. */
  pending: Readonly<Record<string, PendingItemAction>>
  runNow: (item: UnifiedScheduledItem, review?: ManualRunException) => void
  pause: (item: UnifiedScheduledItem) => void
  resume: (item: UnifiedScheduledItem) => void
  /** Delete without asking; the caller owns the confirmation. Resolves true on success. */
  remove: (item: UnifiedScheduledItem) => Promise<boolean>
}

function describe(error: unknown): string | undefined {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  return undefined
}

/** The store's own account of the last refusal, read right after it happened. */
function storeError(): string | undefined {
  return useSchedulerStore.getState().error ?? undefined
}

export function useCurrentActionHost() {
  const hostRevision = useSchedulerStore((state) => state.hostRevision)
  const epoch = useActiveDatabaseEpoch()
  return useCallback(
    () =>
      activeDatabaseEpoch() === epoch && useSchedulerStore.getState().hostRevision === hostRevision,
    [hostRevision, epoch]
  )
}

export function useSchedulerItemActions(deps: SchedulerItemActionsDeps): SchedulerItemActions {
  const t = useTranslations("scheduler")
  const tDiagnostic = useTranslations("diagnostics.code")
  const isCurrentHost = useCurrentActionHost()
  const tActions = useTranslations("scheduler.itemActions")
  const [pending, setPending] = useState<Record<string, PendingItemAction>>({})
  const [receiptAttempt, checkReceipt] = useState(0)
  const mounted = useRef(false)
  const starting = useRef(
    new Map<
      string,
      {
        item: UnifiedScheduledItem
        toastId: string | number
        runId: string
        request?: PairedStart
      }
    >()
  )
  const {
    runTaskNow,
    pauseTask,
    resumeTask,
    deleteTask,
    runs,
    onOpenRun,
    announcesOutcome,
    registry,
  } = deps

  const setItemPending = useCallback((id: string, action: PendingItemAction | null) => {
    setPending((prev) => {
      if (action === null) {
        if (!(id in prev)) return prev
        const next = { ...prev }
        delete next[id]
        return next
      }
      return prev[id] === action ? prev : { ...prev, [id]: action }
    })
  }, [])

  const viewRunAction = useCallback(
    (runUnifiedId: string) =>
      onOpenRun
        ? {
            label: tActions("viewRun"),
            onClick: () => {
              if (isCurrentHost()) onOpenRun(runUnifiedId)
            },
          }
        : undefined,
    [onOpenRun, tActions, isCurrentHost]
  )

  useEffect(() => {
    for (const [id, entry] of starting.current) {
      if (
        !runs.some(
          (run) =>
            run.itemUnifiedId === id && run.unifiedId === entry.runId && run.status === "running"
        )
      )
        continue
      if (entry.request) settlePairedStart(entry.request)
      starting.current.delete(id)
      setItemPending(id, null)
      toast.success(tActions("started", { name: entry.item.name }), {
        id: entry.toastId,
        action: viewRunAction(entry.runId),
      })
    }
  }, [runs, setItemPending, tActions, viewRunAction])

  useEffect(() => {
    const entries = starting.current
    mounted.current = true
    return () => {
      mounted.current = false
      for (const entry of entries.values()) toast.dismiss(entry.toastId)
      entries.clear()
    }
  }, [])

  const fail = useCallback(
    (item: ExecutionItem, description?: string, id?: string | number) => {
      if (!isCurrentHost()) return
      toast.error(t("actionFailed", { name: item.name }), {
        ...(id !== undefined ? { id } : {}),
        ...(description && item.kind !== "system" ? { description } : {}),
      })
    },
    [t, isCurrentHost]
  )

  const resolveSource = useCallback(
    (item: UnifiedScheduledItem) => (registry ?? getSchedulerSourceRegistry()).getSource(item.kind),
    [registry]
  )

  const reportExecution = useCallback(
    (
      item: ExecutionItem,
      execution: TaskExecution | null,
      toastId: string | number,
      stillStarting: boolean
    ) => {
      if (!execution) {
        fail(item, storeError(), toastId)
        return
      }
      // Held by the overlap policy behind a run in flight: nothing ran
      // yet, and the id is a placeholder no run sheet can open.
      if (execution.status === "pending") {
        toast.info(tActions("queued", { name: item.name }), { id: toastId })
        return
      }
      const runUnifiedId = makeUnifiedId(item.kind, execution.id)
      // Turned away before it ran (overlap skip, host cap) or stopped:
      // neither is a finished run, and no task notification says so.
      if (execution.status === "skipped" || execution.status === "cancelled") {
        const reason = execution.logs?.at(-1)?.message
        toast.warning(
          tActions(execution.status === "skipped" ? "skipped" : "cancelled", {
            name: item.name,
          }),
          {
            id: toastId,
            ...(reason ? { description: reason } : {}),
            action: viewRunAction(runUnifiedId),
          }
        )
        return
      }
      if (execution.status === "running") {
        if (stillStarting)
          toast.success(tActions("started", { name: item.name }), {
            id: toastId,
            action: viewRunAction(runUnifiedId),
          })
        return
      }
      const outcome = execution.status === "failed" ? "error" : "complete"
      if (announcesOutcome?.(item, outcome) && (outcome === "error" || stillStarting)) {
        // The task's own notification says it; one toast, not two.
        toast.dismiss(toastId)
        return
      }
      if (execution.status === "failed") {
        const summary = execution.error ? truncateInline(execution.error, 200) : undefined
        toast.error(tActions("runFailed", { name: item.name }), {
          id: toastId,
          ...(summary ? { description: summary } : {}),
          action: viewRunAction(runUnifiedId),
        })
      } else if (stillStarting) {
        // Finished before it was ever seen running: say it is done.
        toast.success(tActions("finished", { name: item.name }), {
          id: toastId,
          action: viewRunAction(runUnifiedId),
        })
      }
    },
    [announcesOutcome, fail, tActions, viewRunAction]
  )
  const recovered = useEffectEvent((request: PairedStart, execution: TaskExecution) => {
    reportExecution(
      {
        kind: unifiedKindForTaskType(execution.taskType),
        sourceId: execution.taskId,
        name: request.name ?? execution.taskName,
      },
      execution,
      request.toastId,
      true
    )
  })

  useEffect(() => {
    if (getSchedulerDataSource().host === "remote") restorePairedStarts(pairedStoragePrefix())
  }, [isCurrentHost])

  useEffect(() => {
    if (!pairedStarts.size) return
    if (getSchedulerDataSource().host !== "remote") return
    const host = pairedStoragePrefix()
    let active = true
    const timers = new Set<ReturnType<typeof setTimeout>>()
    for (const request of pairedStarts.values()) {
      if (request.host !== host) continue
      const current = () => active && isCurrentHost() && isCurrentPairedStart(request)
      const poll = async () => {
        if (!current()) return
        if (request.inFlight) await request.inFlight.catch(() => null)
        if (!current() || request.inFlight || !request.unconfirmed) return
        if (
          request.receiptRead ||
          (request.receiptChecks < MAX_AUTOMATIC_RECEIPT_CHECKS &&
            Date.now() >= request.nextReceiptCheck)
        ) {
          const receipt = await readPairedReceipt(request)
          if (!current() || request.inFlight) return
          if (receipt) {
            settlePairedStart(request)
            recovered(request, receipt)
            return
          }
        }
        if (request.receiptChecks >= MAX_AUTOMATIC_RECEIPT_CHECKS) return
        const timer = setTimeout(() => {
          timers.delete(timer)
          void poll()
        }, request.nextReceiptCheck - Date.now())
        timers.add(timer)
      }
      void poll()
    }
    return () => {
      active = false
      for (const timer of timers) clearTimeout(timer)
    }
  }, [isCurrentHost, receiptAttempt])

  const runNow = useCallback(
    (item: UnifiedScheduledItem, review?: ManualRunException) => {
      const id = item.unifiedId
      if (!isCurrentHost() || starting.current.has(id)) return
      const toastId = toast.loading(tActions("starting", { name: item.name }))
      const reviewed =
        item.actionTarget && isAppTableKind(item.kind)
          ? {
              ...item,
              actionTarget: {
                ...item.actionTarget,
                expectedNextRunAt:
                  item.nextRunAt === undefined ? null : new Date(item.nextRunAt).toISOString(),
                expectedManualException: review ?? null,
              },
            }
          : item
      const request = pairedStart(reviewed, toastId)
      if (typeof request === "string") {
        fail(item, tActions(request), toastId)
        return
      }
      const requestId = request?.requestId ?? nanoid()
      const entry = {
        item,
        toastId,
        request,
        runId: makeUnifiedId(item.kind, `manual-${requestId}`),
      }
      starting.current.set(id, entry)
      setItemPending(id, "starting")

      const clearStarting = () => {
        if (starting.current.get(id) !== entry) return
        starting.current.delete(id)
        setItemPending(id, null)
      }

      if (usesManagedHost(item)) {
        const dispatch = (target = reviewed.actionTarget) =>
          runTaskNow(item.sourceId, { requestId, target })
        const retry = async (start: PairedStart) => {
          const receipt = await readPairedReceipt(start)
          if (!isCurrentHost() || !isCurrentPairedStart(start)) return
          if (receipt) return receipt
          return sameActionDefinition(start.target, item.actionTarget)
            ? dispatch()
            : dispatch(start.target)
        }
        const result = request?.inFlight ?? (request?.unconfirmed ? retry(request) : dispatch())
        if (request) request.inFlight = result
        void result.then(
          (execution) => {
            if (execution === undefined) {
              if (request) delete request.inFlight
              if (mounted.current && starting.current.get(id) === entry) {
                clearStarting()
                toast.dismiss(toastId)
              }
              return
            }
            if (request) settlePairedStart(request)
            if (!mounted.current || !isCurrentHost()) return
            const stillStarting = starting.current.get(id) === entry
            clearStarting()
            reportExecution(item, execution, toastId, stillStarting)
          },
          (error: unknown) => {
            const refusal = request && pairedStartRefusal(error)
            if (request) {
              delete request.inFlight
              if (!refusal) request.unconfirmed = true
              else if (!request.unconfirmed) settlePairedStart(request)
            }
            if (!mounted.current || !isCurrentHost() || starting.current.get(id) !== entry) return
            clearStarting()
            const reason =
              refusal === "hostUpdateRequired"
                ? t("hostSupport.unsupportedOperation")
                : refusal
                  ? tDiagnostic(`${refusal}.label`)
                  : undefined
            if (request?.unconfirmed) {
              toast.warning(tActions("unconfirmed", { name: item.name }), {
                id: toastId,
                ...(reason && { description: reason }),
              })
              checkReceipt((n) => n + 1)
            } else {
              fail(item, reason ?? describe(error), toastId)
            }
          }
        )
        return
      }

      const source = resolveSource(item)
      if (!source) {
        clearStarting()
        fail(item, undefined, toastId)
        return
      }
      void source
        .runNow(...sourceArgs(reviewed))
        .then((result) => {
          if (!isCurrentHost() || starting.current.get(id) !== entry) return
          clearStarting()
          if (result?.status === "failed") {
            fail(item, result.reason, toastId)
            return
          }
          if (result?.status === "skipped") {
            let description = result.reason
            if (description === "disabled") description = tActions("disabled")
            else if (description === "not-due") description = tActions("notDue")
            else if (description === "already-running") description = tActions("alreadyRunning")
            else if (description === "changed") description = tActions("taskChanged")
            toast.warning(tActions("skipped", { name: item.name }), { id: toastId, description })
            return
          }
          if (result?.status === "completed" && result.unrecorded?.length) {
            toast.warning(tActions("finished", { name: item.name }), {
              id: toastId,
              description: tActions("backupUnrecorded", { count: result.unrecorded.length }),
            })
            return
          }
          toast.success(
            tActions(result?.status === "completed" ? "finished" : "accepted", { name: item.name }),
            { id: toastId }
          )
        })
        .catch((error: unknown) => {
          clearStarting()
          fail(item, describe(error), toastId)
        })
    },
    [
      isCurrentHost,
      reportExecution,
      fail,
      resolveSource,
      runTaskNow,
      setItemPending,
      tActions,
      t,
      tDiagnostic,
    ]
  )

  const toggle = useCallback(
    (item: UnifiedScheduledItem, action: "pause" | "resume") => {
      const id = item.unifiedId
      if (!isCurrentHost()) return
      setItemPending(id, action === "pause" ? "pausing" : "resuming")
      const done = tActions(action === "pause" ? "paused" : "resumed", { name: item.name })
      const [taskId, target] = taskArgs(item)
      const attempt: Promise<void> = usesManagedHost(item)
        ? (action === "pause"
            ? pauseTask(taskId, target)
            : resumeTask(taskId, target, { source: "user" })
          ).then((ok) => {
            if (!ok) throw new Error(storeError() ?? "")
          })
        : (() => {
            const source = resolveSource(item)
            return source ? source[action](...sourceArgs(item)) : Promise.reject(new Error(""))
          })()
      void attempt
        .then(() => {
          if (isCurrentHost()) toast.success(done)
        })
        .catch((error: unknown) => fail(item, describe(error) || undefined))
        .finally(() => setItemPending(id, null))
    },
    [isCurrentHost, fail, pauseTask, resolveSource, resumeTask, setItemPending, tActions]
  )

  const pause = useCallback((item: UnifiedScheduledItem) => toggle(item, "pause"), [toggle])
  const resume = useCallback((item: UnifiedScheduledItem) => toggle(item, "resume"), [toggle])

  const remove = useCallback(
    async (item: UnifiedScheduledItem): Promise<boolean> => {
      const id = item.unifiedId
      if (!isCurrentHost()) return false
      setItemPending(id, "deleting")
      try {
        if (usesManagedHost(item)) {
          const ok = await deleteTask(item.sourceId, undefined, item.actionTarget)
          if (!ok) throw new Error(storeError() ?? "")
        } else {
          const source = resolveSource(item)
          if (!source) throw new Error("")
          await source.delete(...sourceArgs(item))
        }
        if (!isCurrentHost()) return false
        toast.success(tActions("deleted", { name: item.name }))
        return true
      } catch (error) {
        if (!(error instanceof SchedulerApprovalCancelledError))
          fail(item, describe(error) || undefined)
        return false
      } finally {
        setItemPending(id, null)
      }
    },
    [isCurrentHost, deleteTask, fail, resolveSource, setItemPending, tActions]
  )

  return { pending, runNow, pause, resume, remove }
}

type SchedulerRunActionsDeps = Pick<
  ReturnType<typeof useSchedulerStore.getState>,
  "cancelExecution" | "resendExecutionNotification"
> & {
  scopedItemIds: ReadonlySet<string>
  scopedRuns: readonly UnifiedExecutionRun[]
}

function runTarget(
  run: UnifiedExecutionRun,
  scopedItemIds: ReadonlySet<string>,
  scopedRuns: readonly UnifiedExecutionRun[]
) {
  const execution = parseUnifiedId(run.unifiedId)
  const owner = parseUnifiedId(run.itemUnifiedId)
  if (
    !owner ||
    !execution ||
    !isAppTableKind(run.kind) ||
    run.origin.tableName !== "scheduledTaskRuns" ||
    owner.kind !== run.kind ||
    execution.kind !== run.kind ||
    execution.sourceId !== run.origin.nativeId ||
    !scopedItemIds.has(run.itemUnifiedId) ||
    scopedRuns.some(
      (row) =>
        row.unifiedId === run.unifiedId &&
        (row.itemUnifiedId !== run.itemUnifiedId || row.runRevision !== run.runRevision)
    )
  )
    return null
  return {
    executionId: execution.sourceId,
    taskId: owner.sourceId,
    local: run.kind === "connector",
  }
}

export function useSchedulerRunActions({
  scopedItemIds,
  scopedRuns,
  cancelExecution,
  resendExecutionNotification,
}: SchedulerRunActionsDeps) {
  const t = useTranslations("scheduler")
  const isCurrentHost = useCurrentActionHost()
  const handleCancelRun = useCallback(
    async (run: UnifiedExecutionRun) => {
      if (!isCurrentHost()) return
      const target = runTarget(run, scopedItemIds, scopedRuns)
      if (!target) {
        toast.error(t("cancelRunUnreachable"))
        return
      }
      const args = [target.executionId, target.taskId, target.local] as const
      const outcome = await (run.runRevision === undefined
        ? cancelExecution(...args)
        : cancelExecution(...args, run.runRevision))
      if (!isCurrentHost()) return
      if (outcome.cancelled) toast.success(t("cancelRunSuccess"))
      else if (outcome.reason === "requested") toast.info(t("cancelRunRequested"))
      else if (outcome.reason === "already-settled") toast.info(t("cancelRunAlreadyFinished"))
      else if (outcome.reason === "unsupported-on-remote")
        toast.error(t("cancelRunRemoteUnsupported"))
      else toast.error(t("cancelRunUnreachable"))
    },
    [cancelExecution, t, scopedItemIds, scopedRuns, isCurrentHost]
  )
  const handleCancelRunId = useCallback(
    (runUnifiedId: string) => {
      const run = scopedRuns.find((candidate) => candidate.unifiedId === runUnifiedId)
      if (run) void handleCancelRun(run)
    },
    [scopedRuns, handleCancelRun]
  )
  const handleResendNotification = useCallback(
    async (run: UnifiedExecutionRun) => {
      if (!isCurrentHost()) return
      const target = runTarget(run, scopedItemIds, scopedRuns)
      if (!target) {
        toast.error(t("delivery.resendFailed"))
        return
      }
      const outcome = await resendExecutionNotification(
        target.executionId,
        {
          expectedTaskId: target.taskId,
          failedOnly: true,
          ...(run.runRevision !== undefined ? { expectedRunRevision: run.runRevision } : {}),
        },
        target.local
      ).catch((error: unknown) => {
        if (error instanceof SchedulerApprovalCancelledError) return null
        throw error
      })
      if (!outcome || !isCurrentHost()) return
      const attempt = outcome.attemptDelivery
      if (!outcome.ok && outcome.reason === "unsupported-on-remote")
        toast.error(t("delivery.resendRemoteUnsupported"))
      else if (!outcome.ok && outcome.skipReason)
        toast.info(
          t("delivery.resendSkipped", { reason: t(`delivery.reasons.${outcome.skipReason}`) })
        )
      else if (!outcome.ok && outcome.reason === "no-channels")
        toast.info(t("delivery.resendNoChannels"))
      else if (
        attempt?.status === "queued" ||
        attempt?.status === "unknown" ||
        attempt?.status === "skipped"
      )
        toast.info(t(`delivery.statuses.${attempt.status}`))
      else if (attempt?.status === "partial") toast.warning(t("delivery.statuses.partial"))
      else if (outcome.ok) toast.success(t("delivery.resendSuccess"))
      else if (outcome.error) toast.error(t("delivery.resendFailedWith", { error: outcome.error }))
      else toast.error(t("delivery.resendFailed"))
    },
    [resendExecutionNotification, t, scopedItemIds, scopedRuns, isCurrentHost]
  )
  return { handleCancelRun, handleCancelRunId, handleResendNotification }
}

type SchedulerTaskActionsDeps = Pick<
  ReturnType<typeof useSchedulerStore.getState>,
  | "updateTask"
  | "cloneTask"
  | "skipNextOccurrence"
  | "rescheduleNextOccurrence"
  | "loadMoreExecutions"
> & {
  selectedAppTask?: ScheduledTask | null
  onEditRefused?: (payload: ScheduledTask["payload"], error?: string) => void
  onEditClosed?: () => void
  openDraft: (input: Partial<CreateScheduledTaskInput>, summary?: string) => void
}

export function useSchedulerTaskActions({
  selectedAppTask,
  updateTask,
  onEditRefused,
  onEditClosed,
  openDraft,
  cloneTask,
  skipNextOccurrence,
  rescheduleNextOccurrence,
  loadMoreExecutions,
}: SchedulerTaskActionsDeps) {
  const t = useTranslations("scheduler")
  const isCurrentHost = useCurrentActionHost()
  const [dialog, setDialog] = useState<{ kind: "edit" | "reschedule"; task: ScheduledTask } | null>(
    null
  )
  const [isSavingEdit, setIsSavingEdit] = useState(false)
  const editAttempt = useRef(0)
  const editingTask = dialog?.kind === "edit" ? dialog.task : undefined
  const reschedulingTask = dialog?.kind === "reschedule" ? dialog.task : undefined
  const openEditSheet = useCallback(() => {
    if (!isCurrentHost()) return
    if (selectedAppTask) setDialog({ kind: "edit", task: selectedAppTask })
    else toast.error(t("itemActions.taskChanged"))
  }, [isCurrentHost, selectedAppTask, t])
  const openRescheduleDialog = useCallback(() => {
    if (isCurrentHost() && selectedAppTask) setDialog({ kind: "reschedule", task: selectedAppTask })
  }, [isCurrentHost, selectedAppTask])
  const closeTaskDialog = useCallback(() => {
    setDialog((current) => (current === dialog ? null : current))
    if (dialog?.kind === "edit") {
      editAttempt.current += 1
      setIsSavingEdit(false)
      onEditClosed?.()
    }
  }, [dialog, onEditClosed])
  const handleCloneTask = useCallback(async () => {
    if (!isCurrentHost() || !selectedAppTask) return
    const clone = await cloneTask(selectedAppTask.id)
    if (!isCurrentHost()) return
    if (!clone) {
      toast.error(t("cloneFailed"))
      return
    }
    openDraft(
      clone,
      t("cloneDraft", {
        project: clone.projectId ?? t("cloneUnassigned"),
        deadline: clone.endAt?.toLocaleString() ?? t("cloneNoDeadline"),
      })
    )
  }, [selectedAppTask, cloneTask, openDraft, t, isCurrentHost])

  const reportError = useCallback(
    (error: unknown) => {
      if (!isCurrentHost()) return
      toast.error(
        isUnsupportedSchedulerAction(error)
          ? t("hostSupport.unsupportedOperation")
          : error instanceof Error
            ? error.message
            : String(error)
      )
    },
    [t, isCurrentHost]
  )
  const refusal = useCallback(
    (task: ScheduledTask) =>
      !selectedAppTask ||
      !sameTaskRevision(selectedAppTask, task) ||
      task.nextRunAt?.getTime() !== selectedAppTask.nextRunAt?.getTime()
        ? t("itemActions.taskChanged")
        : storeError(),
    [selectedAppTask, t]
  )
  const handleEditTask = useCallback(
    async (input: UpdateScheduledTaskInput) => {
      if (!isCurrentHost() || !editingTask) return
      const attempt = ++editAttempt.current
      setIsSavingEdit(true)
      try {
        const updated = await updateTask(editingTask.id, input, {
          source: "user",
          ...taskActionTarget(editingTask),
        })
        if (!isCurrentHost() || attempt !== editAttempt.current) return
        if (!updated) {
          const error = refusal(editingTask)
          toast.error(t("updateTaskFailed"), { description: error })
          onEditRefused?.(input.payload ?? editingTask.payload, error)
          return
        }
        closeTaskDialog()
        toast.success(t("itemActions.saved", { name: updated.name }))
      } catch (error) {
        if (attempt === editAttempt.current) reportError(error)
      } finally {
        if (attempt === editAttempt.current) setIsSavingEdit(false)
      }
    },
    [
      closeTaskDialog,
      editingTask,
      isCurrentHost,
      onEditRefused,
      refusal,
      reportError,
      t,
      updateTask,
    ]
  )
  const handleLoadMoreRuns = useCallback(async () => {
    if (isCurrentHost()) await loadMoreExecutions().catch(reportError)
  }, [loadMoreExecutions, reportError, isCurrentHost])
  const changeOccurrence = useCallback(
    async (runAt?: Date) => {
      const task = runAt ? reschedulingTask : selectedAppTask
      if (!isCurrentHost() || !task) return null
      try {
        const target = taskOccurrenceTarget(task)
        const updated = runAt
          ? await rescheduleNextOccurrence(task.id, runAt, target)
          : await skipNextOccurrence(task.id, target)
        if (!isCurrentHost()) return null
        if (!updated) {
          toast.error(
            refusal(task) ??
              t(runAt ? "personalSchedule.rescheduleFailed" : "personalSchedule.skipFailed")
          )
          return null
        }
        toast.success(
          t(runAt ? "personalSchedule.rescheduleSuccess" : "personalSchedule.skipSuccess", {
            name: updated.name,
            when: (updated.nextRunAt ?? runAt)?.toLocaleString() ?? t("noSchedule"),
          })
        )
        return updated
      } catch (error) {
        reportError(error)
        return null
      }
    },
    [
      isCurrentHost,
      refusal,
      reportError,
      rescheduleNextOccurrence,
      reschedulingTask,
      selectedAppTask,
      skipNextOccurrence,
      t,
    ]
  )
  const handleSkipNextOccurrence = useCallback(() => changeOccurrence(), [changeOccurrence])
  return {
    editingTask,
    reschedulingTask,
    openEditSheet,
    openRescheduleDialog,
    closeTaskDialog,
    handleEditTask,
    isSavingEdit,
    handleCloneTask,
    handleSkipNextOccurrence,
    handleRescheduleNextOccurrence: changeOccurrence,
    handleLoadMoreRuns,
  }
}
