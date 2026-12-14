import type { SharedSessionAccessPort } from "@/types/modules/ports/shared-session-access"

// The collab module's `shared-session-access` provider: the membership checks
// of `../shared-session-access.ts` and the live-run bookkeeping of
// `../shared-run-coordinator.ts`, which the kernel asks through the port. Each
// method loads only the collab code it needs on first use, so asking who a run
// serves does not load the collaboration client, and checking a read does not
// load the run coordinator.
export const port: SharedSessionAccessPort = {
  assertRead: async (session) => {
    const { assertSharedSessionRead } = await import("../shared-session-access")
    await assertSharedSessionRead(session)
  },
  assertLocalMutation: async (session, action) => {
    const { assertLocalMutationAllowed } = await import("../shared-session-access")
    assertLocalMutationAllowed(session, action)
  },
  runRequester: async (localSessionId) => {
    const { getSharedRunRequester } = await import("../shared-run-coordinator")
    return getSharedRunRequester(localSessionId)
  },
  finishRun: async (localSessionId, status) => {
    const { finishSharedSessionRun } = await import("../shared-run-coordinator")
    await finishSharedSessionRun(localSessionId, status)
  },
}
