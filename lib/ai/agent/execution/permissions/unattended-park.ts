/**
 * Parking an unattended tool request until a person answers (ADR-0224).
 *
 * A Bot or scheduled-task turn that asks to use a tool has nobody at a
 * keyboard. Before this, the unattended responder denied the request on the
 * spot and the run ended `needs_approval` with the work undone. Parking keeps
 * the turn alive instead: the sidecar holds the tool call (its waiter is
 * bounded by `SendOptions.approvalTtlMs`), and the host
 *
 *   1. opens one `agent-turn` execution run for the turn, the first time it
 *      parks, so the request has a durable home the cockpit and the phone can
 *      address;
 *   2. raises a `tool_approval` interrupt on it, whose `requestDigest` is the
 *      sidecar request id;
 *   3. announces it on `run://approval-pending`, which wakes a paired phone;
 *   4. waits in the approval registry, which `execution_run_control` (desktop
 *      cockpit) and `execution_run_approval_respond` (the phone) resolve through the
 *      agent-turn control handler.
 *
 * Nobody answering before the park TTL is a denial, recorded as an expired
 * interrupt; the turn then finishes `needs_approval` as before. The turn
 * ending first (its abort signal) withdraws the question.
 */

import type { PermissionClass, PermissionRequestEvent } from "@cognia/agent-config-types"
import type { CapturePermissionDecision } from "@/lib/ai/agent/execution/capture-types"
import { awaitApproval } from "@/lib/ai/agent/execution/hitl/approval-registry"
import type { RunApprovalOrigin } from "@/lib/execution/run-approval-push"
import {
  observeActingAuthority,
  recordedRunMetadata,
  snapshotActingAuthority,
} from "@/lib/execution/acting-authority"
import {
  forgetRunApprovalOutbound,
  rememberRunApprovalOutbound,
} from "@/lib/execution/run-approval-outbound"
import { rememberParkedRequest } from "@/lib/execution/parked-requests"
import { holdExecutionClockFor } from "@/lib/execution/execution-clock"
import { isHumanParkControlDecision } from "./unattended-responder"

/** How long a parked request waits for a person before it is denied. */
export const UNATTENDED_PARK_TTL_MS = 30 * 60 * 1000

/**
 * The sidecar's own ceiling on the same wait. A little longer than the park,
 * so the host's answer (or its timeout) normally decides; this only fires
 * when the host died while the request was parked.
 */
export const UNATTENDED_SIDECAR_APPROVAL_TTL_MS = UNATTENDED_PARK_TTL_MS + 2 * 60 * 1000

export interface UnattendedParkOptions {
  origin: RunApprovalOrigin
  /** The turn's chat session: the approval registry key and the run's session. */
  sessionId: string
  /** What the run is, for its title ("Bot: Release notes"). */
  label: string
  projectId?: string
  /** Fixed executing run; approval confirms the operation, never a new identity. */
  parentRunId?: string
  /**
   * Attach parked interrupts to an already-open `kind: "agent-turn"` run owned
   * by the caller (e.g. `startToolExecutionRun` in `runPluginAgentTurn`). Skips
   * opening a second `unattended:*` run and leaves closing the run to its owner.
   */
  existingRunId?: string
  /**
   * Optional outer execution-clock signal when `signal` is a derived controller
   * signal (e.g. a per-turn stop controller forwarding the Bot run's signal).
   */
  clockSignal?: AbortSignal
  ttlMs?: number
  /** The turn's abort signal: an ended turn withdraws its questions. */
  signal?: AbortSignal
  now?: () => number
  /** Injectable for tests; the defaults are the real modules. */
  deps?: Partial<UnattendedParkDeps>
}

export type ParkOutcome =
  | { kind: "approved"; decision: CapturePermissionDecision }
  | { kind: "denied"; message?: string }
  | { kind: "expired" }
  | { kind: "withdrawn" }

