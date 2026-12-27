/**
 * The connection a diagnostic tests: what a new chat on the provider would send
 * with, or the same provider with another of its keys.
 *
 * Key, address and headers come from the resolvers the chat calls, as one
 * piece. A key goes only to the address it was entered for, which means one
 * scheme, host and port.
 */

import type { AppSettings, FeatureCallCredentials } from "@cognia/agent-config-types"
import { selectApiKey } from "@cognia/provider-core/providers/api-key-rotation"
import { resolveEffectiveBaseURL } from "@cognia/provider-core/providers/completeness"
import { findCustomProvider } from "@cognia/provider-routing/provider-model-catalog"
import { isBuiltInProviderId } from "@cognia/provider-types/built-in-provider-catalog"
import { isLocalProviderName } from "@cognia/provider-types/local-provider"
import type { CustomProviderSettings, UserProviderSettings } from "@cognia/provider-types/provider"
import {
  isCredentialHeaderName,
  splitProviderSecrets,
} from "@cognia/provider-types/provider-secrets"

import {
  resolveAccountEnv,
  resolveAccountId,
  SubscriptionAccountResolutionError,
} from "@/lib/ai/agent/execution/account-environment"
import { claudeCodeServesNatively } from "@/lib/ai/agent/runtime-catalog/types"
import { llmRequestUrl } from "@/lib/ai/llm-request-url"
import { credentialAffinityOf } from "@/lib/ai/operations/credential-affinity"
import { localEngineInferenceURL } from "@/lib/ai/provider-resolution"
import {
  activeCcswitchRelay,
  type AnthropicConnection,
} from "@/lib/ai/providers/ccswitch-relay-env"
import {
  resolveProviderAttemptOptions,
  type ProviderAttemptOptions,
} from "@/lib/ai/providers/provider-attempt-options"
import { hasOwnKey, isRemoteHostKeyedProvider } from "@/lib/host-secrets/remote-host-keys"
import { getSubscriptionProvider } from "@/lib/subscription/core/provider-registry"
import { getActiveAccount } from "@/lib/subscription/core/transport"

import { ProviderDiagnosticError } from "./error"

/** `chat` is what a new chat signs in with. The others name a key in the provider's row. */
export type ProviderDiagnosticCredentialId = "chat" | "saved" | `pool:${number}`

export interface ProviderDiagnosticConnection {
  credentials: FeatureCallCredentials
  endpoint: string
  /** Which key or account this is, without the key. Another account is another value. */
  credentialFingerprint: string
  /** False when nothing in `credentials` identifies the person, as for a local engine. */
  holdsSecret: boolean
  protocolAdapterSpec?: ProviderAttemptOptions["protocolAdapterSpec"]
  defaultModel?: string
}

export interface ProviderDiagnosticConnectionDependencies {
  resolveAttempt?: typeof resolveProviderAttemptOptions
  resolveAccountEnv?: typeof resolveAccountEnv
  getActiveAccount?: (providerId: string) => Promise<{ activeAccountId?: string | null }>
}

type ProviderRow = Partial<UserProviderSettings> & Partial<CustomProviderSettings>
type ProviderRows = Pick<AppSettings, "providerSettings" | "customProviders">

export function providerRowOf(
  providerId: string,
  rows: ProviderRows
): UserProviderSettings | CustomProviderSettings | undefined {
  return findCustomProvider(providerId, rows) ?? rows.providerSettings?.[providerId]
}

// ---- Addresses -------------------------------------------------------------

function originOf(address: string | undefined): string | null {
  try {
    const url = new URL(address?.trim() ?? "")
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null
  } catch {
    return null
  }
}

/** Whether two addresses belong to the same server, so one key serves both. */
export function sameOrigin(left: string | undefined, right: string | undefined): boolean {
  const origin = originOf(left)
  return origin !== null && origin === originOf(right)
}

/** The address of a provider's row, or the one the provider is reached at without one. */
export function configuredAddress(
  providerId: string,
  row: ProviderRow | undefined
): string | undefined {
  return (
    resolveEffectiveBaseURL(providerId, row) ??
    (isBuiltInProviderId(providerId)
      ? llmRequestUrl({ provider: providerId, protocol: row?.apiProtocol, model: "" })
      : undefined)
  )
}

