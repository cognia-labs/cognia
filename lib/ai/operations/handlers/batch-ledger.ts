/**
 * A batch is one transport with many bills. Reserve each row before submission.
 * A job acknowledgement has no usage, so keep the holds as UNKNOWN until a
 * result is read. The ledger accepts late usage and deduplicates by attempt.
 * Only an account-bound digest goes into the durable join key.
 */
import type { ProviderResourceHandle } from "@cognia/provider-types"
import {
  beginLedgeredGeneration,
  usageOfWire,
  type LedgeredGenerationLease,
} from "@/lib/ai/ledgered-model-call"
import { currentRouterFusionGateSettings } from "@/lib/router-fusion/gate/current-settings"
import { routerFusionGate } from "@/lib/router-fusion/gate/feature-gate"
import { loadRouterFusionHost } from "@/lib/router-fusion/gate/load-engine"
import { AI_SDK_USAGE_SEMANTICS } from "@/lib/router-fusion/gate/utility-ledger"
import { sha256String } from "@/lib/utils/hash"
import { ProviderOperationFailureError } from "../failure"
import type { BatchesCreateInput, BatchObject } from "./batches"
import type { WireContext } from "./jobs-shared"

export type BatchWireKind = "google" | "anthropic" | "mistral" | "openai"

function schema(message: string): never {
  throw new ProviderOperationFailureError({ code: "schema", message, retryable: false })
}

export function batchRow(line: string, input: BatchesCreateInput, wire: BatchWireKind) {
  let row
  try {
    row = JSON.parse(line)
  } catch {
    return schema("Invalid batch JSONL")
  }
  const google = wire === "google"
  const id = google ? row?.key : row?.custom_id
  const body = google ? row?.request : wire === "anthropic" ? (row?.params ?? row?.body) : row?.body
  const model = google
    ? input.endpoint.replace(/^\/?models\//, "")
    : wire === "mistral"
      ? (input.extra?.model ?? body?.model)
      : body?.model
  if (typeof id !== "string" || !id || !body || typeof model !== "string" || !model)
    return schema("A ledgered batch needs a unique key, request and model per row")
  const limit =
    body.max_completion_tokens ??
    body.max_output_tokens ??
    body.max_tokens ??
    body.generationConfig?.maxOutputTokens ??
    body.generation_config?.max_output_tokens
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0))
    return schema("Invalid batch output bound")
  return { id, model, limit: limit as number | undefined }
}

async function joinKey(handle: ProviderResourceHandle, id: string) {
  const digest = await sha256String(
    JSON.stringify([
      handle.providerId,
      handle.deploymentRef,
      handle.accountRef,
      handle.credentialAffinity,
      handle.id,
      id,
    ])
  )
  return "batch:" + digest
}

export async function submitBatch(
  context: WireContext,
  wire: BatchWireKind,
  input: BatchesCreateInput,
  read: () => Promise<string[]>,
  send: (lines?: string[]) => Promise<BatchObject>
) {
  if (
    (wire === "openai" || wire === "mistral") &&
    /^\/?(?:v1\/)?(?:embeddings|moderations|images\/generations)\/?$/.test(input.endpoint)
  )
    return send()
  const settings = await currentRouterFusionGateSettings()
  if (routerFusionGate(settings, "utilityLedger") !== "on") return send()
  const lines = await read()
  const held = new Map<string, LedgeredGenerationLease | null>()
  try {
    for (const line of lines) {
      const { id, model, limit } = batchRow(line, input, wire)
      if (held.has(id)) return schema("Duplicate batch request id")
      const lease = await beginLedgeredGeneration({
        binding: {
          surface: "utilityLedger",
          origin: "utility",
          featureId: "batches.create",
          providerId: context.provider.providerId,
          modelId: model,
          workspaceId: null,
        },
        prompt: line,
        signal: context.signal,
        maxOutputTokens: limit,
        settings,
      })
      held.set(id, lease)
      // The uploaded file is immutable. Never claim a smaller limit than the one on the wire.
      if (lease && limit !== undefined && limit > lease.options.maxOutputTokens)
        return schema("Batch output exceeds its reserved limit")
    }
    context.signal?.throwIfAborted()
  } catch (error) {
    for (const lease of held.values()) await lease?.notSent()
    throw error
  }
  let job
  try {
    job = await send(lines)
  } catch (error) {
    for (const lease of held.values()) {
      if (error instanceof ProviderOperationFailureError) await lease?.failed(error)
      else await lease?.unknown("batch_submission_interrupted")
    }
    throw error
  }
  for (const [id, lease] of held) {
    if (lease) await lease.unknown(await joinKey(job.handle, id))
  }
  return job
}

export function resultRow(line: string) {
  let row
  try {
    row = JSON.parse(line)
  } catch {
    return
  }
  const id = row?.custom_id ?? row?.key
  if (typeof id !== "string" || !id) return
  const body = row.response?.body ?? row.result?.message ?? row.response
  const usage = usageOfWire(body?.usage ?? body?.usageMetadata ?? body?.usage_metadata)
  const failed = Boolean(
    row.error ||
    row.response?.status_code >= 400 ||
    ["errored", "expired", "canceled"].includes(row.result?.type)
  )
  const cancelled =
    ["expired", "canceled"].includes(row.result?.type) ||
    ["batch_expired", "batch_cancelled"].includes(row.error?.code)
  if (cancelled && !usage)
    return { id, usage: { inputTokens: 0, outputTokens: 0 }, failed: true, cancelled: true }
  if (!failed && !usage) return
  return { id, usage, failed }
}

export async function reconcileBatch(
  handle: ProviderResourceHandle,
  output: Uint8Array | undefined,
  readErrors?: () => Promise<Uint8Array | undefined>
) {
  const settings = await currentRouterFusionGateSettings()
  if (routerFusionGate(settings, "utilityLedger") === "off") {
    // A user can turn the gate off after submitting a job. Only open an existing ledger.
    if (!globalThis.indexedDB?.databases) return
    const { getDb } = await import("@/lib/db/schema")
    const { fusionDatabaseName } = await import("@/lib/router-fusion/gate/database-name")
    const name = fusionDatabaseName(getDb().name)
    if (!(await indexedDB.databases()).some((db) => db.name === name)) return
  }
  const store = await (await loadRouterFusionHost()).currentFusionStore()
  const pending = await store.db.fusionCallAttempts.where("state").equals("UNKNOWN").toArray()
  const ids = new Map(
    pending
      .filter((row) => row.unknownReason?.startsWith("batch:"))
      .map((row) => [row.unknownReason, row.attemptId])
  )
  if (!ids.size) return
  async function settle(bytes: Uint8Array | undefined) {
    if (!bytes) return
    for (const line of new TextDecoder().decode(bytes).split(/\r?\n/)) {
      const result = resultRow(line)
      if (!result) continue
      const key = await joinKey(handle, result.id)
      const attempt = ids.get(key)
      if (!attempt) continue
      await store.settleCall(attempt, {
        status: result.failed ? "failed" : "succeeded",
        usage: result.usage,
        semantics: result.usage ? AI_SDK_USAGE_SEMANTICS : null,
        providerRequestId: null,
        ...(result.failed
          ? { errorClass: result.cancelled ? ("cancelled" as const) : ("invalid_request" as const) }
          : {}),
      })
      ids.delete(key)
      if (!ids.size) break
    }
  }
  await settle(output)
  if (ids.size && readErrors) await settle(await readErrors())
}
