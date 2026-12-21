/**
 * Eligibility check for promoting a conversation via "Continue as project".
 *
 * Pure, dependency-free predicate used by conversation list rows to decide
 * whether to offer the promotion action before loading the promotion workflow.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type { ChatStatus } from "@cognia/plugin-contract/stores/chat/chat-store"

/** Reason a conversation cannot be promoted into a coordinated project thread. */
export type ContinueAsProjectRefusal =
  "missing" | "no-workspace" | "already-project" | "linked" | "busy"

/** Why a conversation cannot become a project thread, or null when it can. */
export function continueAsProjectRefusal(
  session: ChatSession | undefined,
  status: ChatStatus = "idle"
): ContinueAsProjectRefusal | null {
  if (!session) return "missing"
  if (!session.projectId) return "no-workspace"
  if (session.projectRole) return "already-project"
  // A branch, aside or teammate conversation belongs to another lifecycle.
  if (session.parentSessionId || session.attachedChild || session.kind !== "direct") return "linked"
  if (status !== "idle") return "busy"
  return null
}
