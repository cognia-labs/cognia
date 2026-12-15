"use client"

import { useCallback } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import type { ChoiceSync } from "@/lib/agent/session-runtime-choice"

import type { HostStateIntentSettlement } from "@/lib/db/mobile-outbound-queue"

// A queued choice outlives the menu that issued it. All entry points share
// the latest job so a late reply cannot replace a newer confirmation.
const pendingChoices = new Map<string, { jobId: string; stop?: () => void }>()

/** The composer, session sheet and @preset share the same local/Host status. */
export function useModeFeedback() {
  const t = useTranslations("agentComposition")
  const reportSync = useCallback(
    async (sync: ChoiceSync | void) => {
      if (!sync || sync === "local") return
      if (typeof sync === "string") {
        toast.warning(t("syncLocalOnly"))
        return
      }
      const { sessionId, jobId } = sync
      pendingChoices.get(sessionId)?.stop?.()
      const current: { jobId: string; stop?: () => void } = { jobId }
      pendingChoices.set(sessionId, current)
      const id = toast.info(t("syncQueued"))
      const finish = (result: HostStateIntentSettlement) => {
        if (pendingChoices.get(sessionId) !== current) return
        pendingChoices.delete(sessionId)
        if (result.outcome === "applied") toast.success(t("syncApplied"), { id })
        else if (result.outcome === "rejected") toast.warning(t("syncLocalOnly"), { id })
        else toast.info(t("syncUnconfirmed"), { id })
      }
      try {
        const { awaitHostStateIntentSettlement, watchHostStateIntentSettlement } =
          await import("@/lib/db/mobile-outbound-queue")
        const result = await awaitHostStateIntentSettlement(jobId, {
          timeoutMs: 4000,
          pollMs: 250,
        })
        if (pendingChoices.get(sessionId) !== current) return
        if (result.outcome === "pending")
          current.stop = watchHostStateIntentSettlement(jobId, finish)
        else finish(result)
      } catch {
        finish({ outcome: "pending" })
      }
    },
    [t]
  )
  const saveFailed = useCallback(() => {
    toast.error(t("saveFailed"))
  }, [t])
  return { reportSync, saveFailed }
}
