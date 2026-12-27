/**
 * What a request to a provider signs in with: who pays for it, and whether the
 * provider has refused it. The planner, the attempts of a turn and the budgets
 * ask here, so a plan is one thing everywhere.
 */

import type {
  AppSettings,
  BuiltinEngine,
  Character,
  ChatSession,
  SendOptions,
} from "@cognia/agent-config-types"
import { createDiagnostic } from "@cognia/diagnostics"
import { isCodexChatProviderId } from "@cognia/plugin-contract/types/subscription/index"
import {
  hasOnlyRefusedKeys,
  recordKeyVerdict,
} from "@cognia/provider-core/providers/api-key-rotation"
import {
  buildProviderVerificationFingerprint,
  getActiveCredential,
} from "@cognia/provider-core/providers/completeness"
import { isVendorEndpoint } from "@cognia/provider-core/providers/endpoint-origin"
import {
  providerDisplayName,
  type ProviderModelSources,
} from "@cognia/provider-routing/provider-model-catalog"
import type { CredentialState } from "@cognia/provider-routing/provider-routing-engine"

import { resolveAccountId } from "@/lib/ai/agent/execution/account-environment"
import {
  claudeCodeServesNatively,
  defaultEngineForProvider,
} from "@/lib/ai/agent/runtime-catalog/types"
import { getProviderSignIns, seesSignIns } from "@/lib/ai/provider-availability"
import { ccswitchApiKeyEnv } from "@/lib/ai/providers/ccswitch-relay-env"
import { isNamedAccount } from "@/lib/ai/providers/provider-attempt-options"
import { dispatchHostDiagnostic } from "@/lib/diagnostics/bus"
import { hostProviderKey } from "@/lib/host-secrets/provider-key-store"
import { hasOwnKey } from "@/lib/host-secrets/remote-host-keys"
import { getSubscriptionProvider } from "@/lib/subscription/core/provider-registry"
import { useSettingsStore } from "@/stores/settings"
import { useRefusedSignInStore } from "@/stores/settings/refused-sign-in-store"
import type { GatewayRequestOutcome } from "@/types/gateway"

/** The settings a credential is chosen from. */
export type CredentialSettings = ProviderModelSources &
  Partial<
    Pick<
      AppSettings,
      "defaultProvider" | "defaultAccountIds" | "activeProviderId" | "apiKey" | "apiBaseUrl"
    >
  >

/** What a turn says about its sign-in, beside the settings. */
export interface CredentialTurn {
  session?: ChatSession | null
  character?: Character | null
  /** Absent, each provider runs on its own engine. */
  engine?: BuiltinEngine
}

/** An account, or a key only the host knows. */
const SIGN_IN = "sign-in"

/**
 * How long a refused sign-in is left alone where nobody says that it was renewed:
 * on a device whose Host holds the account.
 */
const UNSEEN_REFUSAL_MS = 15 * 60_000

/** What a refusal is kept under. A sign-in's ends when the address it goes to changes. */
function refusalOf(
  from: typeof SIGN_IN | { heldKey: string },
  row: ReturnType<typeof rowOf>
): string {
  if (from !== SIGN_IN) return from.heldKey
  // Another default model signs in the same way.
  const address = row && { ...row, defaultModel: undefined }
  return `${SIGN_IN}:${buildProviderVerificationFingerprint(address)}`
}

interface CredentialSource {
  /** A plan pays, not a metered key. */
  plan: boolean
  /** What signs in: a key saved with the provider, another key held here, or an account. */
  from: "saved-key" | typeof SIGN_IN | { heldKey: string }
}

/**
 * The credential as far as settings and sign-ins tell before a request resolves
 * its own (`providerCredentials`, `env`), which follows the same order:
 *
 * - Claude Code on Anthropic: an account the turn or the settings name, a CC
 *   Switch relay, the active account, then the saved key.
 * - Everything else: the saved key, unless the turn names an account or the
 *   provider is a plan. A Claude sign-in is not among them, since only Claude
 *   Code can use one.
 *
 * An account nobody has answered about yet may exist, so it counts unless a key
 * is saved.
 */