/**
 * Whether what this provider signs in with may be sent to `address`. An account
 * counts even when nobody has asked yet whether one is signed in.
 */
export function mayReceiveCredential(
  providerId: string,
  rows: ProviderRows,
  address: string
): boolean {
  const row = providerRowOf(providerId, rows)
  const holdsSecret =
    // A cleared field is stored blank.
    splitProviderSecrets(row).secrets.some(({ value }) => value && String(value).trim()) ||
    Boolean(getSubscriptionProvider(providerId, rows.customProviders))
  return !holdsSecret || sameOrigin(address, configuredAddress(providerId, row))
}

/** An address of a local engine is given as its root; requests go below it. */
export function requestAddress(providerId: string, address: string): string {
  return isLocalProviderName(providerId) ? localEngineInferenceURL(address) : address
}

// ---- Credentials -----------------------------------------------------------

function keyOf(row: ProviderRow | undefined, credentialId: string): string {
  const pooled = /^pool:(\d+)$/.exec(credentialId)
  const key = (pooled ? row?.apiKeys?.[Number(pooled[1])] : row?.apiKey)?.trim()
  if (!key || (!pooled && credentialId !== "saved")) {
    throw new ProviderDiagnosticError(
      "key-missing",
      `Provider diagnostic credential ${credentialId} is not configured`
    )
  }
  return key
}

/** The settings with this key as the provider's only one, so the resolver can use no other. */
function withOnlyKey(
  settings: AppSettings,
  providerId: string,
  connection: Partial<AnthropicConnection> & { apiKey: string }
): AppSettings {
  const only = { apiKeys: undefined, apiKeyRotationEnabled: false, ...connection }
  const custom = findCustomProvider(providerId, settings)
  const row = settings.providerSettings?.[providerId]
  return {
    ...settings,
    ...(row && {
      providerSettings: {
        ...settings.providerSettings,
        // A custom provider's shadow row holds parameters, never the key in use.
        [providerId]: custom ? { ...row, apiKeyRotationEnabled: false } : { ...row, ...only },
      },
    }),
    ...(!row &&
      !custom && {
        providerSettings: {
          ...settings.providerSettings,
          [providerId]: { providerId, enabled: true, defaultModel: "", ...only },
        },
      }),
    ...(custom && {
      customProviders: settings.customProviders!.map((entry) =>
        entry === custom ? { ...entry, ...only } : entry
      ),
    }),
  }
}

/**
 * The settings with the key a new chat takes, before accounts are considered.
 * Claude Code gets its key through the environment, which prefers a CC Switch
 * relay, then an account, then the saved key.
 */
async function withChatKey(
  providerId: string,
  accountId: string | null,
  settings: AppSettings,
  accountEnv: typeof resolveAccountEnv
): Promise<AppSettings> {
  if (claudeCodeServesNatively(providerId)) {
    let env: Record<string, string>
    try {
      env = await accountEnv(providerId, accountId)
    } catch (error) {
      if (!(error instanceof SubscriptionAccountResolutionError)) throw error
      throw new ProviderDiagnosticError("not-configured", error.message, {}, { cause: error })
    }
    if (env.ANTHROPIC_API_KEY) {
      return withOnlyKey(settings, providerId, {
        apiKey: env.ANTHROPIC_API_KEY,
        baseURL: env.ANTHROPIC_BASE_URL || undefined,
        // The row's headers are for the row's address, which may be another one.
        customHeaders: activeCcswitchRelay(settings)?.customHeaders,
      })
    }
    if (Object.keys(env).length > 0) {
      throw new ProviderDiagnosticError(
        "claude-account",
        "Chats sign in with a Claude account through Claude Code, which a diagnostic cannot call."
      )
    }
  }
  // Rotation is asked which key is next, and the answer is not used up.
  const pool = settings.providerSettings?.[providerId] ?? findCustomProvider(providerId, settings)
  const next = pool?.apiKeyRotationEnabled ? selectApiKey(pool).apiKey : undefined
  return next ? withOnlyKey(settings, providerId, { apiKey: next }) : settings
}

