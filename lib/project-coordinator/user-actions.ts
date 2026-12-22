/**
 * User-triggered project coordination actions invoked from workspace UI controls.
 *
 * Encapsulates enabling or disabling project coordination and starting
 * coordinator-proposed worker threads with uniform admission checks.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type { AgentRuntimeRef } from "@cognia/plugin-contract/types/agent-config/runtime-ref"
import type { SpawnedTaskBrief } from "@/lib/tasks/spawn-task-core"
import { createAdmittedThread, type ThreadRefusal } from "./admission"
import { ensureCoordinatorSession } from "./coordinator-session"
import { updateCoordinator } from "./project-access"
import { createThreadSession } from "./thread-session"
import { checkThreadCreation, startThread, type StartThreadResult } from "./thread-runtime"

/** Turn coordination on and make sure the coordinator conversation exists. */
export async function enableProjectCoordination(
  projectId: string,
  coordinatorTitle: string,
  deps: {
    update: typeof updateCoordinator
    ensure: typeof ensureCoordinatorSession
  } = { update: updateCoordinator, ensure: ensureCoordinatorSession }
): Promise<ChatSession> {
  deps.update(projectId, { enabled: true })
  return deps.ensure({ projectId, title: coordinatorTitle })
}

/** Turn coordination off. Rows keep their roles; they behave as plain chats until re-enabled. */
export function disableProjectCoordination(
  projectId: string,
  update: typeof updateCoordinator = updateCoordinator
): void {
  update(projectId, { enabled: false })
}

/** Outcome returned by {@link startProposedThread}. */
export type StartProposalResult =
  | { kind: "refused"; reason: ThreadRefusal }
  | { kind: "created"; thread: ChatSession; start: StartThreadResult }

/** Start a thread the coordinator proposed — the user's click is the go-ahead. */
export async function startProposedThread(
  input: {
    projectId: string
    coordinatorSessionId: string
    brief: SpawnedTaskBrief
    rootId?: string
    runtimeRef?: AgentRuntimeRef
  },
  deps: {
    check: typeof checkThreadCreation
    create: typeof createThreadSession
    start: typeof startThread
  } = { check: checkThreadCreation, create: createThreadSession, start: startThread }
): Promise<StartProposalResult> {
  const creation = await createAdmittedThread(
    input.coordinatorSessionId,
    () => deps.check(input.projectId, input.coordinatorSessionId),
    () => deps.create({ ...input, proposedBy: "user" })
  )
  if (creation.kind === "refuse") return { kind: "refused", reason: creation.reason }
  const { thread } = creation
  return { kind: "created", thread, start: await deps.start(thread.id, "user") }
}