function credentialSource(
  settings: CredentialSettings,
  providerId: string,
  { session, character, engine = defaultEngineForProvider(providerId) }: CredentialTurn
): CredentialSource {
  const { accounts, complete } = getProviderSignIns()
  const row = rowOf(settings, providerId)
  const accountOf = () => resolveAccountId(providerId, session, character, settings as AppSettings)
  if (claudeCodeServesNatively(providerId)) {
    if (engine !== "claude-agent-sdk") return { plan: false, from: keyOf(providerId, row) }
    const accountId = accountOf()
    const heldKey = accountId ? undefined : ccswitchApiKeyEnv(settings)?.ANTHROPIC_API_KEY
    if (heldKey) return { plan: false, from: { heldKey } }
    if (accountId || (accounts[providerId] ?? (!complete && !hasOwnKey(row)))) {
      return { plan: true, from: SIGN_IN }
    }
    return { plan: false, from: keyOf(providerId, row) }
  }
  const definition = getSubscriptionProvider(providerId, settings.customProviders)
  if (definition?.billingMode === "subscription") return { plan: true, from: SIGN_IN }
  if (!definition) return { plan: false, from: keyOf(providerId, row) }
  const accountId = accountOf()
  if (hasOwnKey(row) && !isNamedAccount(accountId, session, character)) {
    return { plan: false, from: "saved-key" }
  }
  return {
    plan:
      isCodexChatProviderId(providerId) &&
      (Boolean(accountId) || (accounts[providerId] ?? !complete)),
    from: SIGN_IN,
  }
}

/** The saved key, else the one sealed on this host, else whatever the paired host fills in. */
function keyOf(providerId: string, row: ReturnType<typeof rowOf>): CredentialSource["from"] {
  if (hasOwnKey(row)) return "saved-key"
  const heldKey = isVendorEndpoint(providerId, row?.baseURL)
    ? hostProviderKey(providerId)
    : undefined
  return heldKey ? { heldKey } : SIGN_IN
}

function rowOf(settings: CredentialSettings, providerId: string) {
  return (
    settings.customProviders?.find((provider) => provider.id === providerId) ??
    settings.providerSettings?.[providerId]
  )
}

/** Whether a plan will pay the request, as far as anyone can tell before it is sent. */
export function isPlanPaid(
  settings: CredentialSettings,
  providerId: string,
  turn: CredentialTurn = {}
): boolean {
  return credentialSource(settings, providerId, turn).plan
}

/** The gateway keeps no conversation and never runs Claude Code itself. */
export const GATEWAY_TURN: CredentialTurn = { engine: "ai-sdk" }

/** What the planner needs to know of a provider's credential. */
export function credentialState(
  settings: CredentialSettings,
  providerId: string,
  turn: CredentialTurn = {}
): CredentialState {
  const { plan, from } = credentialSource(settings, providerId, turn)
  const row = rowOf(settings, providerId)
  if (from === "saved-key") return { plan, refused: hasOnlyRefusedKeys(row) }
  const kept = useRefusedSignInStore.getState().refused[providerId]
  return {
    plan,
    refused:
      kept?.credential === refusalOf(from, row) &&
      (seesSignIns() || Date.now() - kept.at < UNSEEN_REFUSAL_MS),
  }
}

// ---- What a provider said about a credential ---------------------------------

/** What one request signed in with. No key means an account, or a key the host filled in. */
export interface UsedCredential {
  key?: string
}

/**
 * The credential a turn was sent with. Undefined for one that went through the
 * local gateway, which keeps its own record of the keys it uses.
 */
