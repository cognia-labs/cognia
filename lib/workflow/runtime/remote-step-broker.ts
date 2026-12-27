/** Durable Host half of `action.mobile.*` execution (ADR-0061 / ADR-0136). */

import Dexie from "dexie"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { getHostEventPublisher } from "@/lib/companion/host-event-publisher"
import {
  cancelHostDispatch,
  enqueueHostDispatch,
  isTerminalHostDispatchStatus,
  storeHostDispatchResultChunk,
  type HostDispatchResultChunk,
} from "@/lib/db/host-dispatch-queue"
import { getDb } from "@/lib/db/schema"
import { HostDispatchDeliveryError } from "@/lib/placement/host-dispatch-delivery"
import { createHostDispatchRunner } from "@/lib/placement/host-dispatch-runner"
import { isTauri } from "@/lib/platform/detect"
import { setDeadlineTimer } from "@/lib/utils/long-timer"
import {
  HOST_DISPATCH_MAX_RESULT_CHARS,
  type HostDispatchJobRow,
} from "@/types/placement/host-dispatch"
import { createMobileStepHostDelivery } from "./mobile-step-delivery"
import { emitCompanionEvent } from "./companion-run-events"
import { isLeaseLostError } from "./run-lease"
import {
  RESULT_CHUNK_CHARS,
  type RemoteStepRequest,
  type RemoteStepResult,
} from "./remote-step-protocol"

export {
  RESULT_CHUNK_CHARS,
  STEP_EXECUTE_CHANNEL,
  STEP_PENDING_PUSH_CHANNEL,
  type RemoteStepRequest,
  type RemoteStepResult,
} from "./remote-step-protocol"

export interface DispatchRemoteStepInput {
  targetDeviceId: string
  kind: string
  params: Record<string, unknown>
  runId: string
  stepId: string
  /** Tells the iterations of a step in a loop apart; absent outside one. */
  stepKey?: string
  workflowId: string
  timeoutMs: number
  signal?: AbortSignal
}

export interface RemoteStepBrokerDeps {
  emit?: (event: string, payload: unknown) => Promise<void>
  isTauriFn?: () => boolean
  now?: () => number
  accountId?: string
}

export class RemoteStepExecutionError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
    message: string
  ) {
    super(message)
    this.name = "RemoteStepExecutionError"
  }
}

function stableRequestId(input: DispatchRemoteStepInput): string {
  return `rst_${encodeURIComponent(input.runId)}_${encodeURIComponent(input.stepKey ?? input.stepId)}_${encodeURIComponent(input.targetDeviceId)}`
}

function resultError(result: Extract<RemoteStepResult, { ok: false }>): RemoteStepExecutionError {
  const code = result.code ?? "device_error"
  const retryable = code === "timeout" || code === "dispatch_failed" || code === "unavailable"
  return new RemoteStepExecutionError(code, retryable, result.message)
}

/** What the run log says about a request that ended without a device result. */
function endedError(row: HostDispatchJobRow): RemoteStepExecutionError {
  const code = row.terminalCode ?? (row.status === "deadletter" ? "dispatch_failed" : row.status)
  // A claim is the last thing the Host does before it sends.
  const mayRun =
    code === "aborted" && row.leaseEpoch !== undefined
      ? "; it may already have reached the device, which can still carry it out"
      : ""
  return new RemoteStepExecutionError(
    code,
    code === "dispatch_failed" || code === "timeout",
    row.lastError ??
      (code === "timeout"
        ? "remote step timed out on device"
        : `remote step ${code.replaceAll("_", " ")}${mayRun}`)
  )
}

function parseResult(json: string | undefined): RemoteStepResult {
  try {
    const result = JSON.parse(json ?? "") as RemoteStepResult
    if (typeof result.ok === "boolean") return result
  } catch {
    // Reported below, like any other shape this Host cannot read.
  }
  throw new RemoteStepExecutionError("malformed", false, "remote step result was malformed")
}

/**
 * Follow the request's durable row to its end.
 *
 * The row is the only authority on how the request ended. The deadline and a
 * cancelled run ask it to end; a result the device had stored by then stands,
 * whoever reads it and however late.
 */
