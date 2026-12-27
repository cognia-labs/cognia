// ADR-0028 — per-`query()` env injection: resolve the env tuple for the
// account that will serve this turn.
//
// `resolveSendOptions` consumes both and merges them into `opts.env` ahead of
// other env layers (e.g. `debugMode`). The dispatch chain on the sidecar side
// (`sidecar/dispatch/anthropic.mjs:117`) then spreads them onto
// `{ ...process.env, ...sendOptions.env }` so the spawned CLI subprocess
// inherits the right OAuth identity, `CLAUDE_CONFIG_DIR`, base URL, and proxy
// for this specific session — without flipping the global `ActiveAccountState`
// pointer.

import { transport } from "@/lib/tauri"
import { isStandaloneChatMode } from "@/lib/runtime/standalone-mode"
import { detectHostProfile } from "@/lib/platform/capabilities"
import { getActiveAccount } from "@/lib/subscription/core/transport"
import { useAccountStore } from "@/stores/account/account-store"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { getSubscriptionProvider } from "@/lib/subscription/core/provider-registry"
import { isExternalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"
import { ccswitchApiKeyEnv } from "@/lib/ai/providers/ccswitch-relay-env"
import { getActiveCredential } from "@cognia/provider-core/providers/completeness"
import { claudeCodeBaseURL } from "@cognia/provider-types/provider-protocol"
import type {
  AppSettings,
  Character,
  ChatSession,
  SendOptions,
  SubscriptionAccountProvider,
} from "@cognia/agent-config-types"

export function subscriptionAccountProviderFor(
  providerId: string,
  customProviders: AppSettings["customProviders"] = useSettingsStore.getState().settings
    ?.customProviders
): SubscriptionAccountProvider | null {
  return getSubscriptionProvider(providerId, customProviders)?.id ?? null
}

export class SubscriptionAccountResolutionError extends Error {
  override readonly name = "SubscriptionAccountResolutionError"

  constructor(
    readonly providerId: string,
    readonly accountId: string,
    message: string,
    readonly cause?: unknown
  ) {
    super(message)
  }
}

/**
 * Walk the ADR-0028 precedence chain to pick the accountId for this turn:
 *
 *   session.accountId
 *     ?? character.accountIdOverride
 *     ?? settings.defaultAccountIds[providerId]
 *     ?? null
 *
 * A `null` result tells the environment resolver to validate and use the
 * provider's active pointer. Pure: no I/O.
 */
export function resolveAccountId(
  providerId: string,
  session: ChatSession | null | undefined,
  character: Character | null | undefined,
  settings: AppSettings | null | undefined
): string | null {
  const customProviders = settings?.customProviders
  const scopedProvider = subscriptionAccountProviderFor(providerId, customProviders)
  const cleanDefaultProvider = isExternalAgentProviderId(settings?.defaultProvider)
    ? undefined
    : settings?.defaultProvider
  const cleanSessionProvider = isExternalAgentProviderId(session?.providerOverride)
    ? undefined
    : session?.providerOverride
  if (session?.accountId) {
    const sessionOwnerProvider =
      cleanSessionProvider ?? character?.providerId ?? cleanDefaultProvider ?? "anthropic"
    const sessionFamily = subscriptionAccountProviderFor(sessionOwnerProvider, customProviders)
    if (!scopedProvider || sessionFamily === scopedProvider) {
      return session.accountId
    }
  }
  if (character?.accountIdOverride) {
    const characterOwnerProvider = character.providerId ?? cleanDefaultProvider ?? "anthropic"
    const characterFamily = subscriptionAccountProviderFor(characterOwnerProvider, customProviders)
    if (!scopedProvider || characterFamily === scopedProvider) {
      return character.accountIdOverride
    }
  }
  if (providerId === "anthropic" && ccswitchApiKeyEnv(settings)) return null
  if (scopedProvider) {
    const scopedDefault = settings?.defaultAccountIds?.[scopedProvider]
    if (scopedDefault) return scopedDefault
  }
  return null
}

/**
 * The env Claude Code reads to call an Anthropic-protocol endpoint with a key
 * (ADR-0268 §3): the key, the endpoint's root when it is not Anthropic's own,
 * and the endpoint's static headers. The Claude Code process inherits no
 * credential from the sidecar (`ENV_STRIP_PATTERNS`), so this is the only key
 * it sees.
 */
function claudeCodeKeyEnv(
  apiKey: string,
  baseURL: string | undefined,
  headers: Record<string, string> | undefined
): Record<string, string> {
  const root = claudeCodeBaseURL(baseURL)
  const headerLines = Object.entries(headers ?? {})
    .map(([name, value]) => `${name}: ${value}`)
    .join("\n")
  return {
    ANTHROPIC_API_KEY: apiKey,
    ...(root ? { ANTHROPIC_BASE_URL: root } : {}),
    ...(headerLines ? { ANTHROPIC_CUSTOM_HEADERS: headerLines } : {}),
  }
}

/**
 * The Anthropic key saved under Settings → Providers, for a person with an API
 * key and no Claude subscription. Taken only when no account was chosen and
 * none is active, after a CC Switch relay. The key is the one a direct call
 * would use, so a pooled row rotates here too. `null` when the provider is off
 * or has no key of its own.
 */
export function anthropicProviderKeyEnv(
  settings: Pick<AppSettings, "providerSettings"> | null | undefined
): Record<string, string> | null {
  const config = settings?.providerSettings?.anthropic
  const apiKey = config?.enabled === false ? "" : getActiveCredential(config)
  if (!apiKey) return null
  return claudeCodeKeyEnv(apiKey, config?.baseURL, config?.customHeaders)
}

/**
 * Whether this device holds an Anthropic key Claude Code can run on without
 * an account: the provider's saved key or an active CC Switch relay. Reads the
 * hydrated settings store when the caller passes no settings of its own.
 */
export function hasClaudeCodeKey(
  settings:
    | Pick<AppSettings, "activeProviderId" | "apiKey" | "apiBaseUrl" | "providerSettings">
    | null
    | undefined = useSettingsStore.getState().settings
): boolean {
  return Boolean(ccswitchApiKeyEnv(settings) ?? anthropicProviderKeyEnv(settings))
}

/**
 * Claude Code on a provider other than Anthropic whose endpoint speaks
 * Anthropic's protocol (a relay, DeepSeek's or Kimi's Anthropic endpoint, a
 * custom Anthropic deployment) calls it directly with the provider's key and
 * root URL. `null` for any other provider: Claude Code reaches those through
 * the local gateway, which translates.
 */
export function claudeCodeEndpointEnv(
  credentials: SendOptions["providerCredentials"]
): Record<string, string> | null {
  const apiKey = credentials?.apiKey?.trim()
  if (credentials?.protocol !== "anthropic" || !apiKey || !credentials.baseURL?.trim()) return null
  return claudeCodeKeyEnv(apiKey, credentials.baseURL, credentials.headers)
}

/**
 * Fetch the per-account env tuple from the Rust subscription layer
 * (`subscription/active.rs::env_for_account`). The Rust side ensure-creates
 * the per-account `CLAUDE_CONFIG_DIR` directory and returns the OAuth /
 * `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_BASE_URL` / `ANTHROPIC_CUSTOM_HEADER_*`
 * pairs plus `CLAUDE_CONFIG_DIR`.
 *
 * A missing or stale selection is a typed failure. This prevents a send from
 * inheriting a bearer left in the sidecar process or another provider's active
 * projection. Non-subscription providers and standalone mode do not use this
 * account system and return an empty record.
 *
 * Callers merge this on top of `process.env` semantics (the sidecar does the
 * `{ ...process.env, ...env }` spread); duplicate keys make the account env
 * authoritative — exactly the intent.
 */
export async function resolveAccountEnv(
  providerId: string,
  accountId: string | null
): Promise<Record<string, string>> {
  if (isStandaloneChatMode()) return {}
  const scopedProvider = subscriptionAccountProviderFor(providerId)
  if (!scopedProvider) return {}
  if (isCompanionShell()) return {}
  const localAccountId = useAccountStore.getState().unlockedAccountId
  if (!localAccountId) {
    throw new SubscriptionAccountResolutionError(
      providerId,
      accountId ?? "",
      "A local account must be unlocked before a provider account can be resolved."
    )
  }
  if (providerId === "anthropic" && !accountId) {
    const relayEnv = ccswitchApiKeyEnv(useSettingsStore.getState().settings)
    if (relayEnv) return relayEnv
  }
  let resolvedAccountId = accountId
  const assertScope = () => {
    if (useAccountStore.getState().unlockedAccountId !== localAccountId) {
      throw new SubscriptionAccountResolutionError(
        providerId,
        resolvedAccountId ?? "",
        "The local account changed while resolving provider credentials."
      )
    }
  }
  if (!resolvedAccountId) {
    try {
      const active = await getActiveAccount(scopedProvider)
      assertScope()
      if (!active.activeAccountId) {
        // No subscription: an Anthropic API key saved with the provider is the
        // next channel (ADR-0268 §3).
        const keyEnv =
          providerId === "anthropic"
            ? anthropicProviderKeyEnv(useSettingsStore.getState().settings)
            : null
        if (keyEnv) return keyEnv
        throw new SubscriptionAccountResolutionError(
          providerId,
          "",
          `No active ${providerId} account or API key is available. Add an account or a key in Settings.`
        )
      }
      // The cached active projection contains a bearer but no isolated config
      // directory. Resolve its account through the same host path as overrides.
      resolvedAccountId = active.activeAccountId
    } catch (err) {
      if (err instanceof SubscriptionAccountResolutionError) throw err
      throw new SubscriptionAccountResolutionError(
        providerId,
        "",
        `Could not resolve the active ${providerId} account.`,
        err
      )
    }
  }
  try {
    const entries = await transport.call<Array<{ key: string; value: string }> | null>(
      "claude_env_for_account",
      {
        provider: scopedProvider,
        localAccountId,
        accountId: resolvedAccountId,
      }
    )
    assertScope()
    if (!entries) {
      throw new SubscriptionAccountResolutionError(
        providerId,
        resolvedAccountId,
        `Provider account ${resolvedAccountId} is no longer available for ${providerId}.`
      )
    }
    return Object.fromEntries(entries.map(({ key, value }) => [key, value]))
  } catch (err) {
    if (err instanceof SubscriptionAccountResolutionError) throw err
    console.warn("resolveAccountEnv failed", err)
    throw new SubscriptionAccountResolutionError(
      providerId,
      resolvedAccountId,
      `Could not resolve provider account ${resolvedAccountId} for ${providerId}.`,
      err
    )
  }
}

function isCompanionShell(): boolean {
  const profile = detectHostProfile()
  return profile === "mobile-companion" || profile === "cloud-companion"
}

/**
 * Compatibility shim for older callers. Proxy variables are now installed by
 * the Rust host before the sidecar starts, so renderer/session data can never
 * override the process-wide fail-closed policy.
 */
export async function resolveProxyEnv(
  _sessionId: string | null | undefined
): Promise<Record<string, string>> {
  return {}
}

/**
 * The same resolution, downgraded to best effort for a turn that will be
 * dispatched to an EXTERNAL agent runtime.
 *
 * An external turn runs in an agent process that brings its own credentials.
 * Pi, Codex, Gemini CLI and friends each authenticate themselves, and the
 * subscription account is nowhere in that path. Resolving it was still fatal
 * for them, because `resolveSendOptions` runs before the send path picks a
 * lane: a browser or a companion with no active Anthropic account could not
 * send a single turn to a configured external agent, and the failure it showed
 * ("Could not resolve the active anthropic account") named a provider the turn
 * was never going to use.
 *
 * Still ATTEMPTED rather than skipped: a turn whose tool surface collapses to
 * `none` is dispatched on the built-in lane after this point (see
 * `use-agent-chat-controller`'s `manualExternal`), and skipping outright would
 * hand that fallback an empty env when a perfectly good account existed. So the
 * env is resolved when it can be, and its absence stops being a refusal.
 */
export async function resolveAccountEnvForExternalRuntime(
  providerId: string,
  accountId: string | null
): Promise<Record<string, string>> {
  try {
    return await resolveAccountEnv(providerId, accountId)
  } catch (err) {
    if (err instanceof SubscriptionAccountResolutionError) {
      console.warn(
        "resolveAccountEnv skipped for an external-runtime turn",
        providerId,
        err.message
      )
      return {}
    }
    throw err
  }
}
