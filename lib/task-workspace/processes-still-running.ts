/** Matches `StillRunning::CODE` in `crates/cognia-jobs/src/persistent/removal.rs`. */
const CODE = "processes_still_running: "

export interface RunningWorkspaceProcess {
  label: string
  /** Absent when the Host no longer knows it. */
  pid?: number
}

/**
 * The processes that keep a workspace from being archived or deleted, because
 * the Host could not confirm that they ended. Null for every other failure.
 * Nothing was deleted then, and doing the same again tries to stop them again.
 */
export function processesStillRunning(message: string): RunningWorkspaceProcess[] | null {
  const start = message.indexOf(CODE)
  if (start < 0) return null
  try {
    const processes: unknown = JSON.parse(message.slice(start + CODE.length))
    if (!Array.isArray(processes)) return null
    return processes.filter(
      (process): process is RunningWorkspaceProcess => typeof process?.label === "string"
    )
  } catch {
    return null
  }
}