export function credentialOfSend({
  env,
  execution,
  providerCredentials,
}: Pick<SendOptions, "env" | "execution" | "providerCredentials">): UsedCredential | undefined {
  if (execution?.route.kind === "gateway") return undefined
  const key =
    execution?.runtimeAdapter === "claude-agent-sdk"
      ? env?.CLAUDE_CODE_OAUTH_TOKEN?.trim()
        ? undefined
        : env?.ANTHROPIC_API_KEY?.trim()
      : providerCredentials?.account
        ? undefined
        : providerCredentials?.apiKey?.trim()
  return key ? { key } : {}
}

/**
 * The saved key a gateway request was sent with, when it is still the one saved.
 * The gateway tells no more of a key than its last characters
 * (`cooldown::key_fingerprint`), and rests the keys of a pool and each account
 * by itself.
 */
export function savedGatewayKey(
  settings: CredentialSettings | null | undefined,
  {
    providerId,
    keyFingerprint,
    subscriptionAccountId,
  }: Pick<GatewayRequestOutcome, "providerId" | "keyFingerprint" | "subscriptionAccountId">
): string | undefined {
  const row = settings ? rowOf(settings, providerId) : undefined
  if (subscriptionAccountId || !hasOwnKey(row) || row?.apiKeyRotationEnabled) return undefined
  const key = getActiveCredential(row)
  return key && keyFingerprint === `…${key.length > 4 ? key.slice(-4) : ""}` ? key : undefined
}

/**
 * Remember that a provider refused a credential, or accepted it. Aliases and
 * Auto pass over a refused one until it is replaced or signed in again, and the
 * user is told once which one it is. A model the user names is still asked.
 */
export async function recordCredentialVerdict(
  providerId: string,
  { key }: UsedCredential,
  verdict: { refused: boolean; error?: string }
): Promise<void> {
  const { settings, setProviderConfig, updateCustomProvider } = useSettingsStore.getState()
  const custom = settings?.customProviders?.find((provider) => provider.id === providerId)
  const saved = custom ?? settings?.providerSettings?.[providerId]
  let changed = false
  if (key && [saved?.apiKey, ...(saved?.apiKeys ?? [])].some((one) => one?.trim() === key)) {
    const verdictAt = { ...verdict, now: Date.now() }
    if (!recordKeyVerdict(saved, key, verdictAt)) return
    // Judged again on the row as it is when the write runs: turns overlap.
    const patch = (row: Parameters<typeof recordKeyVerdict>[0]) => {
      const usage = recordKeyVerdict(row, key, verdictAt)
      changed = usage !== null
      return usage
    }
    await (custom ? updateCustomProvider : setProviderConfig)(providerId, patch)
  } else {
    const heldHere = [ccswitchApiKeyEnv(settings)?.ANTHROPIC_API_KEY, hostProviderKey(providerId)]
    // The key was replaced or removed while the request was out.
    if (key && !heldHere.includes(key)) return
    const { refused, refuse, forget } = useRefusedSignInStore.getState()
    const credential = refusalOf(key ? { heldKey: key } : SIGN_IN, saved)
    changed = verdict.refused !== (refused[providerId]?.credential === credential)
    if (verdict.refused) refuse(providerId, credential)
    else if (changed) forget(providerId)
  }
  if (!changed) return
  told.delete(providerId)
  if (verdict.refused) announceRefusedCredential(providerId)
}

/** Providers whose refusal the user was told about since the app started. */
const told = new Set<string>()

/** The name a notice calls a provider by. */
export function providerLabel(providerId: string): string {
  return providerDisplayName(providerId, useSettingsStore.getState().settings ?? {})
}

/** Say which credential needs a hand. Once, until it works or is refused anew. */
export function announceRefusedCredential(providerId: string): void {
  if (told.has(providerId)) return
  told.add(providerId)
  dispatchHostDiagnostic(
    createDiagnostic("credentialRefused", {
      source: "provider",
      meta: { providerId, extra: { provider: providerLabel(providerId) } },
    })
  )
}