async function waitForDurableResult(
  requestId: string,
  timeoutAt: number,
  signal: AbortSignal | undefined,
  now: () => number
): Promise<RemoteStepResult> {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (settle: () => void) => {
      if (settled) return
      settled = true
      cancelDeadline()
      subscription.unsubscribe()
      signal?.removeEventListener("abort", onAbort)
      try {
        settle()
      } catch (error) {
        reject(error)
      }
    }
    const fail = (error: unknown) => finish(() => reject(error))
    const end = (code: string) => void cancelHostDispatch(requestId, code, now()).catch(fail)
    const onAbort = () => {
      // Another executor drives the run now and waits on this same request.
      if (isLeaseLostError(signal?.reason)) fail(signal.reason)
      else end("aborted")
    }

    const subscription = Dexie.liveQuery(() => getDb().hostDispatchQueue.get(requestId)).subscribe({
      next(row) {
        if (!row) {
          fail(new RemoteStepExecutionError("dispatch_failed", false, "the request was deleted"))
        } else if (row.status === "succeeded") {
          finish(() => resolve(parseResult(row.resultJson)))
        } else if (isTerminalHostDispatchStatus(row.status)) {
          fail(endedError(row))
        }
      },
      error: fail,
    })
    const cancelDeadline = setDeadlineTimer(Date.now() + Math.max(0, timeoutAt - now()), () =>
      end("timeout")
    )
    if (signal?.aborted) onAbort()
    else signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export async function dispatchRemoteStep(
  input: DispatchRemoteStepInput,
  deps: RemoteStepBrokerDeps = {}
): Promise<unknown> {
  const hostCanPublish = deps.isTauriFn
    ? deps.isTauriFn()
    : isTauri() || getHostEventPublisher() !== null
  if (!hostCanPublish) {
    throw new RemoteStepExecutionError(
      "unavailable",
      true,
      "remote step dispatch requires an active Companion Host event publisher"
    )
  }
  const now = deps.now ?? Date.now
  const { signal } = input
  const issuedAt = now()
  const requestId = stableRequestId(input)
  const cancelled = () => signal?.aborted === true && !isLeaseLostError(signal.reason)
  if (signal?.aborted) {
    if (!cancelled()) throw signal.reason
    // An executor before this one may have left the request open.
    await cancelHostDispatch(requestId, "aborted", issuedAt)
    throw new RemoteStepExecutionError("aborted", false, "remote step aborted before it was sent")
  }
  const timeoutAt = issuedAt + input.timeoutMs
  const request: RemoteStepRequest = {
    requestId,
    targetDeviceId: input.targetDeviceId,
    kind: input.kind,
    params: input.params,
    runId: input.runId,
    stepId: input.stepId,
    workflowId: input.workflowId,
    issuedAt,
    timeoutAt,
  }
  const accountId = deps.accountId ?? getActiveAccountId()
  const job = await enqueueHostDispatch({
    id: requestId,
    accountId,
    domain: "mobile-step",
    targetRef: input.targetDeviceId,
    kind: input.kind,
    payload: request as unknown as Record<string, unknown>,
    idempotencyKey: `mobile-step:${input.runId}:${input.stepKey ?? input.stepId}:${input.targetDeviceId}`,
    runId: input.runId,
    stepId: input.stepId,
    expiresAt: timeoutAt,
    now: issuedAt,
  })
  const send = createMobileStepHostDelivery({ emit: deps.emit ?? emitCompanionEvent })
  const runner = createHostDispatchRunner({
    accountId,
    jobId: job.id,
    now,
    async deliver(claimed) {
      if (!cancelled()) return send(claimed)
      // Cancelled between the claim and the send. Ending the row first keeps
      // the runner from reporting this as a failed delivery.
      await cancelHostDispatch(claimed.id, "aborted", now())
      throw new HostDispatchDeliveryError("aborted", false, "remote step aborted")
    },
  })
  try {
    // Nothing is sent for a request that is over; the wait below ends its row,
    // or reads the result that is already there.
    if (!signal?.aborted && now() < job.expiresAt) await runner.kick()
    const result = await waitForDurableResult(job.id, job.expiresAt, signal, now)
    if (!result.ok) throw resultError(result)
    return result.output
  } finally {
    await runner.stop()
  }
}

export type RemoteStepResultChunk = HostDispatchResultChunk
export type ResolveRemoteStepOutcome =
  | { ok: true; complete: boolean }
  | { ok: false; reason: "not-found" | "wrong-device" | "malformed" | "terminal" }

export async function resolveRemoteStep(
  fromDeviceId: string,
  payload: RemoteStepResultChunk
): Promise<ResolveRemoteStepOutcome> {
  const outcome = await storeHostDispatchResultChunk(fromDeviceId, payload)
  if (!outcome.ok) {
    return {
      ok: false,
      reason: outcome.reason === "wrong-target" ? "wrong-device" : outcome.reason,
    }
  }
  return outcome
}

export function chunkRemoteStepResult(
  requestId: string,
  result: RemoteStepResult,
  chunkChars: number = RESULT_CHUNK_CHARS
): RemoteStepResultChunk[] {
  if (!Number.isInteger(chunkChars) || chunkChars <= 0) {
    throw new RangeError("remote step result chunk size must be a positive integer")
  }
  const safeChunkChars = Math.min(chunkChars, RESULT_CHUNK_CHARS)
  let json = JSON.stringify(result)
  if (json.length > HOST_DISPATCH_MAX_RESULT_CHARS) {
    json = JSON.stringify({
      ok: false,
      code: "result_too_large",
      message: "the remote step result exceeded the durable transfer limit",
    } satisfies RemoteStepResult)
  }
  const total = Math.max(1, Math.ceil(json.length / safeChunkChars))
  return Array.from({ length: total }, (_, seq) => ({
    requestId,
    seq,
    total,
    chunk: json.slice(seq * safeChunkChars, (seq + 1) * safeChunkChars),
  }))
}
