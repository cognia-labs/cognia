/**
 * `schedule.run_now`: run a scheduled task immediately.
 *
 * Running a task can send a message or start a command, so it is classified as a write.
 */

import { z } from "zod"

import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"
import { requestRunReceipt } from "@/lib/scheduler/run-snapshot"
import { manualRunConfirmation } from "@/lib/scheduler/sources/app-task-mapper"
import { registerBuiltInSkill } from "../registry"
import { SCHEDULE_TOOL } from "./tool-names"
import type { TaskExecution } from "@/types/scheduler"
import type { BuiltInSkill } from "../types"
import { scheduleConfirmation, withExistingTaskWrite } from "./_core"

const schema = z.object({
  taskId: z.string().min(1).describe("Task id from scheduler_list_tasks."),
})

const manualRunEffect =
  "This manual run counts toward the total, even if it fails. If it uses the last allowed run, the active task expires. Running an expired task or one at its limit does not restart automatic scheduling or set a new run time."

const skill: BuiltInSkill<typeof schema> = {
  id: "schedule.run_now",
  family: "schedule",
  label: { en: "Run a scheduled task now", "zh-CN": "立即运行定时任务" },
  description: {
    en: `Run a scheduled task once now. ${manualRunEffect}`,
    "zh-CN":
      "立即手动运行指定任务一次。本次执行计入累计次数，失败也计入。用完最后一次执行机会后，启用中的任务将过期。对已过期或次数已耗尽的任务，手动运行不会恢复自动调度，也不会设置新的执行时间。",
  },
  platforms: "any",
  mutation: "write",
  imAccess: "always",
  mcpToolName: SCHEDULE_TOOL.runNow,
  inputSchema: schema,
  preflight: (args, ctx) =>
    withExistingTaskWrite(
      { ...args, manualRun: true },
      ctx,
      async ({ confirmation, exception }) => {
        if (!ctx.imBinding || ctx.hitlBypass) return confirmation
        const t = await getRuntimeTranslator()
        const target = { id: args.taskId }
        const { title, text } = exception
          ? manualRunConfirmation(exception, { ...target, name: args.taskId }, (key, values) =>
              t(`scheduler.${key}`, values)
            )
          : {
              title: t("scheduler.runNow"),
              text: [
                t("scheduler.manualException.target", target),
                t("chat.scheduleTools.consequences.runNow"),
              ].join(" "),
            }
        return {
          ...confirmation,
          hitlSurface: () =>
            scheduleConfirmation("run", {
              title,
              summary: text,
              confirmLabel: t("scheduler.manualException.confirm"),
              cancelLabel: t("scheduler.cancel"),
            }),
        }
      }
    ),
  execute: (args, ctx) =>
    withExistingTaskWrite(
      { ...args, manualRun: true },
      ctx,
      async ({ scheduler, task, expected, exception }) => {
        const start = (onAccepted?: (run: TaskExecution) => void) =>
          scheduler.runTaskNow(args.taskId, {
            ...expected,
            expectedManualException: exception ?? null,
            triggerSource: "run-now",
            ...(onAccepted ? { onAccepted } : {}),
          })
        // A run in this conversation waits for the turn that is asking for it.
        const inThisConversation =
          !!ctx.sessionId &&
          (task.payload as { sessionId?: unknown } | undefined)?.sessionId === ctx.sessionId
        const run = await (inThisConversation ? requestRunReceipt(start) : start())
        if (!run) throw new Error(`The scheduler did not start ${args.taskId}.`)
        return {
          status: run.status,
          runId: run.id,
          startedAt: run.startedAt.toISOString(),
          ...(inThisConversation && run.status === "running"
            ? { note: "It runs in this conversation once this turn has ended." }
            : {}),
          ...(run.terminalReason ? { terminalReason: run.terminalReason } : {}),
          ...(run.error ? { error: run.error } : {}),
          ...(run.output !== undefined ? { output: run.output } : {}),
        }
      }
    ),
  hitlSurface: (args) =>
    scheduleConfirmation("run", {
      title: "Run a scheduled task now",
      summary: `Run task “${args.taskId}” once now? ${manualRunEffect}`,
      confirmLabel: "Run once",
    }),
}

registerBuiltInSkill(skill)
