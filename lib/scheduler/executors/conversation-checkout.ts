/**
 * The checkout of a conversation that was made for a board task (ADR-0290 §3).
 * Whoever hands the work over only says that it runs in a worktree of its own.
 * The first attempt makes that worktree, so handing over never waits for a
 * clone and a failure is the attempt's, with its retries and its place on the
 * board.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { updateSession } from "@/lib/db/sessions"
import { ensureSessionExecutionBundle } from "@/lib/task-workspace/session-bundle"

export function lacksOwnCheckout({ executionContext }: ChatSession): boolean {
  return (
    executionContext?.location === "managedWorktree" &&
    executionContext.workspaceBinding?.kind !== "ssh" &&
    !executionContext.execution?.bundleId
  )
}

export async function withOwnCheckout(
  session: ChatSession,
  project: Project,
  run: { id: string; signal: AbortSignal }
): Promise<ChatSession> {
  const { context: executionContext } = await ensureSessionExecutionBundle({
    sessionId: session.id,
    credentialContext: { sessionId: session.id, executionRunId: run.id },
    context: session.executionContext!,
    project,
    signal: run.signal,
  })
  await updateSession(session.id, { executionContext })
  return { ...session, executionContext }
}
