/**
 * Provider configuration completeness and runtime eligibility evaluation.
 *
 * Computes readiness states, setup checklists, verification fingerprints, and
 * guard results for both built-in and custom model providers based on
 * credentials, base URLs, and connectivity checks.
 */

import {
  getAllProviders,
  isLocalProviderName,
  type CustomProviderSettings,
  type ProviderName,
  type ProviderVerificationStatus,
  type UserProviderSettings,
} from "@cognia/provider-types"
import {
  getBuiltInProviderCatalogEntry,
  getBuiltInProviderSettingsBaseURL,
} from "@cognia/provider-types/built-in-provider-catalog"
import { isCredentialHeaderName } from "@cognia/provider-types/provider-secrets"
import { selectApiKey, type RotationSettings } from "./api-key-rotation"
import { isPrivateOrLinkLocalHostname } from "./local-hostname"
import { resolveBuiltInProviderAdapter } from "./provider-adapters"

/** The address a provider is reached at: its own, or the one it ships with. */
export function resolveEffectiveBaseURL(
  providerId: string,
  settings?: SettingsLike
): string | undefined {
  return hasText(settings?.baseURL)
    ? settings?.baseURL?.trim()
    : (getBuiltInProviderSettingsBaseURL(providerId) ??
        getAllProviders()[providerId]?.defaultBaseURL)
}

/** Lifecycle readiness state of a configured model provider. */
export type ProviderReadinessState = "unconfigured" | "configured" | "verified"

/** Machine-readable reason code explaining why a provider guard failed. */
export type ProviderGuardCode =
  "provider_disabled" | "missing_credential" | "missing_base_url" | "invalid_base_url"

/** Recommended next setup step to make a provider usable. */
export type ProviderNextAction =
  | "enable_provider"
  | "add_api_key"
  | "configure_base_url"
  | "select_default_model"
  | "verify_connection"

/** Outcome of checking whether a provider can perform a specific action. */
export interface ProviderGuardResult {
  allowed: boolean
  reason?: string
  code?: ProviderGuardCode
  nextAction?: ProviderNextAction
}

/** Static credential, endpoint, and locality requirements for a provider. */
export interface ProviderRequirements {
  providerId: string
  requiresCredential: boolean
  requiresBaseUrl: boolean
  isLocal: boolean
}

export type ProviderSetupChecklistStepId =
  "credential" | "base_url" | "default_model" | "verification"

export interface ProviderSetupChecklistStep {
  id: ProviderSetupChecklistStepId
  done: boolean
  nextAction?: ProviderNextAction
  reason?: string
}

export interface ProviderSetupChecklist {
  steps: ProviderSetupChecklistStep[]
  total: number
  completed: number
  isComplete: boolean
  nextAction?: ProviderNextAction
}

/** Aggregated readiness, checklist, and action eligibility for a built-in provider. */
export interface BuiltInProviderCompleteness {
  readiness: ProviderReadinessState
  verificationStatus: ProviderVerificationStatus
  verificationFingerprint: string
  setupChecklist: ProviderSetupChecklist
  hasCredential: boolean
  hasBaseUrl: boolean
  eligibility: {
    configure: ProviderGuardResult
    enable: ProviderGuardResult
    testConnection: ProviderGuardResult
    defaultModel: ProviderGuardResult
    runtime: ProviderGuardResult
  }
}

export interface CustomProviderCompleteness {
  readiness: ProviderReadinessState
  verificationStatus: ProviderVerificationStatus
  verificationFingerprint: string
  setupChecklist: ProviderSetupChecklist
  hasCredential: boolean
  hasBaseUrl: boolean
  eligibility: {
    configure: ProviderGuardResult
    enable: ProviderGuardResult
    testConnection: ProviderGuardResult
    runtime: ProviderGuardResult
  }
}