export interface UnattendedPark {
  /** Park one request and resolve with what became of it. */
  park(request: PermissionRequestEvent): Promise<ParkOutcome>
  /** Close the turn's run, if one was opened. Idempotent. */
  finish(status: "completed" | "failed" | "cancelled", summary?: string): Promise<void>
  /** The run opened for this turn, once something parked. */
  runId(): string | null
}

export interface UnattendedParkDeps {
  verifyExistingRun?(input: { runId: string; sessionId: string }): Promise<void>
  openRun(input: {
    runId: string
    sessionId: string
    title: string
    projectId?: string
    startedAt: number
    trigger?: "schedule" | "child"
    parentRunId?: string
  }): Promise<void>
  finishRun(
    runId: string,
    status: "completed" | "failed" | "cancelled",
    summary?: string
  ): Promise<void>
  createInterrupt(input: {
    id: string
    runId: string
    title: string
    toolName: string
    requestDigest: string
    permissionClass?: PermissionClass
    projectId?: string
    expiresAt: number
    createdAt: number
  }): Promise<void>
  expireInterrupt(runId: string, interruptId: string): Promise<void>
  announce(
    interrupt: { id: string; runId: string; type: "tool_approval"; expiresAt: number },
    context: { origin: RunApprovalOrigin; permissionClass?: PermissionClass }
  ): Promise<void>
  announceResolved(input: {
    interruptId: string
    runId: string
    status: "approved" | "denied" | "expired"
  }): Promise<void>
  awaitDecision(
    sessionId: string,
    requestId: string,
    options: { ttlMs: number; signal?: AbortSignal; onExpire: () => void }
  ): Promise<CapturePermissionDecision>
  newId(): string
}

/** The interrupt id a parked request gets: one per run and sidecar request. */
export function parkedInterruptId(runId: string, requestId: string): string {
  return `tool-interrupt:${runId}:${requestId}`
}

const CLASS_TITLES: Record<PermissionClass, string> = {
  workspace: "workspace change",
  outbound: "outbound message",
  secrets: "secret use",
  hostConfig: "host configuration change",
}

/** The interrupt title: the tool, and the class that made it ask. */
export function parkedInterruptTitle(request: PermissionRequestEvent): string {
  const cls = request.permissionClass
  return cls ? `Approve ${request.toolName} (${CLASS_TITLES[cls]})` : `Approve ${request.toolName}`
}

