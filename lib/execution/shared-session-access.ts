/**
 * The kernel's one reader of the `shared-session-access` port
 * (`types/modules/ports/shared-session-access.ts`, ADR-0222, ADR-0241,
 * ADR-0250 §14).
 *
 * The paired-device transcript reader, the chat run ledger and the
 * action-review origin reader ask here whether a shared conversation may be
 * read or changed locally, who its live run serves, and end that run; they
 * never import the collab module. A local conversation (no collaboration
 * binding) is answered here without loading the port, exactly as the collab
 * checks answer it.
 *
 * When no module provides the port there is no collaboration context on this
 * host, so the answers fail closed: a shared conversation's read is refused,
 * a local change to it is refused, no shared run is live, and there is no run
 * to end.
 */

import { loadPort } from "@/lib/modules/ports"
import {
  SHARED_SESSION_READ_REFUSED,
  SHARED_SESSION_SERVER_REQUIRED,
  type SharedRunEnd,
  type SharedSessionLocalMutation,
  type SharedSessionSubject,
} from "@/types/modules/ports/shared-session-access"

/**
 * Resolves when the current person may read `session`; rejects with
 * `SESSION_NOT_FOUND` otherwise, and always for a shared conversation on a
 * host with no collaboration module.
 */
export async function assertSharedSessionRead(session: SharedSessionSubject): Promise<void> {
  if (!session.collaboration) return
  const access = await loadPort("shared-session-access")
  if (!access) throw new Error(SHARED_SESSION_READ_REFUSED)
  await access.assertRead(session)
}

/**
 * Rejects with `SHARED_SESSION_SERVER_REQUIRED` when `session` is shared: only
 * its server makes `action` there. Resolves for a local conversation.
 */
export async function assertLocalMutationAllowed(
  session: SharedSessionSubject,
  action: SharedSessionLocalMutation
): Promise<void> {
  if (!session.collaboration) return
  const access = await loadPort("shared-session-access")
  if (!access) throw new Error(SHARED_SESSION_SERVER_REQUIRED)
  await access.assertLocalMutation(session, action)
}

/** The member whose request the conversation's live shared run serves, or `undefined`. */
export async function readSharedRunRequester(localSessionId: string): Promise<string | undefined> {
  const access = await loadPort("shared-session-access")
  return access ? access.runRequester(localSessionId) : undefined
}

/** End the conversation's live shared run with `status`; nothing when none is live here. */
export async function finishSharedSessionRun(
  localSessionId: string,
  status: SharedRunEnd
): Promise<void> {
  const access = await loadPort("shared-session-access")
  await access?.finishRun(localSessionId, status)
}