/** Everything in the credentials that says who is asking. */
function secretParts(credentials: FeatureCallCredentials): string[] {
  const headers = Object.entries(credentials.headers ?? {})
    .filter(([name]) => isCredentialHeaderName(name))
    .map(([name, value]) => `${name.toLowerCase()}:${value}`)
    .sort()
  const { apiKey, accessKeyId, profile, roleArn, bedrockAuthMode } = credentials
  return [
    ...[apiKey, accessKeyId, profile, roleArn].filter((part): part is string => Boolean(part)),
    ...(bedrockAuthMode === "default-chain" ? [bedrockAuthMode] : []),
    ...headers,
  ]
}

/** Names a credential in stored records. The key itself cannot be read back from it. */
export function credentialFingerprintOf(
  providerId: string,
  credential: { accountId?: string; secrets?: string[] }
): string {
  const { accountId, secrets } = credential
  const identity = accountId
    ? `account:${accountId}`
    : secrets?.length
      ? `key:${credentialAffinityOf(secrets.join("\u0000")).split(":")[1]}`
      : "none"
  return `credential:${providerId}:${identity}`
}

async function accountOf(
  providerId: string,
  accountId: string | null,
  settings: AppSettings,
  activeAccount: NonNullable<ProviderDiagnosticConnectionDependencies["getActiveAccount"]>
): Promise<string> {
  if (accountId) return accountId
  const definition = getSubscriptionProvider(providerId, settings.customProviders)
  const active = definition ? await activeAccount(definition.id) : undefined
  return active?.activeAccountId ?? "active"
}

/** Resolve the connection for one credential of a provider. Nothing is sent to the provider. */
export async function resolveDiagnosticConnection(
  providerId: string,
  credentialId: string,
  settings: AppSettings,
  dependencies: ProviderDiagnosticConnectionDependencies = {}
): Promise<ProviderDiagnosticConnection> {
  const resolveAttempt = dependencies.resolveAttempt ?? resolveProviderAttemptOptions
  const chosen =
    credentialId === "chat" ? undefined : keyOf(providerRowOf(providerId, settings), credentialId)
  const accountId = chosen ? null : resolveAccountId(providerId, null, null, settings)
  const effective = chosen
    ? withOnlyKey(settings, providerId, { apiKey: chosen })
    : await withChatKey(
        providerId,
        accountId,
        settings,
        dependencies.resolveAccountEnv ?? resolveAccountEnv
      )
  const attempt = await resolveAttempt(providerId, effective, accountId)
  const credentials = attempt.providerCredentials
  if (!credentials) {
    throw new ProviderDiagnosticError(
      "not-configured",
      `Provider ${providerId} is not configured for diagnostics`
    )
  }
  if (chosen && credentials.apiKey !== chosen) {
    throw new ProviderDiagnosticError(
      "key-not-used",
      `Provider ${providerId} signs in with its account, not with this key`
    )
  }
  const row = providerRowOf(providerId, effective)
  if (!credentials.apiKey && isRemoteHostKeyedProvider(providerId) && !hasOwnKey(row)) {
    throw new ProviderDiagnosticError(
      "host-key",
      `The key of provider ${providerId} is held by the paired Host`
    )
  }
  const endpoint = credentials.baseURL?.trim() || configuredAddress(providerId, row)
  if (!endpoint || !originOf(endpoint)) {
    throw new ProviderDiagnosticError(
      "no-address",
      `Provider ${providerId} has no address a diagnostic can call`
    )
  }

  const secrets = secretParts(credentials)
  const ownKeys = [
    row?.apiKey,
    ...(row?.apiKeys ?? []),
    effective.providerSettings?.[providerId]?.apiKey,
  ].map((key) => key?.trim())
  const fromAccount = Boolean(credentials.apiKey) && !ownKeys.includes(credentials.apiKey?.trim())
  const usedAccount = fromAccount
    ? await accountOf(
        providerId,
        accountId,
        settings,
        dependencies.getActiveAccount ?? getActiveAccount
      )
    : undefined

  return {
    credentials: { ...credentials, baseURL: endpoint },
    endpoint,
    credentialFingerprint: credentialFingerprintOf(providerId, {
      accountId: usedAccount,
      secrets,
    }),
    holdsSecret: secrets.length > 0,
    protocolAdapterSpec: attempt.protocolAdapterSpec,
    defaultModel: attempt.defaultModel,
  }
}
