"use client"

/**
 * Which Workspace this schedule belongs to, and the way to change it.
 *
 * `ScheduledTask.projectId` was resolved once at creation and was not writable
 * through any update path, so a schedule attributed to the wrong workspace was
 * invisible from every other one and uncorrectable from the one that owned it.
 * The refusals come from `planTaskMove`. This owns the write.
 *
 * The binding is rendered even where it cannot be changed. A control that
 * disappears on a paired host would leave the user unable to see the value at
 * all, which is the worse half of the original problem.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { planTaskMove, workspaceMoveHint } from "@/lib/scheduler/move-task-workspace"
import { acceptsWorkspaceMove } from "@/lib/workspace/workspace-removal"
import { useSchedulerHostTarget } from "@/hooks/scheduler/use-scheduler-host-target"
import { useSchedulerStore } from "@/stores/scheduler/scheduler-store"
import { useProjectStore } from "@/stores/project/project-store"
import type { ScheduledTask } from "@/types/scheduler"
import { TaskWorkspaceSelect } from "./task-workspace-select"

export interface TaskWorkspaceMoveProps {
  task: ScheduledTask
}

export function TaskWorkspaceMove({ task }: TaskWorkspaceMoveProps) {
  const t = useTranslations("scheduler.workspaceMove")
  const projects = useProjectStore((s) => s.projects)
  const updateTask = useSchedulerStore((s) => s.updateTask)
  // Scoped to the selected task's loaded executions, which is exactly what the
  // detail view this control lives in has already fetched.
  const running = useSchedulerStore((s) =>
    s.executions.some((run) => run.taskId === task.id && run.status === "running")
  )
  const [busy, setBusy] = useState(false)

  // Reactive, not a render-time read of the data source. The user can flip the
  // scheduler between this device and a paired host from the host bar, and a
  // module-variable read would leave this control describing the previous one.
  const { target: hostTarget } = useSchedulerHostTarget()
  const remoteHost = hostTarget !== "local"

  async function move(targetId: string | null) {
    const target = targetId ? projects.find((p) => p.id === targetId) : null
    if (targetId && !acceptsWorkspaceMove(target)) {
      toast.error(t("notSaved"))
      return
    }
    const plan = planTaskMove({
      task,
      target: target ?? null,
      remoteHost,
      running,
    })
    if (!plan.ok) {
      toast.error(t(`refused.${plan.reason}`))
      return
    }
    setBusy(true)
    try {
      const updated = await updateTask(task.id, { projectId: plan.projectId }, { source: "user" })
      if (updated) toast.success(plan.projectId ? t("moved") : t("cleared"))
      else toast.error(t("notSaved"))
    } catch (error) {
      toast.error(t("failed", { error: error instanceof Error ? error.message : String(error) }))
    } finally {
      setBusy(false)
    }
  }

  const disabledReason = remoteHost
    ? t("refused.remote-host")
    : running
      ? t("refused.task-running")
      : undefined

  return (
    <div className="flex flex-col gap-1" data-testid="task-workspace-move">
      <TaskWorkspaceSelect
        value={task.projectId ?? null}
        disabled={busy || Boolean(disabledReason)}
        title={disabledReason}
        onChange={(next) => void move(next)}
      />
      <p className="text-xs text-muted-foreground">
        {disabledReason ?? t(workspaceMoveHint(task))}
      </p>
    </div>
  )
}
