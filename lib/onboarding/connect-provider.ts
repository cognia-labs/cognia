import { describeConnectedAccount, type ConnectedAccountSummary } from "./connected-account"
import { getBuiltInProviderReadiness } from "@/components/settings/provider/provider-readiness"
import { isVendorEndpoint, rowAtAddress } from "@cognia/provider-core/providers/endpoint-origin"
import type { UserProviderSettings } from "@cognia/provider-types/provider"
import { setActiveAccount } from "@/lib/subscription/core/transport"
import { setProviderDefaultAccount } from "@/lib/subscription/core/account-lifecycle"
import type { Account } from "@cognia/plugin-contract/types/subscription/index"

/**
 * The two ways first-run hands Cognia a credential, in one place.
 *
 * Both paths now have two callers — the step-by-step sign-in step and the
 * recommended screen's inline block — and a credential write that drifts
 * between them is close to undebuggable: the symptom is a first task
 * dispatched to the wrong provider several screens later, with nothing in
 * between to suggest why. Extracting them means "what connecting writes" has
 * exactly one answer, which is the property ADR-0122 was arguing for when it
 * enumerated the three pointers to begin with.
 */

/**
 * The three writes a subscription connection makes, and why each is needed.
 *
 *  1. `setActiveAccount` — the vault's active pointer. On its own it is the
 *     lowest-priority link in the ADR-0028 resolution chain.
 *  2. `setProviderDefaultAccount` — the scoped default that chain actually
 *     falls back to, so a later session or character override has something
 *     to resolve against.
 *  3. `setDefaultProvider` — which dispatcher the turn uses at all. Without
 *     it `build-options` falls through to its literal `"anthropic"`, and a
 *     user who connected ChatGPT had their first run sent to Anthropic.
 *     It also re-syncs `defaultModel`, keeping the pair coherent.
 *
 * Throws on failure rather than swallowing: a half-connected account is worse
 * than an unconnected one, and the caller is the surface that can say so.
 */
export async function connectSubscriptionAccount(input: {
  account: Account
  setDefaultProvider: (providerId: string) => Promise<void>
}): Promise<ConnectedAccountSummary> {
  const summary = describeConnectedAccount(input.account)
  await setActiveAccount(summary.provider, input.account.id)
  await setProviderDefaultAccount(summary.provider, input.account.id)
  await input.setDefaultProvider(summary.provider)
  return summary
}

/** What a BYOK draft needs before it counts as configured. */
export interface BuiltInProviderDraft {
  providerId: string
  /** Empty when the provider needs no credential (a local server). */
  apiKey: string
  /** The address the form shows, or empty for the provider's own. */
  baseURL: string
  requiresCredential: boolean
  /** The form shows an address. Without one the key is for the provider's own. */
  requiresBaseUrl: boolean
}

export type SaveKeyResult =
  | { ok: true }
  /** Rejected by the same rules Settings validates against. */
  | { ok: false; reason: "incomplete" }

/**
 * The stored address a key form has to show, because a key typed there would
 * otherwise go to a server the person cannot see. None when the row is served
 * by the provider itself.
 */
export function storedOwnAddress(
  providerId: string,
  row: Partial<UserProviderSettings> | undefined
): string | undefined {
  return isVendorEndpoint(providerId, row?.baseURL) ? undefined : row?.baseURL?.trim()
}

/** What a draft writes over a row. */
function draftPatch(
  draft: BuiltInProviderDraft,
  row: Partial<UserProviderSettings> | undefined
): Partial<UserProviderSettings> {
  const address = draft.requiresBaseUrl
    ? draft.baseURL
    : storedOwnAddress(draft.providerId, row) && ""
  return {
    ...(address === undefined ? {} : rowAtAddress(draft.providerId, row, address)),
    ...(draft.requiresCredential ? { apiKey: draft.apiKey.trim() } : {}),
  }
}

/**
 * Persist a built-in provider's credentials.
 *
 * **Order matters.** `providerSettings[id]` is what every reader of a provider
 * takes its connection from, so it is written first: `setDefaultProvider`
 * pushes the sidecar env, and doing that before the key lands pushes a null
 * and restarts twice.
 *
 * **Validated against `getBuiltInProviderReadiness`** — the same rules the
 * Settings page validates against, so a draft first-run accepts is one that
 * page would call configured. A second opinion about what "enough" means per
 * provider is how the two surfaces end up disagreeing.
 *
 * **A draft that is not enough yet** is written only when `keepIncomplete` asks
 * for it, without turning the provider on or making it the default.
 *
 * **Without `setDefaultProvider`** the default stays. A paired phone shares it
 * with its Host, where a key typed on the phone runs nothing.
 */
export async function saveBuiltInProviderKey(input: {
  draft: BuiltInProviderDraft
  /** The stored row: what it already holds counts too. */
  stored: Partial<UserProviderSettings> | undefined
  keepIncomplete?: boolean
  setProviderConfig: (
    providerId: string,
    patch: (row: UserProviderSettings | undefined) => Partial<UserProviderSettings>
  ) => Promise<void>
  setDefaultProvider?: (providerId: string) => Promise<void>
}): Promise<SaveKeyResult> {
  const { draft } = input
  const row = { ...input.stored, ...draftPatch(draft, input.stored), enabled: true }
  if (getBuiltInProviderReadiness(draft.providerId, row).readiness === "unconfigured") {
    if (input.keepIncomplete) {
      await input.setProviderConfig(draft.providerId, (current) => draftPatch(draft, current))
    }
    return { ok: false, reason: "incomplete" }
  }

  await input.setProviderConfig(draft.providerId, (current) => ({
    ...draftPatch(draft, current),
    enabled: true,
  }))
  await input.setDefaultProvider?.(draft.providerId)
  return { ok: true }
}
