"use client"

/**
 * Sign the profile out of its cloud account and tell the person what happened,
 * step by step. The one implementation behind every "Sign out" of the cloud
 * account: the identity tab, the deployment card and the sign-in gate.
 *
 * `signOutOfCloud` reports each step (`lib/identity/cloud-sign-out.ts`). This
 * hook opens the issuer's logout page when there is one (only a screen can),
 * folds whether it opened into the outcome, and announces the result:
 * complete, partial with the unfinished steps named, or failed with nothing
 * changed. A superseded sign-out (a newer sign-in or a profile switch got
 * there first) is announced as nothing: its result belongs to a scope that is
 * gone. Callers re-read their state on every branch.
 */

import { useCallback, useEffect, useRef } from "react"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"

import { unfinishedSteps } from "@/lib/identity/auth-operation"
import {
  signOutOfCloud,
  withBrowserSessionResult,
  type CloudSignOutOutcome,
} from "@/lib/identity/cloud-sign-out"
import { tryOpenUrl } from "@/lib/native/opener"

export interface UseCloudSignOutOptions {
  signOut?: (localAccountId: string) => Promise<CloudSignOutOutcome>
  openUrl?: (url: string) => Promise<boolean>
}

/** Resolves the final outcome, or `null` when the sign-out failed and nothing changed. */
export function useCloudSignOut(
  options: UseCloudSignOutOptions = {}
): (localAccountId: string) => Promise<CloudSignOutOutcome | null> {
  const t = useTranslations("account.cloud.signOutOutcome")
  const locale = useLocale()
  const optionsRef = useRef(options)
  useEffect(() => {
    optionsRef.current = options
  })

  return useCallback(
    async (localAccountId: string) => {
      let outcome: CloudSignOutOutcome
      try {
        outcome = await (optionsRef.current.signOut ?? signOutOfCloud)(localAccountId)
      } catch (cause) {
        toast.error(
          t("failed", { message: cause instanceof Error ? cause.message : String(cause) })
        )
        return null
      }
      if (outcome.result === "superseded") return outcome
      if (outcome.endSessionUrl) {
        const opened = await (optionsRef.current.openUrl ?? tryOpenUrl)(outcome.endSessionUrl)
        outcome = withBrowserSessionResult(outcome, opened)
      }

      const unfinished = unfinishedSteps(outcome.steps)
      if (unfinished.length === 0) {
        toast.success(t("completed"))
      } else {
        const steps = new Intl.ListFormat(locale, { type: "conjunction" }).format(
          unfinished.map((step) => t(`step.${step}`))
        )
        const localPending = unfinished.some(
          (step) => step === "binding" || step === "hostLink" || step === "botLinks"
        )
        toast.warning(t("partial", { steps }), {
          ...(localPending ? { description: t("retriedLater") } : {}),
        })
      }
      if (outcome.steps.remoteRevocation === "unsupported") toast.info(t("revocationUnsupported"))
      return outcome
    },
    [locale, t]
  )
}
