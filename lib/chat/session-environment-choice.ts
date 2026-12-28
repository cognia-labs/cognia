/**
 * The environment a conversation works in from its next turn on (ADR-0281).
 *
 * A conversation a paired Host holds needs the choice in two places: on the
 * Host, whose turns read it, and on this device's row, which every surface
 * here shows. The Host has the last word: it refuses an environment its
 * workspace does not have, and this device's row is then put back.
 */

import { persistModelSelection } from "@/lib/chat/model-selection"
import {
  awaitHostStateIntentSettlement,
  enqueueHostStateIntentIfAvailable,
  watchHostStateIntentSettlement,
} from "@/lib/db/mobile-outbound-queue"
import { getSession, updateSession } from "@/lib/db/sessions"
import { environmentChoiceKey } from "@/lib/project-environment/environment-choice"
import { contextWithEnvironment } from "@/lib/task-workspace/session-execution-context"
import { useProjectStore } from "@/stores/project/project-store"
import type { EnvironmentChoice } from "@cognia/plugin-contract/types/project-environment"

/** How long a choice waits for the Host's answer before it counts as made. */
const HOST_ANSWER_WAIT_MS = 5_000

/** Rejects when the Host refuses. Sends of this conversation wait for it. */
export function chooseSessionEnvironment(
  sessionId: string,
  choice: EnvironmentChoice
): Promise<void> {
  return persistModelSelection(sessionId, () => write(sessionId, choice))
}

async function write(sessionId: string, choice: EnvironmentChoice): Promise<void> {
  const session = await getSession(sessionId)
  if (!session) throw new Error(`Unknown conversation: ${sessionId}`)
  const projectId = session.executionContext?.projectId ?? session.projectId
  const project = useProjectStore.getState().projects.find((row) => row.id === projectId)
  const executionContext = contextWithEnvironment(session, project, choice, Date.now())
  const job = await enqueueHostStateIntentIfAvailable({
    sessionId,
    action: { kind: "session.environment", environment: choice },
  })
  await updateSession(sessionId, { executionContext })
  if (!job) return

  /** The Host said no, and nobody has chosen something else since. */
  const undo = async () => {
    const now = await getSession(sessionId)
    if (environmentChoiceKey(now?.executionContext?.environment) !== environmentChoiceKey(choice)) {
      return
    }
    await updateSession(sessionId, { executionContext: session.executionContext })
  }
  const answer = await awaitHostStateIntentSettlement(job.id, { timeoutMs: HOST_ANSWER_WAIT_MS })
  if (answer.outcome === "rejected") {
    await undo()
    throw new Error(answer.code)
  }
  if (answer.outcome === "pending") {
    // The queue itself reports a late refusal to the user.
    watchHostStateIntentSettlement(job.id, (late) => {
      if (late.outcome === "rejected") void undo()
    })
  }
}
