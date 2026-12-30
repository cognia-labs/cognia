/**
 * Tauri IPC bridge for the in-process scheduler alarm daemon.
 *
 * Mirrors `lib/workflow/runtime/tauri-bridge.ts`: thin wrappers that no-op
 * outside Tauri so the renderer timing path works unchanged in web/mobile. The
 * Rust side lives in `src-tauri/src/scheduler/daemon.rs` + `commands.rs`.
 *
 * Uses the canonical `isTauri()` from `@/lib/platform/detect` (the workflow
 * bridge predates that leaf and re-implements its own; we depend on the shared
 * one instead of adding another copy).
 */

import { isTauri } from "@/lib/platform/detect"
import { safeUnlisten } from "@/lib/tauri/safe-unlisten"
import { SchedulerError } from "./errors"

import type { DaemonTaskDueEvent } from "@/types/scheduler"

async function invokeNative(name: string, payload: Record<string, unknown>): Promise<unknown> {
  try {
    const mod = await import("@tauri-apps/api/core")
    return await mod.invoke(name, payload)
  } catch (error) {
    throw SchedulerError.timingDriverFailed(name, error)
  }
}

/**
 * Arm (or re-arm) a task to fire at the given epoch-ms instant. The daemon
 * stores a single absolute timestamp per task id; re-arming replaces it.
 */
export async function armTask(taskId: string, fireAtMs: number): Promise<number | undefined> {
  if (!isTauri()) return
  const generation = await invokeNative("scheduler_arm_task", { input: { taskId, fireAtMs } })
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) {
    throw SchedulerError.timingDriverFailed(
      "scheduler_arm_task",
      new Error("Invalid native alarm generation")
    )
  }
  return generation
}

/** Cancel a previously-armed task. Safe to call for unknown ids. */
export async function disarmTask(taskId: string, generation: number): Promise<void> {
  if (isTauri()) await invokeNative("scheduler_disarm_task", { taskId, generation })
}

/**
 * Subscribe to `scheduler:task-due` events emitted by the Rust alarm daemon.
 * Returns an unsubscribe function; a no-op unsubscribe in web mode.
 */
export async function listenTaskDue(
  handler: (event: DaemonTaskDueEvent) => void
): Promise<() => void> {
  if (!isTauri()) return () => undefined
  try {
    const mod = await import("@tauri-apps/api/event")
    const stop = await mod.listen<DaemonTaskDueEvent>("scheduler:task-due", (e) =>
      handler(e.payload)
    )
    // Tauri's unlisten can reject with `listeners[eventId].handlerId` when the
    // registration eval lost the StrictMode mount/unmount race — route through
    // safeUnlisten so the rejection never escapes as an unhandled error.
    return () => safeUnlisten(stop)
  } catch (error) {
    throw SchedulerError.timingDriverFailed("listen scheduler:task-due", error)
  }
}
