"use client"

import { useCallback } from "react"

import { useCredentialSettings } from "@/hooks/ai/use-model-settings"
import { credentialState } from "@/lib/ai/routing/provider-credential"
import { useRefusedSignInStore } from "@/stores/settings/refused-sign-in-store"

/** Whether what a provider signs in with was refused, so aliases and Auto pass over it. */
export function useRefusedCredentials(): (providerId: string) => boolean {
  const settings = useCredentialSettings()
  const signIns = useRefusedSignInStore((s) => s.refused)
  return useCallback(
    (providerId) => {
      void signIns
      return credentialState(settings, providerId).refused
    },
    [settings, signIns]
  )
}
