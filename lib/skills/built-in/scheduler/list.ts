/**
 * `schedule.list`: what is on the user's schedule.
 *
 * Read-only, so `imAccess: "always"` and no confirm card. This is the tool the
 * assistant needs before it can do anything else: every other skill in the
 * family takes a task id, and there was previously no way to obtain one on
 * the desktop at all.
 */

import { z } from "zod"

import { registerBuiltInSkill } from "../registry"
import { SCHEDULE_TOOL } from "./tool-names"
import { visibleNextRunAt } from "@/lib/scheduler/sources/app-task-mapper"
import type { BuiltInSkill } from "../types"
import {
  AGENT_SCHEDULABLE_TASK_TYPES,
  assertAgentMayRead,
  captureScheduleScope,
  toAgentVisibleTask,
} from "./_core"

const schema = z.object({
  status: z
    .enum(["active", "paused", "disabled", "expired"])
    .optional()
    .describe("Only tasks in this state. Omit for every state."),
  type: z
    .enum(AGENT_SCHEDULABLE_TASK_TYPES)
    .optional()
    .describe("Only tasks of this type. Omit for every type."),
  search: z.string().optional().describe("Case-insensitive match on name and description."),
  limit: z.number().int().min(1).max(100).default(25).describe("Maximum rows to return."),
  cursor: z
    .string()
    .optional()
    .describe(
      "nextCursor of the previous page, unchanged and with the same filters. Omit for the first page. A task that runs between two pages moves to its new next run and can be listed again."
    ),
})

interface Position {
  /** Next run, `Infinity` for a task that has none. */
  at: number
  id: string
}

/** Soonest first, then the ones with no next run; the id settles a tie. */
function byNextRun(a: Position, b: Position): number {
  return a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

/**
 * Where a page ended. `asOf` is when the first one was read: a slot that passes
 * while the pages are read must not move its task to the end.
 */
function readCursor(cursor: string): { asOf: number; after: Position } {
  const [, asOf, at, id] = /^(\d+):(\d+|-):([^]+)$/.exec(cursor) ?? []
  if (!id) {
    throw new Error("Unknown cursor. Pass nextCursor as it was returned, or omit it to start over.")
  }
  return { asOf: Number(asOf), after: { at: at === "-" ? Infinity : Number(at), id } }
}

function writeCursor(asOf: number, { at, id }: Position): string {
  return `${asOf}:${at === Infinity ? "-" : at}:${id}`
}

const skill: BuiltInSkill<typeof schema> = {
  id: "schedule.list",
  family: "schedule",
  label: { en: "List scheduled tasks", "zh-CN": "列出定时任务" },
  description: {
    en: "List the user's scheduled tasks with their trigger, next run and recent outcome. Use this to find a task id before inspecting, amending, pausing or running one. A result with nextCursor has more rows: pass it as cursor to read on.",
    "zh-CN":
      "列出用户的定时任务，含触发方式、下次运行时间与最近结果。在查看、修改、暂停或立即运行某个任务之前，先用它拿到任务 id。结果带有 nextCursor 时还有更多任务：把它作为 cursor 传入即可继续读取。",
  },
  platforms: "any",
  mutation: "read",
  imAccess: "always",
  mcpToolName: SCHEDULE_TOOL.list,
  inputSchema: schema,
  execute: async (args, ctx) => {
    const scope = captureScheduleScope(ctx)
    await assertAgentMayRead()
    const { asOf, after } = args.cursor
      ? readCursor(args.cursor)
      : { asOf: Date.now(), after: undefined }
    const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
    scope.assertActive()
    const matched = await schedulerDb.pinned().getFilteredTasks({
      ...(args.status && { statuses: [args.status] }),
      ...(args.type && { types: [args.type] }),
      search: args.search?.trim(),
    })
    scope.assertActive()
    // The next run a person sees is worked out per task, so no index has this
    // order: every match is read, and a page is cut from it.
    const rest = matched
      .map((task) => ({ task, id: task.id, at: visibleNextRunAt(task, asOf) ?? Infinity }))
      .filter((row) => !after || byNextRun(row, after) > 0)
      .sort(byNextRun)
    const page = rest.slice(0, args.limit)
    return {
      total: matched.length,
      returned: page.length,
      ...(rest.length > page.length && { nextCursor: writeCursor(asOf, page[page.length - 1]) }),
      tasks: page.map((row) => toAgentVisibleTask(row.task)),
    }
  },
}

registerBuiltInSkill(skill)
