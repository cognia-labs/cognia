"use client"

/**
 * One person's gesture on a board task, with the answer said out loud: refused
 * with the reason, or done on another computer, whose rows have yet to arrive.
 */

import { useCallback } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { usePairedHostName } from "@/hooks/companion/use-paired-host-name"
import { useHostProfile, useRemoteHostActive } from "@/hooks/use-host-profile"
import {
  dispatchAgentTaskGesture,
  type AgentTaskGesture,
  type AgentTaskGestureOutcome,
} from "@/lib/agent-tasks/dispatch"
import { askForTaskWindow } from "@/lib/agent-tasks/task-window"
import type { AgentTask } from "@/types/agent/agent-task"

export interface AgentTaskGestureControls {
  send: (
    task: Pick<AgentTask, "id" | "agentId">,
    gesture: AgentTaskGesture
  ) => Promise<AgentTaskGestureOutcome>
  /** This device holds a copy: the tasks live and run on another computer. */
  remote: boolean
  /** That computer, by the name the person knows, for use inside a sentence. */
  hostName: string
  /** The same, where it stands by itself. */
  hostLabel: string
}

/** What a gesture became, for the sentence that says another computer did it. */
function sentAs(gesture: AgentTaskGesture) {
  if (gesture.kind !== "comment" || !gesture.sendTo) return gesture.kind
  return gesture.sendTo === "agent" ? "message" : "next"
}

export function useAgentTaskGesture(): AgentTaskGestureControls {
  const t = useTranslations("agentTaskBoard")
  const hostProfile = useHostProfile()
  const drivesHost = useRemoteHostActive()
  const pairedName = usePairedHostName()
  const hostName = pairedName ?? t("placement.otherComputer")
  const hostLabel = pairedName ?? t("placement.anotherComputer")
  const remote =
    drivesHost || hostProfile === "mobile-companion" || hostProfile === "cloud-companion"

  const send = useCallback<AgentTaskGestureControls["send"]>(
    async (task, gesture) => {
      let outcome = await dispatchAgentTaskGesture({ task, gesture, hostProfile })
      // The person can put this right here and now. A window of another computer is chosen there.
      while (!outcome.ok && outcome.reason === "window-gone" && !remote) {
        if (!(await askForTaskWindow(task.id))) return outcome
        outcome = await dispatchAgentTaskGesture({ task, gesture, hostProfile })
      }
      if (outcome.ok) {
        const queued = outcome.start === "queued"
        if (outcome.remote) {
          toast.success(t(`sent.${queued ? "startQueued" : sentAs(gesture)}`, { host: hostName }))
        } else if (queued) toast.success(t("startQueued"))
        return outcome
      }
      switch (outcome.reason) {
        case "dependency-owned":
        case "illegal-transition":
        case "runtime-owned":
        case "verdict-required":
          toast.error(t(`denied.${outcome.reason}`))
          break
        case "not-startable":
          toast.error(
            outcome.status
              ? t("refused.not-startable", { status: t(`status.${outcome.status}`) })
              : t("refused.start-refused")
          )
          break
        case "consent":
          toast.error(
            outcome.consentCode
              ? t("refused.consentCode", { host: hostName, code: outcome.consentCode })
              : t("refused.consent", { host: hostName })
          )
          break
        case "failed":
          toast.error(
            outcome.message ? t("error", { message: outcome.message }) : t("refused.failed")
          )
          break
        // Not refused: the stop is on its way, and the task follows it.
        case "still-running":
          toast.info(t("refused.still-running"))
          break
        default:
          toast.error(t(`refused.${outcome.reason}`, { host: hostName }))
      }
      return outcome
    },
    [hostName, hostProfile, remote, t]
  )

  return { send, remote, hostName, hostLabel }
}
