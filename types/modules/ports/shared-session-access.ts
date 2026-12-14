// The `shared-session-access` capability port (ADR-0222, ADR-0241, ADR-0250
// §14): what the kernel may ask about a conversation shared through the
// collaboration service, and the one thing it does to one. The collab module
// provides it (`lib/collab/ports/shared-session-access.ts`). The paired-device
// transcript reader, the chat run ledger and the action-review origin reader
// reach it only through `lib/execution/shared-session-access.ts`, so the
// kernel does not import the collab module.
//
// With no provider there is no collaboration context on this host: a shared
// conversation is refused to every reader and to every local change, as an
// unreachable server or a switched account already refuses it, and no shared
// run is live. A local conversation is never affected.

import type { ChatSession } from "@cognia/agent-config-types"

/** What a check reads: the conversation's collaboration binding, absent on a local one. */
export type SharedSessionSubject = Pick<ChatSession, "collaboration">

/** A change to a shared conversation that only its server may make. */
export type SharedSessionLocalMutation = "session.post" | "message.correctOwn" | "message.redactOwn"

/** How a shared conversation's live run ended. */
export type SharedRunEnd = "completed" | "failed" | "cancelled"

/** The message a refused read rejects with: the reader learns nothing it could not see. */
export const SHARED_SESSION_READ_REFUSED = "SESSION_NOT_FOUND"

/** The message a refused local change rejects with: the server makes it, not this host. */
export const SHARED_SESSION_SERVER_REQUIRED = "SHARED_SESSION_SERVER_REQUIRED"

export interface SharedSessionAccessPort {
  /**
   * Resolves when the current person may read `session`: at once for a local
   * conversation; for a shared one, only once its server confirms their
   * membership under the session's policy and the account and endpoint that
   * asked are still the current ones. Otherwise rejects with
   * {@link SHARED_SESSION_READ_REFUSED}.
   */
  assertRead(session: SharedSessionSubject): Promise<void>
  /**
   * Rejects with {@link SHARED_SESSION_SERVER_REQUIRED} when `session` is
   * shared, since only its server makes `action` there; resolves for a local
   * one.
   */
  assertLocalMutation(
    session: SharedSessionSubject,
    action: SharedSessionLocalMutation
  ): Promise<void>
  /** The member whose request the conversation's live shared run serves, or `undefined`. */
  runRequester(localSessionId: string): Promise<string | undefined>
  /** End the conversation's live shared run with `status`; nothing when none is live here. */
  finishRun(localSessionId: string, status: SharedRunEnd): Promise<void>
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "shared-session-access": SharedSessionAccessPort
  }
}
