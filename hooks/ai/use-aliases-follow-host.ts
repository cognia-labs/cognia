"use client"

import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { aliasesFollowHost } from "@/lib/ai/routing/alias-authority"
import { useMobileRuntimeMode } from "@/lib/runtime/standalone-mode"

/** Whether the aliases on this device are a paired Host's, to use and not to edit. */
export function useAliasesFollowHost(): boolean {
  // Pairing and leaving a Host are announced there.
  useRuntimeSnapshot()
  return aliasesFollowHost({ mobileRuntimeMode: useMobileRuntimeMode() })
}
