/**
 * Conversations that already have a turn running in one local checkout
 * (ADR-0268 P2). A new conversation that also runs there edits the same files
 * at the same time, so the new-chat picker counts these and offers a worktree
 * instead. Worktree conversations are left out: each has a checkout of its own.
 */

import type { ChatSession } from "@cognia/agent-config-types"

/** Path equality that ignores trailing separators, as roots are stored both ways. */
function sameRoot(a: string, b: string): boolean {
  return a.replace(/[\\/]+$/, "") === b.replace(/[\\/]+$/, "")
}

/**
 * The sessions among `running` whose turns run directly in the checkout at
 * `rootPath`. `running` holds the rows of the conversations with a turn in
 * flight (see `isInFlight` in `lib/chat/aggregate-run-state.ts`).
 */
export function localCheckoutPeers(
  running: readonly Pick<ChatSession, "id" | "executionContext">[],
  rootPath: string
): string[] {
  return running
    .filter((session) => {
      const context = session.executionContext
      return (
        context?.location === "local" &&
        typeof context.projectRoot === "string" &&
        context.projectRoot !== "" &&
        sameRoot(context.projectRoot, rootPath)
      )
    })
    .map((session) => session.id)
}
