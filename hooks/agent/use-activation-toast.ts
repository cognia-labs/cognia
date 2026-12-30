"use client"

import { useCallback } from "react"
import { useTranslations } from "next-intl"

import { toast } from "@/components/ui/sonner"
import { lifecycleErrorKey } from "@/lib/ai/agent/external/lifecycle/error-messages"
import type { ConfigActivation } from "@/lib/ai/agent/external/lifecycle/service"

/**
 * Say what became of an agent after its configuration was saved.
 *
 * A save can succeed while the agent behind it does not come up, and "saved"
 * alone would hide that. `saved` is what to say when all went well; without it
 * only a problem is announced.
 */
export function useActivationToast(): (activation: ConfigActivation, saved?: string) => void {
  const t = useTranslations("externalAgent.activation")
  const tErrors = useTranslations("externalAgent.lifecycleErrors")
  return useCallback(
    (activation, saved) => {
      if (activation.state === "blocked") {
        toast.warning(t("switchedOff"), {
          description: tErrors(lifecycleErrorKey(activation.code)),
        })
      } else if (activation.state === "connect-failed") {
        toast.warning(t("notConnected"), { description: activation.reason })
      } else if (saved) {
        toast.success(saved)
      }
    },
    [t, tErrors]
  )
}
