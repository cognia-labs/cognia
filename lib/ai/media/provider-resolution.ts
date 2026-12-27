// Listing usable providers, validating prompts and reconnecting jobs do
// not construct models. Keep these checks independent of the SDK runtime.
import type { GenerateVideoPrompt } from "ai"
import { hasNoLeakingPii, hasNoLeakingPiiDeep } from "@cognia/redact"
import {
  IMAGE_GENERATION_PROVIDER_IDS,
  type ProviderImagePrompt,
} from "@cognia/plugin-contract/lib/ai/media/provider-generation"
import {
  resolveFeatureProvider,
  type ProviderSettingsSnapshot,
  type ResolvedProvider,
} from "@/lib/ai/provider-resolution"
import { VIDEO_GENERATION_PROVIDER_IDS, isSupportedVideoProvider } from "./video-generation-sdk"

export type ProviderVideoPrompt = GenerateVideoPrompt

export type MediaGenerationErrorCode =
  "UNSUPPORTED_PROVIDER" | "NO_PROVIDER" | "PROVIDER_CONFIGURATION" | "PII_BLOCKED"

export class MediaGenerationError extends Error {
  constructor(
    public readonly code: MediaGenerationErrorCode,
    message: string,
    public readonly providerId?: string,
    public readonly details?: unknown
  ) {
    super(message)
    this.name = "MediaGenerationError"
  }
}

function promptText(prompt: ProviderImagePrompt | ProviderVideoPrompt): string | undefined {
  return typeof prompt === "string" ? prompt : prompt.text
}

/** Outbound PII gate for a media prompt; throws `PII_BLOCKED`. */
export function assertSafeMediaPrompt(prompt: ProviderImagePrompt | ProviderVideoPrompt): void {
  const text = promptText(prompt)
  if (text && !hasNoLeakingPii(text)) {
    throw new MediaGenerationError(
      "PII_BLOCKED",
      "Media generation prompt failed the outbound PII gate."
    )
  }
}

/** Provider options include instructions, schema descriptions and verbatim keys. */
export function hasSafeMediaProviderOptions(value: unknown): boolean {
  return hasNoLeakingPiiDeep(value) && keysAreClean(value)
}

function keysAreClean(value: unknown, seen: WeakSet<object> = new WeakSet()): boolean {
  if (!value || typeof value !== "object") return true
  if (seen.has(value)) return true
  seen.add(value)
  if (Array.isArray(value)) return value.every((item) => keysAreClean(item, seen))
  return Object.entries(value).every(
    ([key, child]) => hasNoLeakingPii(key) && keysAreClean(child, seen)
  )
}

/**
 * `mayPick` is the user's data policy (`mayCogniaPickProvider`). It binds a
 * choice nobody named a provider for, and never `preferredProviderId`.
 */
export function resolveMediaProvider(
  snapshot: ProviderSettingsSnapshot,
  modality: "image" | "video",
  preferredProviderId?: string,
  mayPick: (providerId: string) => boolean = () => true
): ResolvedProvider {
  const supportedProviderIds =
    modality === "image" ? [...IMAGE_GENERATION_PROVIDER_IDS] : [...VIDEO_GENERATION_PROVIDER_IDS]

  if (
    preferredProviderId &&
    !(modality === "image"
      ? (IMAGE_GENERATION_PROVIDER_IDS as readonly string[]).includes(preferredProviderId)
      : isSupportedVideoProvider(preferredProviderId))
  ) {
    throw new MediaGenerationError(
      "UNSUPPORTED_PROVIDER",
      `Provider "${preferredProviderId}" does not support ${modality} generation.`,
      preferredProviderId
    )
  }

  const defaultProvider =
    snapshot.defaultProvider &&
    supportedProviderIds.some((providerId) => providerId === snapshot.defaultProvider)
      ? snapshot.defaultProvider
      : undefined
  const candidates = preferredProviderId
    ? [preferredProviderId]
    : (
        Array.from(new Set([defaultProvider, ...supportedProviderIds].filter(Boolean))) as string[]
      ).filter(mayPick)

  const resolution = resolveFeatureProvider(
    {
      featureId: `${modality}-generation`,
      routeProfile: "capability-bound",
      selectionMode: "supported-providers",
      supportedProviders: candidates,
      fallbackMode: "none",
      executionMode: "client",
      proxyMode: "preferred",
    },
    snapshot
  )

  if (resolution.kind !== "resolved") {
    throw new MediaGenerationError(
      "NO_PROVIDER",
      resolution.reason,
      preferredProviderId,
      resolution
    )
  }
  return resolution
}

/**
 * Resolve the provider a video job runs on: `preferredProviderId` when given
 * (it must be a video provider), else the default provider when it is one,
 * else the first configured video provider that `mayPick` allows. Throws
 * `UNSUPPORTED_PROVIDER` / `NO_PROVIDER`.
 */
export function resolveVideoProvider(
  snapshot: ProviderSettingsSnapshot,
  preferredProviderId?: string,
  mayPick?: (providerId: string) => boolean
): ResolvedProvider {
  return resolveMediaProvider(snapshot, "video", preferredProviderId, mayPick)
}
