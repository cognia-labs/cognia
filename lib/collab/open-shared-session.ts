/**
 * What happens once a shared-chat invite has been accepted, whichever way it
 * was accepted: a pasted token (`components/chat/shared-session-join.tsx`) or
 * a targeted invite opened from its notification
 * (`components/chat/targeted-invite-accept.tsx`, ADR-0207).
 *
 * The membership the accept returned is not enough to render the
 * conversation: it has to be pulled into the local mirror first, which is
 * what produces the local session id. Then the conversation is opened the same
 * way a click in the sidebar opens it: its workspace becomes the active
 * project, it becomes the active session, and the shell goes to the DM guild.
 *
 * An invite works once. That this person joined is noted before the pull, so a
 * pull that fails is tried again by itself (`useJoinedSharedRooms`), not by
 * accepting an invite that is already spent.
 *
 * Kept free of toasts and translations on purpose: the callers word their
 * outcome differently and own their own error reporting.
 */

import type { SessionInvite } from "@cognia/agent-config-types"
import { noteCollabChatMembership, sharedChatCacheKey } from "@/lib/db/collab-chat-mirror"
import { CollabError } from "@/lib/collab/client"
import { syncSharedSession, type SharedChatSyncResult } from "@/lib/collab/shared-chat-sync"
import { useChatStore } from "@/stores/chat"
import { useProjectStore } from "@/stores/project/project-store"

export interface OpenAcceptedSharedSessionInput {
  client: Parameters<typeof syncSharedSession>[0]
  orgId: string
  /** The shared (server) session id the accepted invite names. */
  sharedSessionId: string
  /** `useShellNav().switchToDm`, so the conversation is on screen. */
  switchToDm: () => void
}

export async function openAcceptedSharedSession(
  input: OpenAcceptedSharedSessionInput
): Promise<SharedChatSyncResult> {
  const synced = await syncSharedSession(input.client, input.orgId, input.sharedSessionId)
  useProjectStore.getState().setActiveProject(synced.session.workspaceId)
  useChatStore.getState().setActiveSession(synced.localSessionId)
  input.switchToDm()
  return synced
}

/** A conversation this person joined that has not loaded on this device. */
export interface JoinedSharedRoom {
  /** Its cache key, which also names the server and the organization. */
  key: string
  sharedSessionId: string
  inviteId: string
}

/** The invite was accepted; only loading the conversation is left to do. */
export class SharedSessionNotLoadedError extends Error {
  constructor(
    readonly room: JoinedSharedRoom,
    cause: unknown
  ) {
    super("The shared conversation was joined but not loaded", { cause })
    this.name = "SharedSessionNotLoadedError"
  }
}

export interface JoinSharedSessionInput extends Omit<
  OpenAcceptedSharedSessionInput,
  "sharedSessionId"
> {
  /** Accept the invite on the server. */
  accept: () => Promise<{ invite: Pick<SessionInvite, "id" | "sessionId"> }>
}

/**
 * Accept an invite and open its conversation. What `accept` throws means
 * nothing was joined; {@link SharedSessionNotLoadedError} that only the local
 * half is missing.
 */
export async function joinSharedSession({
  accept,
  ...target
}: JoinSharedSessionInput): Promise<SharedChatSyncResult> {
  const { invite } = await accept()
  const { client, orgId } = target
  const sharedSessionId = invite.sessionId
  const joined = { sharedSessionId, inviteId: invite.id }
  const key = sharedChatCacheKey(orgId, sharedSessionId, client.baseUrl)
  try {
    await noteCollabChatMembership(key, orgId, { joined })
    return await openAcceptedSharedSession({ ...target, sharedSessionId })
  } catch (error) {
    // Removed again before the first pull: there is nothing to load.
    if (error instanceof CollabError && error.isAccessLost) throw error
    throw new SharedSessionNotLoadedError({ key, ...joined }, error)
  }
}
