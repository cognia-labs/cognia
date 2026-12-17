"use client"

/**
 * Composite "Sign Out" hook for the mobile profile screen. One press:
 *   • settles WHICH pairing is being signed out (account + Host, and the Host
 *     that takes over when others are saved) before anything is asked;
 *   • gates on `verify()` from `lib/capacitor/biometric.ts` when
 *     `AppSettings.biometricRequiredFor.signOut` is true (default);
 *   • refuses to continue when the account or Host changed while the prompt
 *     was open — the person confirmed signing out of the pairing they were
 *     looking at, never the one that happens to be active afterwards;
 *   • clears the Anthropic subscription credential (no-op outside Tauri);
 *   • removes exactly that pairing through `removeCompanionHost`, the same
 *     remote-first path the pair screen uses: the Host revokes the device
 *     first (which also retires its push registration), and only then are the
 *     local record, credential and target databases erased.
 *
 * After a successful removal of the only Host we navigate to `/pair` so the
 * user is funnelled straight into the re-pair flow; when another Host takes
 * over we return home on it.
 */

import { useCallback, useRef, useState } from "react"
import { useRouter } from "next/navigation"

import { verify, type VerifyOutcome } from "@/lib/capacitor/biometric"
import { DEFAULT_LOCAL_ACCOUNT_ID } from "@/lib/accounts/active-account-id"
import { companionCredentialBook, type CompanionHostRecord } from "@/lib/companion/credential-book"
import { removeCompanionHost } from "@/lib/companion/host-removal"
import {
  getActiveRuntimeTargetContext,
  getRuntimeTargetScopeKey,
} from "@/lib/runtime/runtime-target-context"
import { useActiveAnthropicCredential } from "@/lib/subscription/anthropic/hooks"
import { usePlatform } from "@/hooks/use-platform"
import { useSettingsStore } from "@/stores/settings"
import { DEFAULT_BIOMETRIC_GUARD } from "@cognia/agent-config-types"

export type SignOutOutcome =
  | { kind: "ok" }
  | {
      kind: "blocked"
      /**
       * `scope_changed`: the active account or Host changed while the biometric
       * prompt was open, so nothing was signed out. `account_missing`: no
       * active account to sign out of. `fallback_invalid`: other Hosts are
       * saved and no valid successor was chosen.
       */
      reason:
        "cancelled" | "lockout" | "error" | "scope_changed" | "account_missing" | "fallback_invalid"
      message?: string
    }

export interface UseCompanionSignOutOptions {
  /** Localised biometric prompt copy. */
  prompt: { reason: string; title?: string; description?: string }
  /** Where to send the user once the only pairing is removed. */
  redirectTo?: string
  /**
   * Pick the saved Host that takes over when the active one is removed and
   * others remain. Resolve `null` to cancel. Without it, signing out while
   * other Hosts are saved is refused rather than guessing a successor.
   */
  chooseFallback?: (alternatives: CompanionHostRecord[]) => Promise<string | null>
}

export interface UseCompanionSignOutResult {
  signOut: () => Promise<SignOutOutcome>
  pending: boolean
}

interface SignOutPlan {
  accountId: string
  hostId: string
  fallbackHostId?: string
}

