"use client"

/** Going on at the computer with what this device shows in Source Control. */

import { useCallback, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import type { SourceControlTool } from "@/lib/git/capabilities"
import { isRemoteGitTarget } from "@/lib/git/target"
import { gitErrorDetail } from "@/lib/git/load"
import { resolveUserActionAvailability } from "@/lib/runtime/operation-availability"
import { HANDOFF_COMMAND, offerHandoff } from "@/lib/scm/handoff"
import { useGitStore } from "@/stores/git/git-store"

export interface Handoff {
  /** The connected Host has a window to go on in, and a repository is open. */
  available: boolean
  sending: boolean
  offer: (tool?: SourceControlTool) => Promise<void>
}

export function useHandoff(): Handoff {
  const t = useTranslations("sourceControl.handoff")
  const snapshot = useRuntimeSnapshot()
  const rootDir = useGitStore((s) => s.rootDir)
  const [sending, setSending] = useState(false)
  const available =
    rootDir !== null &&
    isRemoteGitTarget(rootDir) &&
    resolveUserActionAvailability(snapshot, HANDOFF_COMMAND).state === "available"

  const offer = useCallback(
    async (tool?: SourceControlTool) => {
      const { rootDir: root, status, selectedPath, selectedStaged } = useGitStore.getState()
      if (!root) return
      setSending(true)
      try {
        await offerHandoff(root, {
          branch: status?.branch,
          file: selectedPath ? { path: selectedPath, staged: selectedStaged } : null,
          tool,
        })
        toast.success(t("sent"), { description: t("sentDetail") })
      } catch (error) {
        toast.error(t("failed"), { description: gitErrorDetail(error) })
      } finally {
        setSending(false)
      }
    },
    [t]
  )
  return { available, sending, offer }
}