interface SettingsLike extends RotationSettings {
  apiProtocol?: string
  apiFlavor?: string
  customHeaders?: Record<string, string>
  bedrock?: {
    authMode?: string
    region?: string
    baseURL?: string
    apiKey?: string
    accessKeyId?: string
    secretAccessKey?: string
    sessionToken?: string
    profile?: string
    roleArn?: string
    roleSessionName?: string
  }
  baseURL?: string
  defaultModel?: string
  enabled?: boolean
  verificationStatus?: ProviderVerificationStatus
  verificationFingerprint?: string
}

/**
 * v4 covers the key pool but not which of its keys was used last: every turn
 * moves that on, and a pool is verified as a whole. Credential material is
 * stored only as a one-way digest.
 */
const PROVIDER_VERIFICATION_CONTRACT = "provider-connectivity-v4"

const ALLOWED: ProviderGuardResult = { allowed: true }

const BLOCKED = {
  addApiKey: {
    allowed: false,
    code: "missing_credential" as const,
    reason: "Add an API key before continuing.",
    nextAction: "add_api_key" as const,
  },
  addApiKeyToTest: {
    allowed: false,
    code: "missing_credential" as const,
    reason: "Add an API key before testing this provider.",
    nextAction: "add_api_key" as const,
  },
  addApiKeyToRun: {
    allowed: false,
    code: "missing_credential" as const,
    reason: "Add an API key before using this provider at runtime.",
    nextAction: "add_api_key" as const,
  },
  configureBaseUrl: {
    allowed: false,
    code: "missing_base_url" as const,
    reason: "Configure a base URL before continuing.",
    nextAction: "configure_base_url" as const,
  },
  configureBaseUrlToTest: {
    allowed: false,
    code: "missing_base_url" as const,
    reason: "Configure a valid base URL before testing this provider.",
    nextAction: "configure_base_url" as const,
  },
  configureBaseUrlToRun: {
    allowed: false,
    code: "missing_base_url" as const,
    reason: "Configure a valid base URL before using this provider at runtime.",
    nextAction: "configure_base_url" as const,
  },
  invalidBaseUrlToTest: {
    allowed: false,
    code: "invalid_base_url" as const,
    reason: "Configure a valid base URL before testing this provider.",
    nextAction: "configure_base_url" as const,
  },
  invalidBaseUrlToRun: {
    allowed: false,
    code: "invalid_base_url" as const,
    reason: "Configure a valid base URL before using this provider at runtime.",
    nextAction: "configure_base_url" as const,
  },
  enableProviderFirst: {
    allowed: false,
    code: "provider_disabled" as const,
    reason: "Enable this provider before changing the default model.",
    nextAction: "enable_provider" as const,
  },
  enableProviderToRun: {
    allowed: false,
    code: "provider_disabled" as const,
    reason: "Enable this provider before using it at runtime.",
    nextAction: "enable_provider" as const,
  },
}

function hasText(value?: string): boolean {
  return typeof value === "string" && value.trim().length > 0
}

function getCredentialAtIndex(
  apiKeys: string[] | undefined,
  index: number | undefined
): string | undefined {
  if (!Array.isArray(apiKeys) || apiKeys.length === 0) return undefined
  if (
    typeof index === "number" &&
    index >= 0 &&
    index < apiKeys.length &&
    hasText(apiKeys[index])
  ) {
    return apiKeys[index]
  }
  return apiKeys.find((key) => hasText(key))
}

/**
 * The key the next request uses: the rotation's choice while rotation is on,
 * the provider's own key otherwise. Read it once per request, because a random
 * rotation chooses again on every call.
 */
export function getActiveCredential(settings?: SettingsLike): string {
  if (!settings) return ""
  if (settings.apiKeyRotationEnabled) return selectApiKey(settings).apiKey ?? ""
  if (hasText(settings.apiKey)) return settings.apiKey!.trim()
  const keyFromPool = getCredentialAtIndex(settings.apiKeys, settings.currentKeyIndex)
  return keyFromPool?.trim() || ""
}

/** Return true when provider settings include at least one usable credential. */
export function hasAnyCredential(settings?: SettingsLike): boolean {
  if (!settings) return false
  if (hasText(settings.apiKey)) return true
  if (!Array.isArray(settings.apiKeys)) return false
  return settings.apiKeys.some((key) => hasText(key))
}