export function useCompanionSignOut(opts: UseCompanionSignOutOptions): UseCompanionSignOutResult {
  const { prompt, redirectTo = "/pair", chooseFallback } = opts
  const router = useRouter()
  const platform = usePlatform()
  const policy = useSettingsStore(
    (s) => s.settings?.biometricRequiredFor ?? DEFAULT_BIOMETRIC_GUARD
  )
  const { signOut: anthropicSignOut } = useActiveAnthropicCredential()
  const [pending, setPending] = useState(false)
  const pendingRef = useRef(false)

  const signOut = useCallback(async (): Promise<SignOutOutcome> => {
    if (pendingRef.current) return { kind: "blocked", reason: "error", message: "in-flight" }
    pendingRef.current = true
    setPending(true)
    try {
      // 1. Settle the pairing before the prompt, so the person authenticates a
      //    decision already made, and capture the route it was made in.
      const scopeKey = getRuntimeTargetScopeKey()
      const accountId =
        getActiveRuntimeTargetContext()?.accountId ??
        (platform === "mobile" ? DEFAULT_LOCAL_ACCOUNT_ID : null)
      if (!accountId) return { kind: "blocked", reason: "account_missing" }
      let plan: SignOutPlan | null
      try {
        const book = companionCredentialBook()
        const [active, hosts] = await Promise.all([book.getActive(accountId), book.list(accountId)])
        plan = active ? { accountId, hostId: active.hostId } : null
        const alternatives = active ? hosts.filter((host) => host.hostId !== active.hostId) : []
        if (plan && alternatives.length > 0) {
          const selected = chooseFallback ? await chooseFallback(alternatives) : undefined
          if (selected === null) return { kind: "blocked", reason: "cancelled" }
          if (!selected || !alternatives.some((host) => host.hostId === selected)) {
            return { kind: "blocked", reason: "fallback_invalid" }
          }
          plan = { ...plan, fallbackHostId: selected }
        }
      } catch (cause) {
        return { kind: "blocked", reason: "error", message: messageOf(cause) }
      }
      if (getRuntimeTargetScopeKey() !== scopeKey) {
        return { kind: "blocked", reason: "scope_changed" }
      }

      // 2. Biometric gate — skipped when the policy is off OR when the
      //    platform doesn't support biometric (verify() returns
      //    `unavailable`, which we treat as a pass-through).
      if (policy.signOut) {
        const outcome: VerifyOutcome = await verify({
          reason: prompt.reason,
          title: prompt.title,
          description: prompt.description,
        })
        if (outcome.kind === "cancelled") {
          return { kind: "blocked", reason: "cancelled" }
        }
        if (outcome.kind === "lockout") {
          return { kind: "blocked", reason: "lockout" }
        }
        if (outcome.kind === "error") {
          return { kind: "blocked", reason: "error", message: outcome.message }
        }
        if (
          outcome.kind === "unavailable" &&
          outcome.reason !== "unsupported" &&
          outcome.reason !== "not_enrolled"
        ) {
          return { kind: "blocked", reason: "error" }
        }
        // Only explicitly unsupported platforms or absent enrollment may skip.
      }

      // 3. The prompt can stay open across an account or Host switch. A late
      //    confirmation belongs to the pairing it was asked for; with that
      //    pairing no longer on screen, signing anything out would act on a
      //    scope the person is not looking at.
      if (getRuntimeTargetScopeKey() !== scopeKey) {
        return { kind: "blocked", reason: "scope_changed" }
      }

      // Order matters: clear the subscription first (the Tauri vault path
      // is the one most likely to fail noisily — leaving the pairing intact
      // would let the user retry). On Capacitor anthropicSignOut is a no-op
      // so this is just the pairing removal.
      try {
        await anthropicSignOut()
      } catch {
        // Swallow — `setActiveAccount(null)` failing on web is benign and
        // would otherwise block the pairing removal mobile depends on.
      }

      if (plan) {
        try {
          await removeCompanionHost({
            accountId: plan.accountId,
            hostId: plan.hostId,
            platform: platform === "web" ? "web" : "mobile",
            ...(plan.fallbackHostId ? { fallbackHostId: plan.fallbackHostId } : {}),
          })
        } catch (cause) {
          return { kind: "blocked", reason: "error", message: messageOf(cause) }
        }
      }

      router.replace(plan?.fallbackHostId ? "/" : redirectTo)
      return { kind: "ok" }
    } finally {
      pendingRef.current = false
      setPending(false)
    }
  }, [
    policy.signOut,
    prompt.description,
    prompt.reason,
    prompt.title,
    anthropicSignOut,
    chooseFallback,
    platform,
    redirectTo,
    router,
  ])

  return { signOut, pending }
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
