/**
 * Which deployment a turn's result belongs to: usage, prices, provider health
 * and the reply's own record all name it, on every surface.
 *
 * A provider often answers under another name than the one it was asked by
 * (`gpt-4o` answers as `gpt-4o-2024-08-06`). That name is a detail of the
 * reply. The deployment stays the one that was requested, unless the runtime
 * itself moved to another model on the way.
 */

import type { SendOptions } from "@cognia/agent-config-types"

import { servedRouteOfResult } from "@/lib/ai/chat/sdk-event-mapper"
import type { MessageRunMetadata } from "@/lib/chat/message-run-metadata"

/** The deployment the request named, and the one its runtime may use instead. */
export type SentDeployment = Pick<SendOptions, "provider" | "model" | "fallbackModel">

export interface AnsweredDeployment {
  providerId?: string
  modelId?: string
  /** The name the provider answered under, when it is another one. */
  reportedModelId?: string
  /** The runtime answered from another deployment than the one it was sent. */
  fallback?: { attempts: number; reason: string }
}

export function answeredDeployment(
  sent: SentDeployment | undefined,
  result: unknown
): AnsweredDeployment {
  const served = servedRouteOfResult(result)
  if (!served) return { providerId: sent?.provider, modelId: sent?.model }
  const { providerId, modelId, fallback } = served
  if (fallback) return { providerId, modelId, fallback }
  if (!sent?.model || (sent.provider && sent.provider !== providerId)) {
    return {
      providerId,
      modelId,
      ...(sent?.model ? { fallback: { attempts: 1, reason: "fallback-transient" } } : {}),
    }
  }
  const usedFallback =
    sent.fallbackModel !== undefined &&
    nameMatch(modelId, sent.fallbackModel) > nameMatch(modelId, sent.model)
  const answered = usedFallback ? sent.fallbackModel : sent.model
  return {
    providerId,
    modelId: answered,
    ...(modelId !== answered ? { reportedModelId: modelId } : {}),
    ...(usedFallback ? { fallback: { attempts: 1, reason: "fallback-transient" } } : {}),
  }
}

/** How much of `requested` the reported name repeats; a vendor prefix or a date may surround it. */
function nameMatch(reported: string, requested: string): number {
  if (reported === requested) return Number.POSITIVE_INFINITY
  if (reported.includes(requested)) return requested.length
  return requested.includes(reported) ? reported.length : 0
}

/** What a turn that already moved between candidates knows about the way it came. */
export interface TurnFallback {
  /** The deployment the turn was first sent to. */
  requestedProviderId?: string
  requestedModelId?: string
  /** Fallbacks sent after it. */
  attempts: number
  reason?: string
}

/** The provider, model and fallback fields of a reply's run metadata. */
export function answeredRunMetadata(
  sent: SentDeployment | undefined,
  answered: AnsweredDeployment,
  turn?: TurnFallback
): Pick<
  MessageRunMetadata,
  | "providerId"
  | "modelId"
  | "requestedProviderId"
  | "requestedModelId"
  | "reportedModelId"
  | "fallback"
> {
  const requestedProviderId = turn?.requestedProviderId ?? sent?.provider
  const requestedModelId = turn?.requestedModelId ?? sent?.model
  // The first choice may have been passed over without a request of its own.
  const moved = requestedProviderId !== sent?.provider || requestedModelId !== sent?.model
  const attempts = Math.max(turn?.attempts ?? 0, moved ? 1 : 0) + (answered.fallback?.attempts ?? 0)
  return {
    providerId: answered.providerId,
    modelId: answered.modelId,
    ...(answered.reportedModelId ? { reportedModelId: answered.reportedModelId } : {}),
    ...(attempts > 0
      ? {
          ...(requestedProviderId ? { requestedProviderId } : {}),
          ...(requestedModelId ? { requestedModelId } : {}),
          fallback: {
            ...(requestedProviderId ? { fromProviderId: requestedProviderId } : {}),
            ...(requestedModelId ? { fromModelId: requestedModelId } : {}),
            reason: turn?.reason ?? answered.fallback?.reason ?? "fallback-transient",
            attempts,
          },
        }
      : {}),
  }
}
