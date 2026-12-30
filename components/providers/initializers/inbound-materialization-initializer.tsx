"use client"

import { useEffect } from "react"

import { runMaterializationPass } from "@/lib/inbound/materializer"
import { useAccountStore } from "@/stores/account/account-store"

const PASS_INTERVAL_MS = 5 * 60_000

/**
 * Finishes accepted inbound drafts the review panel did not: the app closed
 * between the accept and the write, or the pass itself was cut short.
 */
export function InboundMaterializationInitializer() {
  const unlockedAccountId = useAccountStore((state) => state.unlockedAccountId)

  useEffect(() => {
    if (!unlockedAccountId) return
    const pass = () => void runMaterializationPass().catch(() => undefined)
    pass()
    const timer = setInterval(pass, PASS_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [unlockedAccountId])

  return null
}

export default InboundMaterializationInitializer
