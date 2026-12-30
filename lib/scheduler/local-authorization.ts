/**
 * Whether a scheduled task runs as the local person (ADR-0243).
 *
 * `authorizedBy` is this Host's record that the person created or armed the
 * task. `createdBy` cannot stand in for it: a write that names no creator is
 * stored as "user". Only `LOCAL_PERSON_RUN` sets the record, and a symbol does
 * not survive JSON, so no wire payload, import or plugin input can claim it.
 */
import { LOCAL_PERSON_RUN, type LocalPersonRun } from "@/lib/execution/acting-authority"
import type { ScheduledTask } from "@/types/scheduler"

type Authorization = Pick<ScheduledTask, "authorizedBy">

/** The record of a task the person is creating or turning on. */
export function localAuthorization(proof: LocalPersonRun | undefined): Authorization {
  return proof === LOCAL_PERSON_RUN ? { authorizedBy: { kind: "local-person" } } : {}
}

/**
 * The record after an edit. The person's own edit arms the task. Anyone else's
 * change to what it does, or to the workspace it does it in, withdraws the
 * record: the person's login never serves instructions they did not write.
 */
export function authorizationAfterEdit(
  current: ScheduledTask,
  edits: Partial<ScheduledTask>,
  proof: LocalPersonRun | undefined
): Authorization {
  if (proof === LOCAL_PERSON_RUN) return localAuthorization(proof)
  if (!current.authorizedBy) return {}
  const changes = (key: "payload" | "projectId") =>
    key in edits && JSON.stringify(edits[key]) !== JSON.stringify(current[key])
  return changes("payload") || changes("projectId") ? { authorizedBy: undefined } : {}
}

/** The proof a run of this task is admitted with, when the person armed it. */
export function scheduleAuthorization(task: Authorization): LocalPersonRun | undefined {
  return task.authorizedBy?.kind === "local-person" ? LOCAL_PERSON_RUN : undefined
}
