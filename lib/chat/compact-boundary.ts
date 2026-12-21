/**
 * Pure compact-boundary message part shape and predicate.
 *
 * Shared by runtime usage/compaction analytics (`lib/usage/compaction-metrics.ts`)
 * and the UI marker (`components/chat/message-parts/compact-boundary-part.tsx`)
 * so server/headless code never imports React UI components to inspect a message.
 */

import type { UIMessage } from "ai"

export interface CompactBoundaryPartData {
  type: "compact-boundary"
  trigger?: string
  preTokens?: number
  postTokens?: number
  strategy?: string
  /** Present when a live undo snapshot exists for this boundary. */
  undoToken?: string
  checkpointId?: string
  checkpointState?: "stored" | "locked" | "failed"
}

/** True when a message is the synthetic compact-boundary marker. */
export function isCompactBoundaryMessage(message: UIMessage): boolean {
  return (
    message.role === "system" &&
    message.parts.length === 1 &&
    (message.parts[0] as { type?: string }).type === "compact-boundary"
  )
}
