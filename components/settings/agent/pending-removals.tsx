"use client"

/**
 * Deleted agents whose cleanup did not finish.
 *
 * Deleting removes the configuration first and then ends its process, clears
 * its secrets and deletes its private folder. A step that fails stays here,
 * across restarts, until it succeeds: otherwise a login would be left in the
 * keyring, or a process running, with nothing on screen that says so.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { RefreshCw } from "lucide-react"

import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { toast } from "@/components/ui/sonner"
import { lifecycleErrorMessage } from "@/lib/ai/agent/external/lifecycle/error-messages"
import { getExternalAgentLifecycleService } from "@/lib/ai/agent/external/lifecycle/service"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import type { ExternalAgentCleanupStage } from "@cognia/plugin-contract/types/agent/external-agent-lifecycle"

const STAGE_KEY = {
  runtime: "runtime",
  credentials: "credentials",
  "state-root": "stateRoot",
  selections: "selections",
} as const satisfies Record<ExternalAgentCleanupStage, string>

export function PendingRemovals() {
  const t = useTranslations("externalAgent.pendingRemovals")
  const tErrors = useTranslations("externalAgent.lifecycleErrors")
  const pending = useExternalAgentStore((state) => state.pendingRemovals)
  const [retrying, setRetrying] = useState<string | null>(null)

  // One without a failure is being worked on right now.
  const stuck = Object.values(pending).filter((record) => record.failures)
  if (stuck.length === 0) return null

  const retry = async (configId: string, name: string) => {
    setRetrying(configId)
    try {
      const left = await (await getExternalAgentLifecycleService()).retryRemoval(configId)
      if (left) toast.warning(t("stillPending", { name }))
      else toast.success(t("finished", { name }))
    } catch (error) {
      toast.error(lifecycleErrorMessage(error, tErrors))
    } finally {
      setRetrying(null)
    }
  }

  return (
    <Surface
      className="mb-4 space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3"
      data-testid="pending-removals"
    >
      <p className="text-xs font-medium text-amber-900 dark:text-amber-200">{t("title")}</p>
      <ul className="space-y-2">
        {stuck.map((record) => (
          <li
            key={record.configId}
            className="flex flex-wrap items-center justify-between gap-2 text-xs"
            data-testid={`pending-removal-${record.configId}`}
          >
            <div className="min-w-0 space-y-0.5">
              <p className="font-medium">{record.name}</p>
              {record.remaining.map((stage) => {
                const detail = record.failures?.[stage]
                return detail ? (
                  <p key={stage} className="break-words text-muted-foreground">
                    {t(`stage.${STAGE_KEY[stage]}`, { detail })}
                  </p>
                ) : null
              })}
            </div>
            <Button
              size="sm"
              variant="outline"
              className="touch-target"
              disabled={retrying !== null}
              onClick={() => void retry(record.configId, record.name)}
            >
              <RefreshCw
                aria-hidden
                className={retrying === record.configId ? "size-3.5 animate-spin" : "size-3.5"}
              />
              {t("retry")}
            </Button>
          </li>
        ))}
      </ul>
    </Surface>
  )
}