/** Return true when `value` parses as a valid HTTP or HTTPS URL. */
export function isValidHttpUrl(value?: string): boolean {
  if (!hasText(value)) return false
  try {
    const parsed = new URL(value!)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

/**
 * Synchronous one-way digest (two independent 53-bit lanes, cyrb53-style).
 * The fingerprint only has to change when a credential changes; it must never
 * be a reversible copy of one, because it is persisted beside the row and
 * travels with exports and backups.
 */
function credentialDigest(material: string): string {
  const lane = (seed: number): number => {
    let h1 = 0xdeadbeef ^ seed
    let h2 = 0x41c6ce57 ^ seed
    for (let i = 0; i < material.length; i++) {
      const ch = material.charCodeAt(i)
      h1 = Math.imul(h1 ^ ch, 2654435761)
      h2 = Math.imul(h2 ^ ch, 1597334677)
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
    return 4294967296 * (2097151 & h2) + (h1 >>> 0)
  }
  return `${lane(0x9e3779b1).toString(16)}${lane(0x85ebca77).toString(16)}`
}

function sortedHeaders(settings?: SettingsLike): [string, string][] {
  return Object.entries(settings?.customHeaders ?? {}).sort(([a], [b]) => a.localeCompare(b))
}

/** Build a stable fingerprint of provider settings used to invalidate cached verification results. */
export function buildProviderVerificationFingerprint(settings?: SettingsLike): string {
  const bedrock = settings?.bedrock
  const credentialMaterial = JSON.stringify({
    apiKey: settings?.apiKey?.trim() || "",
    apiKeys: Array.isArray(settings?.apiKeys) ? settings!.apiKeys!.map((key) => key.trim()) : [],
    // Header values can authenticate (Authorization, x-api-key, tenant secrets).
    customHeaders: sortedHeaders(settings),
    bedrock: bedrock
      ? {
          apiKey: bedrock.apiKey?.trim() || "",
          accessKeyId: bedrock.accessKeyId?.trim() || "",
          secretAccessKey: bedrock.secretAccessKey?.trim() || "",
          sessionToken: bedrock.sessionToken?.trim() || "",
        }
      : null,
  })
  return JSON.stringify({
    verificationContract: PROVIDER_VERIFICATION_CONTRACT,
    credential: credentialDigest(credentialMaterial),
    // Decides whether the pool or the single key is the one that was tested.
    rotatesKeys: settings?.apiKeyRotationEnabled === true,
    baseURL: settings?.baseURL?.trim() || "",
    defaultModel: settings?.defaultModel?.trim() || "",
    apiProtocol: settings?.apiProtocol ?? "",
    apiFlavor: settings?.apiFlavor ?? "",
    headerNames: sortedHeaders(settings).map(([name]) => name),
    bedrock: bedrock
      ? {
          authMode: bedrock.authMode ?? "",
          region: bedrock.region?.trim() || "",
          baseURL: bedrock.baseURL?.trim() || "",
          profile: bedrock.profile?.trim() || "",
          roleArn: bedrock.roleArn?.trim() || "",
          roleSessionName: bedrock.roleSessionName?.trim() || "",
        }
      : null,
  })
}

function resolveVerificationStatus(
  settings: SettingsLike | undefined,
  latestTestResult?: {
    success?: boolean
    authoritative?: boolean
    outcome?: "verified" | "failed" | "limited"
  } | null
): { status: ProviderVerificationStatus; fingerprint: string } {
  const fingerprint = buildProviderVerificationFingerprint(settings)
  const persistedStatus = settings?.verificationStatus ?? "unverified"
  const persistedFingerprint = settings?.verificationFingerprint

  if (
    latestTestResult?.success === true &&
    latestTestResult.authoritative !== false &&
    latestTestResult.outcome !== "limited"
  ) {
    return { status: "verified", fingerprint }
  }

  // A verification only describes the configuration it was made against. One
  // recorded without a fingerprint cannot be bound to the current row, so it
  // cannot keep vouching for it after an endpoint or key change.
  if (persistedStatus === "verified" && persistedFingerprint !== fingerprint) {
    return { status: "stale", fingerprint }
  }

  if (latestTestResult?.success === false) {
    if (persistedStatus === "verified") return { status: "stale", fingerprint }
    return { status: persistedStatus === "stale" ? "stale" : "unverified", fingerprint }
  }

  return { status: persistedStatus, fingerprint }
}

export type LatestConnectivityResult =
  | {
      success?: boolean
      message?: string
      authoritative?: boolean
      outcome?: "verified" | "failed" | "limited"
    }
  | null
  | undefined

/** Return credential, base URL, and locality requirements for `providerId`. */
export function getProviderRequirements(providerId: string): ProviderRequirements {
  const catalogEntry = getBuiltInProviderCatalogEntry(providerId)
  const adapter = resolveBuiltInProviderAdapter(providerId)
  if (catalogEntry && adapter) {
    return {
      providerId,
      requiresCredential: adapter.builtInDefaults.requiresCredential,
      requiresBaseUrl: adapter.builtInDefaults.requiresBaseUrl,
      isLocal: adapter.builtInDefaults.isLocal,
    }
  }

  const provider = getAllProviders()[providerId]
  const inferredLocal = isLocalProviderName(providerId as ProviderName)
  if (!provider) {
    return {
      providerId,
      requiresCredential: !inferredLocal,
      requiresBaseUrl: true,
      isLocal: inferredLocal,
    }
  }
  const isLocal = provider?.type === "local" || inferredLocal
  return {
    providerId,
    requiresCredential: provider?.apiKeyRequired ?? !isLocal,
    requiresBaseUrl: provider?.baseURLRequired ?? false,
    isLocal,
  }
}

function hasRequiredConfiguration(
  requirements: ProviderRequirements,
  settings?: SettingsLike
): { hasCredential: boolean; hasBaseUrl: boolean; complete: boolean } {
  const hasCredential = hasAnyCredential(settings)
  // A text no request can be sent to is not a base URL.
  const hasBaseUrl = isValidHttpUrl(resolveEffectiveBaseURL(requirements.providerId, settings))
  const complete =
    (!requirements.requiresCredential || hasCredential) &&
    getBaseUrlProblem(requirements, settings) === undefined
  return { hasCredential, hasBaseUrl, complete }
}

/**
 * What is wrong with the address requests would go to. An address the user
 * typed is checked even where the provider has one of its own.
 */
function getBaseUrlProblem(
  requirements: ProviderRequirements,
  settings?: SettingsLike
): "missing" | "invalid" | undefined {
  if (!requirements.requiresBaseUrl && !hasText(settings?.baseURL)) return undefined
  const effectiveBaseURL = resolveEffectiveBaseURL(requirements.providerId, settings)
  if (!hasText(effectiveBaseURL)) return "missing"
  return isValidHttpUrl(effectiveBaseURL) ? undefined : "invalid"
}

function getEnableGuard(
  requirements: ProviderRequirements,
  settings: SettingsLike | undefined,
  nextEnabled: boolean
): ProviderGuardResult {
  if (!nextEnabled) return ALLOWED
  if (requirements.requiresCredential && !hasAnyCredential(settings)) return BLOCKED.addApiKey
  const baseUrlProblem = getBaseUrlProblem(requirements, settings)
  if (baseUrlProblem === "missing") return BLOCKED.configureBaseUrl
  if (baseUrlProblem === "invalid") return BLOCKED.invalidBaseUrlToRun
  return ALLOWED
}

function getTestGuard(
  requirements: ProviderRequirements,
  settings: SettingsLike | undefined
): ProviderGuardResult {
  if (requirements.requiresCredential && !hasText(getActiveCredential(settings))) {
    return BLOCKED.addApiKeyToTest
  }
  const baseUrlProblem = getBaseUrlProblem(requirements, settings)
  if (baseUrlProblem === "missing") return BLOCKED.configureBaseUrlToTest
  if (baseUrlProblem === "invalid") return BLOCKED.invalidBaseUrlToTest
  return ALLOWED
}

function getRuntimeGuard(
  requirements: ProviderRequirements,
  settings: SettingsLike | undefined
): ProviderGuardResult {
  if (settings?.enabled === false) return BLOCKED.enableProviderToRun
  if (requirements.requiresCredential && !hasText(getActiveCredential(settings)))
    return BLOCKED.addApiKeyToRun
  const baseUrlProblem = getBaseUrlProblem(requirements, settings)
  if (baseUrlProblem === "missing") return BLOCKED.configureBaseUrlToRun
  if (baseUrlProblem === "invalid") return BLOCKED.invalidBaseUrlToRun
  return ALLOWED
}

function getDefaultModelGuard(settings: SettingsLike | undefined): ProviderGuardResult {
  if (settings?.enabled === false) return BLOCKED.enableProviderFirst
  return ALLOWED
}

function createSetupChecklist(params: {
  hasCredential: boolean
  hasBaseUrl: boolean
  defaultModelConfigured: boolean
  verificationStatus: ProviderVerificationStatus
  requiresCredential: boolean
  requiresBaseUrl: boolean
  testGuard: ProviderGuardResult
}): ProviderSetupChecklist {
  const steps: ProviderSetupChecklistStep[] = []

  if (params.requiresCredential) {
    steps.push({
      id: "credential",
      done: params.hasCredential,
      nextAction: params.hasCredential ? undefined : "add_api_key",
      reason: params.hasCredential ? undefined : BLOCKED.addApiKey.reason,
    })
  }

  if (params.requiresBaseUrl) {
    const baseUrlDone = params.hasBaseUrl
    steps.push({
      id: "base_url",
      done: baseUrlDone,
      nextAction: baseUrlDone ? undefined : "configure_base_url",
      reason: baseUrlDone ? undefined : params.testGuard.reason || BLOCKED.configureBaseUrl.reason,
    })
  }

  steps.push({
    id: "default_model",
    done: params.defaultModelConfigured,
    nextAction: params.defaultModelConfigured ? undefined : "select_default_model",
    reason: params.defaultModelConfigured ? undefined : "Select a default model before continuing.",
  })

  const prerequisitesDone = steps.every((step) => step.done)
  const verificationReason = !prerequisitesDone
    ? "Complete setup prerequisites before verifying this provider."
    : params.verificationStatus === "stale"
      ? "Provider configuration changed. Re-run verification."
      : params.verificationStatus === "verified"
        ? undefined
        : "Run a connection test to verify this provider."

  steps.push({
    id: "verification",
    done: params.verificationStatus === "verified",
    nextAction: params.verificationStatus === "verified" ? undefined : "verify_connection",
    reason: verificationReason,
  })

  const completed = steps.filter((step) => step.done).length
  const nextPending = steps.find((step) => !step.done)

  return {
    steps,
    total: steps.length,
    completed,
    isComplete: completed === steps.length,
    nextAction: nextPending?.nextAction,
  }
}

/** Evaluate readiness, setup checklist, and action eligibility for a built-in provider. */
export function evaluateBuiltInProviderCompleteness(
  providerId: string,
  settings?: Partial<UserProviderSettings>,
  latestTestResult?: LatestConnectivityResult
): BuiltInProviderCompleteness {
  const requirements = getProviderRequirements(providerId)
  const configState = hasRequiredConfiguration(requirements, settings)
  const testConnectionGuard = getTestGuard(requirements, settings)
  const verification = resolveVerificationStatus(settings, latestTestResult)

  const readiness: ProviderReadinessState = !configState.complete
    ? "unconfigured"
    : verification.status === "verified"
      ? "verified"
      : "configured"

  const defaultModelConfigured =
    hasText(settings?.defaultModel) || hasText(getAllProviders()[providerId]?.defaultModel)
  const setupChecklist = createSetupChecklist({
    hasCredential: configState.hasCredential,
    hasBaseUrl: configState.hasBaseUrl,
    defaultModelConfigured,
    verificationStatus: verification.status,
    requiresCredential: requirements.requiresCredential,
    requiresBaseUrl: requirements.requiresBaseUrl,
    testGuard: testConnectionGuard,
  })

  return {
    readiness,
    verificationStatus: verification.status,
    verificationFingerprint: verification.fingerprint,
    setupChecklist,
    hasCredential: configState.hasCredential,
    hasBaseUrl: configState.hasBaseUrl,
    eligibility: {
      configure: ALLOWED,
      enable: getEnableGuard(requirements, settings, true),
      testConnection: testConnectionGuard,
      defaultModel: getDefaultModelGuard(settings),
      runtime: getRuntimeGuard(requirements, settings),
    },
  }
}

/**
 * True when a custom endpoint is legitimately reached without an API key: it
 * listens on loopback / a private network (a local engine or LAN gateway), or
 * its static headers already carry the credential (a header-authenticated
 * relay). The create dialog lets such a row be saved with no key, so the
 * enable/test/runtime guards must accept it too — the same rule built-in local
 * providers get from their catalog entry.
 */
export function customProviderAllowsKeyless(
  provider: Pick<Partial<CustomProviderSettings>, "baseURL" | "customHeaders"> | undefined
): boolean {
  if (
    Object.entries(provider?.customHeaders ?? {}).some(
      ([name, value]) => isCredentialHeaderName(name) && hasText(value)
    )
  ) {
    return true
  }
  if (!isValidHttpUrl(provider?.baseURL)) return false
  return isPrivateOrLinkLocalHostname(new URL(provider!.baseURL!.trim()).hostname)
}

/** Evaluate readiness, setup checklist, and action eligibility for a custom provider. */
export function evaluateCustomProviderCompleteness(
  provider: Partial<CustomProviderSettings> | undefined,
  latestTestResult?: LatestConnectivityResult
): CustomProviderCompleteness {
  const keyless = customProviderAllowsKeyless(provider)
  const hasCredential = hasAnyCredential(provider) || keyless
  const typedBaseUrl = hasText(provider?.baseURL)
  const hasBaseUrl = isValidHttpUrl(provider?.baseURL)

  const enable = !hasCredential
    ? BLOCKED.addApiKey
    : !typedBaseUrl
      ? BLOCKED.configureBaseUrl
      : !hasBaseUrl
        ? BLOCKED.invalidBaseUrlToRun
        : ALLOWED

  const testConnection = !hasCredential
    ? BLOCKED.addApiKeyToTest
    : !typedBaseUrl
      ? BLOCKED.configureBaseUrlToTest
      : !hasBaseUrl
        ? BLOCKED.invalidBaseUrlToTest
        : ALLOWED

  const runtime =
    provider?.enabled === false
      ? BLOCKED.enableProviderToRun
      : !hasCredential
        ? BLOCKED.addApiKeyToRun
        : !typedBaseUrl
          ? BLOCKED.configureBaseUrlToRun
          : !hasBaseUrl
            ? BLOCKED.invalidBaseUrlToRun
            : ALLOWED

  const verification = resolveVerificationStatus(provider, latestTestResult)
  const readiness: ProviderReadinessState =
    !hasCredential || !hasBaseUrl
      ? "unconfigured"
      : verification.status === "verified"
        ? "verified"
        : "configured"

  const setupChecklist = createSetupChecklist({
    hasCredential,
    hasBaseUrl,
    defaultModelConfigured: hasText(provider?.defaultModel),
    verificationStatus: verification.status,
    requiresCredential: !keyless,
    requiresBaseUrl: true,
    testGuard: testConnection,
  })

  return {
    readiness,
    verificationStatus: verification.status,
    verificationFingerprint: verification.fingerprint,
    setupChecklist,
    hasCredential,
    hasBaseUrl,
    eligibility: {
      configure: ALLOWED,
      enable,
      testConnection,
      runtime,
    },
  }
}