function defaultDeps(): UnattendedParkDeps {
  return {
    verifyExistingRun: async (input) => {
      const { getExecutionRun } = await import("@/lib/db/execution-runs")
      const existing = await getExecutionRun(input.runId)
      if (!existing || existing.kind !== "agent-turn" || existing.sessionId !== input.sessionId) {
        throw new Error(
          `createUnattendedPark: existingRunId "${input.runId}" must reference an agent-turn run for session "${input.sessionId}"`
        )
      }
    },
    openRun: async (input) => {
      const { createExecutionRun, getExecutionRun } = await import("@/lib/db/execution-runs")
      const { AgentRunEventProducer } = await import("@/lib/execution/sources/agent-turn")
      if (!(await getExecutionRun(input.runId))) {
        const parent = input.parentRunId ? await getExecutionRun(input.parentRunId) : undefined
        await createExecutionRun({
          id: input.runId,
          ...recordedRunMetadata(input.trigger ?? "schedule", {
            runId: input.runId,
            ...(parent ? { parent } : {}),
          }),
          ...(parent ? { parentRunId: parent.id } : {}),
          kind: "agent-turn",
          sourceId: input.runId,
          sessionId: input.sessionId,
          ...(input.projectId ? { projectId: input.projectId } : {}),
          title: input.title,
          status: "queued",
          currentRevision: 0,
          startedAt: input.startedAt,
          updatedAt: input.startedAt,
        })
      }
      await new AgentRunEventProducer(input.runId).start(input.startedAt, {
        surface: "unattended",
      })
    },
    finishRun: async (runId, status, summary) => {
      const { getExecutionRun } = await import("@/lib/db/execution-runs")
      const { AgentRunEventProducer } = await import("@/lib/execution/sources/agent-turn")
      const run = await getExecutionRun(runId)
      if (!run || ["completed", "failed", "cancelled"].includes(run.status)) return
      await new AgentRunEventProducer(runId).finish(status, Date.now(), summary)
    },
    createInterrupt: async (input) => {
      const { createRunInterrupt } = await import("@/lib/execution/run-control")
      await createRunInterrupt({
        id: input.id,
        runId: input.runId,
        type: "tool_approval",
        status: "pending",
        title: input.title,
        toolName: input.toolName,
        requestDigest: input.requestDigest,
        ...(input.permissionClass ? { permissionClass: input.permissionClass } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        expiresAt: input.expiresAt,
        createdAt: input.createdAt,
      })
    },
    expireInterrupt: async (runId, interruptId) => {
      const { expireRunInterruptFromSource } = await import("@/lib/execution/run-control")
      await expireRunInterruptFromSource(runId, interruptId)
    },
    announce: async (interrupt, context) => {
      const { announceRunApproval } = await import("@/lib/execution/run-approval-push")
      await announceRunApproval(interrupt, context)
    },
    announceResolved: async (input) => {
      const { announceRunApprovalResolved } = await import("@/lib/execution/run-approval-push")
      await announceRunApprovalResolved(input)
    },
    awaitDecision: (sessionId, requestId, options) => {
      // Register the live waiter synchronously before awaiting so a decision
      // arriving during `createInterrupt` or `announce` is never rejected.
      const pending = awaitApproval(sessionId, requestId, options)
      return pending.then((decision) =>
        decision.decision === "allow" && !isHumanParkControlDecision(decision)
          ? { decision: "deny", message: "needs_approval", attribution: { authority: "system" } }
          : decision
      )
    },
    newId: () => crypto.randomUUID(),
  }
}

export function createUnattendedPark(options: UnattendedParkOptions): UnattendedPark {
  const deps = { ...defaultDeps(), ...options.deps }
  const now = options.now ?? (() => Date.now())
  const ttlMs = options.ttlMs ?? UNATTENDED_PARK_TTL_MS
  let runId: string | null = null
  let opening: Promise<string> | null = null
  let finished = false
  const activeWaiters = new Set<AbortController>()
  const activeParks = new Set<Promise<unknown>>()

  const ensureRun = (): Promise<string> => {
    opening ??= (async () => {
      if (options.existingRunId) {
        await deps.verifyExistingRun?.({
          runId: options.existingRunId,
          sessionId: options.sessionId,
        })
        runId = options.existingRunId
        return options.existingRunId
      }
      const id = `unattended:${options.sessionId}:${deps.newId()}`
      await deps.openRun({
        runId: id,
        sessionId: options.sessionId,
        title: options.label,
        ...(options.projectId ? { projectId: options.projectId } : {}),
        startedAt: now(),
        trigger: options.origin === "scheduler" ? "schedule" : "child",
        ...(options.parentRunId ? { parentRunId: options.parentRunId } : {}),
      })
      runId = id
      return id
    })()
    return opening
  }

  return {
    runId: () => runId,
    async park(request) {
      if (finished || options.signal?.aborted) return { kind: "withdrawn" }
      const pending = (async (): Promise<ParkOutcome> => {
        const run = await ensureRun()
        if (finished || options.signal?.aborted) return { kind: "withdrawn" }
        const clockHold = holdExecutionClockFor({
          signal: options.clockSignal ?? options.signal,
          runId: run,
          parentRunId: options.parentRunId,
        })
        if (finished || options.signal?.aborted) {
          clockHold.release()
          return { kind: "withdrawn" }
        }
        const effectiveTtlMs =
          clockHold.remainingHoldMs !== undefined
            ? Math.max(1, Math.min(ttlMs, clockHold.remainingHoldMs))
            : ttlMs
        const authoritySnapshot = snapshotActingAuthority(options.sessionId, run)
        const interruptId = parkedInterruptId(run, request.requestId)
        const createdAt = now()
        const expiresAt = createdAt + effectiveTtlMs
        // Register the live waiter BEFORE persisting the interrupt row or
        // broadcasting `announce` so a paired phone answering as soon as the
        // interrupt becomes visible always finds a live waiter (W09).
        const waiterAbort = new AbortController()
        activeWaiters.add(waiterAbort)
        const forgetRequest = rememberParkedRequest(interruptId, request)
        const forwardAbort = () => waiterAbort.abort()
        options.signal?.addEventListener("abort", forwardAbort, { once: true })
        try {
          if (finished || options.signal?.aborted) {
            waiterAbort.abort()
            return { kind: "withdrawn" }
          }
          let expired = false
          const decisionPromise = deps.awaitDecision(options.sessionId, request.requestId, {
            ttlMs: effectiveTtlMs,
            signal: waiterAbort.signal,
            onExpire: () => {
              expired = true
            },
          })
          // An outbound request's recipients, for the phone that answers it
          // (ADR-0239). Held in memory only: the interrupt row is metadata-only.
          if (request.outbound) rememberRunApprovalOutbound(interruptId, request.outbound)
          try {
            await deps.createInterrupt({
              id: interruptId,
              runId: run,
              title: parkedInterruptTitle(request),
              toolName: request.toolName,
              requestDigest: request.requestId,
              ...(request.permissionClass ? { permissionClass: request.permissionClass } : {}),
              ...(options.projectId ? { projectId: options.projectId } : {}),
              expiresAt,
              createdAt,
            })
          } catch (error) {
            waiterAbort.abort()
            void decisionPromise.catch(() => undefined)
            throw error
          }
          const announcePromise =
            expired || finished || options.signal?.aborted
              ? Promise.resolve()
              : deps
                  .announce(
                    { id: interruptId, runId: run, type: "tool_approval", expiresAt },
                    {
                      origin: options.origin,
                      ...(request.permissionClass
                        ? { permissionClass: request.permissionClass }
                        : {}),
                    }
                  )
                  .catch(() => undefined)
          const decision = await decisionPromise
          await announcePromise
          if (expired) {
            // The registry's TTL fired, or the turn ended with the question open.
            // Either way nobody answered: the interrupt is expired, not denied.
            await deps.expireInterrupt(run, interruptId).catch(() => undefined)
            await deps
              .announceResolved({ interruptId, runId: run, status: "expired" })
              .catch(() => undefined)
            return finished || options.signal?.aborted ? { kind: "withdrawn" } : { kind: "expired" }
          }
          // An answer came through the control gate, which already resolved the
          // interrupt row; tell foreground cards it is gone.
          const approved = decision.decision === "allow"
          if (approved)
            void authoritySnapshot
              .then((seen) => {
                if (seen)
                  return observeActingAuthority(seen.runId, seen.revision, "unattended-resume")
              })
              .catch(() => undefined)
          await deps
            .announceResolved({
              interruptId,
              runId: run,
              status: approved ? "approved" : "denied",
            })
            .catch(() => undefined)
          return approved
            ? { kind: "approved", decision }
            : {
                kind: "denied",
                ...(decision.decision === "deny" && decision.message
                  ? { message: decision.message }
                  : {}),
              }
        } finally {
          clockHold.release()
          activeWaiters.delete(waiterAbort)
          options.signal?.removeEventListener("abort", forwardAbort)
          forgetRunApprovalOutbound(interruptId)
          forgetRequest()
        }
      })()
      activeParks.add(pending)
      try {
        return await pending
      } finally {
        activeParks.delete(pending)
      }
    },
    async finish(status, summary) {
      if (finished) return
      finished = true
      for (const waiter of activeWaiters) waiter.abort()
      // Drain in-flight park cleanup (expireInterrupt + announceResolved) BEFORE
      // returning so an externally owned run is not closed while a pending
      // interrupt is still being expired.
      if (activeParks.size > 0) await Promise.allSettled([...activeParks])
      if (options.existingRunId) return
      const run = opening ? await opening.catch(() => null) : null
      if (run) await deps.finishRun(run, status, summary).catch(() => undefined)
    },
  }
}
