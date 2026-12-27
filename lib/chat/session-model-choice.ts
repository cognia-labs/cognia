/**
 * The built-in model a conversation is pinned to (`ChatSession.model`,
 * `providerOverride` and the login that goes with them).
 *
 * Every surface that changes it writes through here. A conversation a paired
 * Host holds needs the pick in two places: on the Host, whose own turns read
 * it, and on this device's row, which the next turn sent from here is resolved
 * from.
 */

import type { ChatSession } from "@cognia/agent-config-types"

import type { SessionModelPatch } from "@/lib/ai/model-options"
import { persistModelSelection } from "@/lib/chat/model-selection"
import {
  awaitHostStateIntentSettlement,
  enqueueHostStateIntentIfAvailable,
  watchHostStateIntentSettlement,
  type HostStateIntentSettlement,
} from "@/lib/db/mobile-outbound-queue"
import { getSession, updateSession } from "@/lib/db/sessions"

/** How long a pick waits for the Host's answer before it counts as made. */
const HOST_ANSWER_WAIT_MS = 5_000

type SessionModelColumns = Pick<ChatSession, "model" | "providerOverride" | "accountId">

/**
 * Pin the conversation, or unpin it with no model. Sends wait for it. Rejects
 * when the Host refuses, with this device's row put back.
 */
export function chooseSessionModel(sessionId: string, patch: SessionModelPatch): Promise<void> {
  return persistModelSelection(sessionId, async () => {
    await writeSessionModel(sessionId, patch)
  })
}

/**
 * {@link chooseSessionModel} for a caller that already holds the
 * conversation's place in the selection queue. Resolves to whether a Host has
 * the pick, or false when this device's row is the only one.
 */
export async function writeSessionModel(
  sessionId: string,
  patch: SessionModelPatch
): Promise<boolean> {
  const before = await getSession(sessionId)
  const next: SessionModelColumns = {
    model: patch.model,
    providerOverride:
      "providerOverride" in patch ? patch.providerOverride : before?.providerOverride,
    accountId: "accountId" in patch ? patch.accountId : before?.accountId,
  }
  const job = await enqueueHostStateIntentIfAvailable({
    sessionId,
    action: {
      kind: "session.model",
      provider: next.providerOverride ?? null,
      model: next.model ?? null,
    },
  })
  await updateSession(sessionId, next)
  if (!job) return false

  /** The Host said no, and nobody has picked something else since. */
  const undo = async () => {
    const now = await getSession(sessionId)
    if (now?.model !== next.model || now?.providerOverride !== next.providerOverride) return
    await updateSession(sessionId, {
      model: before?.model,
      providerOverride: before?.providerOverride,
      accountId: before?.accountId,
    })
  }
  const answer = await awaitHostStateIntentSettlement(job.id, { timeoutMs: HOST_ANSWER_WAIT_MS })
  if (answer.outcome === "rejected") {
    await undo()
    throw new Error(answer.code)
  }
  if (answer.outcome === "pending") {
    // The queue itself reports a late refusal to the user.
    watchHostStateIntentSettlement(job.id, (late: HostStateIntentSettlement) => {
      if (late.outcome === "rejected") void undo()
    })
  }
  return true
}
