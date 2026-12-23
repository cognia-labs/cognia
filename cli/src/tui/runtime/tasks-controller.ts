/**
 * `/tasks` controller — browse and control the scheduler's tasks, reusing
 * `schedulerDb` (`getAllTasks` / `getTask` / `mutateTask`) against the CLI-local
 * Dexie. List opens the generic select overlay; show renders a notice; pause /
 * resume flip the status. Triggering a run is desktop-only (the executors need
 * the Tauri runtime), so it is intentionally not exposed here.
 */
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import type { ScheduledTask } from "@cognia/plugin-contract/types/scheduler/index"

import { ensureDbOf, openStoreForSaving, truncate } from "./shared"
import type { CliLocale } from "../i18n"
import type { TuiAction } from "../state/types"

export interface TasksDeps {
  dispatch: (action: TuiAction) => void
  locale?: CliLocale
  ensureDb?: () => Promise<unknown>
  getAll?: () => Promise<ScheduledTask[]>
  get?: (id: string) => Promise<ScheduledTask | null>
  /** Writes only the status, so counters a run settled meanwhile are kept. */
  setStatus?: (id: string, status: ScheduledTask["status"]) => Promise<unknown>
}

const getter = (d: TasksDeps) => d.get ?? ((id: string) => schedulerDb.getTask(id))

function formatWhen(when: ScheduledTask["nextRunAt"]): string {
  if (!when) return "—"
  return when instanceof Date ? when.toISOString() : String(when)
}

export async function tasksList(deps: TasksDeps): Promise<void> {
  await ensureDbOf(deps)()
  const rows = await (deps.getAll ?? (() => schedulerDb.getAllTasks()))()
  if (rows.length === 0) {
    deps.dispatch({ type: "NOTICE", message: "No scheduled tasks." })
    return
  }
  deps.dispatch({
    type: "OVERLAY_OPEN",
    overlay: {
      kind: "select",
      title: "Scheduled tasks",
      items: rows.map((t) => ({ id: t.id, label: truncate(t.name, 48), hint: t.status })),
      index: 0,
      onSelectCommand: "tasks show",
    },
  })
}

export async function tasksShow(id: string, deps: TasksDeps): Promise<void> {
  const key = id.trim()
  if (!key) {
    deps.dispatch({ type: "NOTICE", message: "Usage: /tasks show <id>" })
    return
  }
  await ensureDbOf(deps)()
  const task = await getter(deps)(key)
  if (!task) {
    deps.dispatch({ type: "NOTICE", message: `Task ${key} not found.` })
    return
  }
  const lines = [
    `${task.name} — ${task.status}`,
    `  type: ${task.type}`,
    `  runs: ${task.runCount} (${task.successCount} ok, ${task.failureCount} failed)`,
    `  next: ${formatWhen(task.nextRunAt)}`,
  ]
  if (task.lastError) lines.push(`  last error: ${truncate(task.lastError, 80)}`)
  deps.dispatch({ type: "NOTICE", message: lines.join("\n") })
}

async function setStatus(
  id: string,
  status: ScheduledTask["status"],
  verb: string,
  deps: TasksDeps
): Promise<void> {
  const key = id.trim()
  if (!key) {
    deps.dispatch({ type: "NOTICE", message: `Usage: /tasks ${verb.toLowerCase()} <id>` })
    return
  }
  if (!(await openStoreForSaving(deps))) return
  const task = await getter(deps)(key)
  if (!task) {
    deps.dispatch({ type: "NOTICE", message: `Task ${key} not found.` })
    return
  }
  await (
    deps.setStatus ??
    ((taskId: string, next: ScheduledTask["status"]) =>
      schedulerDb.mutateTask(taskId, () => ({ status: next })))
  )(task.id, status)
  deps.dispatch({ type: "NOTICE", message: `${verb} task ${key}.` })
}

export function tasksPause(id: string, deps: TasksDeps): Promise<void> {
  return setStatus(id, "paused", "Paused", deps)
}

export function tasksResume(id: string, deps: TasksDeps): Promise<void> {
  return setStatus(id, "active", "Resumed", deps)
}
