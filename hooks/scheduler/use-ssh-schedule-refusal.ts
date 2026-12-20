"use client"

/**
 * Which scheduler sheet the task scheduler last refused for targeting a
 * conversation in a lightweight SSH workspace, and that workspace's binding,
 * so the sheet can draw the Host install guidance for it while it stays open
 * (ADR-0082 D1.2; the refusal is `lib/scheduler/ssh-workspace-schedule.ts`).
 *
 * The page's store reports a refused write as text only, so a refusal is
 * recognised by that text and its binding read back from the payload the
 * person submitted, as the scheduler read it. A refusal whose binding cannot
 * be read here (a paired client without the conversation) keeps the toast and
 * draws nothing.
 */

import { useCallback, useRef, useState } from "react"

import {
  SSH_WORKSPACE_SCHEDULE_REFUSAL,
  sshWorkspaceScheduleTarget,
} from "@/lib/scheduler/ssh-workspace-schedule"
import type { SessionSshWorkspaceBinding } from "@cognia/plugin-contract/types/execution-context"

export type SchedulerTaskSheet = "create" | "edit"

export interface SshScheduleRefusal {
  sheet: SchedulerTaskSheet
  binding: SessionSshWorkspaceBinding
}

export interface SshScheduleRefusalDeps {
  target?: typeof sshWorkspaceScheduleTarget
}

export function useSshScheduleRefusal(deps: SshScheduleRefusalDeps = {}) {
  const target = deps.target ?? sshWorkspaceScheduleTarget
  const [refusal, setRefusal] = useState<SshScheduleRefusal | null>(null)
  // A later submit, or a clear, outranks an earlier lookup still in flight.
  const attempt = useRef(0)

  /** Record a refused write of `sheet`: `error` is the text the store kept. */
  const note = useCallback(
    async (
      sheet: SchedulerTaskSheet,
      payload: Readonly<Record<string, unknown>> | null | undefined,
      error: string | null | undefined
    ): Promise<void> => {
      const id = ++attempt.current
      if (!error?.includes(SSH_WORKSPACE_SCHEDULE_REFUSAL)) {
        setRefusal(null)
        return
      }
      const found = await target(payload)
      if (id !== attempt.current) return
      setRefusal(found ? { sheet, binding: found.binding } : null)
    },
    [target]
  )

  /** Forget it: the write went through, or the sheet closed. */
  const clear = useCallback(() => {
    attempt.current += 1
    setRefusal(null)
  }, [])

  return { refusal, note, clear }
}
