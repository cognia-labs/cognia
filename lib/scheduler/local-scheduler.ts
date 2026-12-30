import { schedulerDb } from "./scheduler-db"

export type LocalScheduler = ReturnType<typeof import("./task-scheduler").getTaskScheduler>

export async function withLocalScheduler<T>(
  invoke: (scheduler: LocalScheduler) => Promise<T>,
  home: Pick<typeof schedulerDb, "isActive"> = schedulerDb.pinned(),
  beforeDispatch?: () => void
): Promise<T> {
  const { getTaskScheduler } = await import("./task-scheduler")
  beforeDispatch?.()
  if (!home.isActive()) throw new Error("The scheduler account changed")
  return invoke(getTaskScheduler())
}
