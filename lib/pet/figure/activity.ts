// What the pet figure shows of its conversation (ADR-0273 §4, plan WP6).
//
// The main window reads the pet conversation's chat slice and reduces it to
// one `PetFigureActivity`, which travels to the figure in the figure snapshot
// (`lib/pet/figure/bridge.ts`). The figure turns that, with do not disturb,
// into the renderer's resting visual state and its `speaking` flag. Unread is
// not an expression: the badge and bubble carry it, and a newly arrived unread
// message plays a one-shot wave (`hooks/pet/use-pet-figure-expression.ts`), so
// the figure keeps following the pointer while something waits to be read.
//
// While the conversation is quiet the figure shows the activity tray's highest
// state instead (ADR-0273 §8): work elsewhere that needs the person, is unread
// or runs.

import type { UIMessage } from "ai"
import type { ChatStatus } from "@cognia/plugin-contract/stores/chat/chat-store"
import type { PetActivitySection } from "@/lib/pet/activity/tray"
import type { PetVisualState } from "@cognia/plugin-contract/types/pet/index"

/**
 * What the pet conversation is doing, as the figure shows it.
 *
 * - `thinking`: a turn runs and no reply text is arriving (reasoning, a tool
 *   call, or the wait for the first token).
 * - `speaking`: reply text is streaming in.
 * - `waiting`: the turn is blocked on an approval.
 * - `error`: the last turn failed, until the conversation leaves that state
 *   (the next send, or the failure being cleared), as every other run surface
 *   reports it (`lib/chat/aggregate-run-state.ts`).
 * - `needs-you`, `review`, `working`: nothing of the above; work elsewhere
 *   needs the person, is unread, or runs.
 */
export type PetFigureActivity =
  "idle" | "thinking" | "speaking" | "waiting" | "error" | "needs-you" | "review" | "working"

export const PET_FIGURE_ACTIVITIES: readonly PetFigureActivity[] = Object.freeze([
  "idle",
  "thinking",
  "speaking",
  "waiting",
  "error",
  "needs-you",
  "review",
  "working",
])

export function isPetFigureActivity(value: unknown): value is PetFigureActivity {
  return typeof value === "string" && (PET_FIGURE_ACTIVITIES as readonly string[]).includes(value)
}

/** The chat slice fields the activity reads. */
export interface PetFigureConversationView {
  status: ChatStatus
  messages: readonly UIMessage[]
}

/** Whether the newest message is an assistant reply whose text is still arriving. */
function replyTextStreaming(messages: readonly UIMessage[]): boolean {
  const last = messages.at(-1)
  if (!last || last.role !== "assistant") return false
  const part = last.parts?.at(-1)
  return part?.type === "text" && part.state === "streaming"
}

function trayActivity(top: PetActivitySection | null): PetFigureActivity {
  switch (top) {
    case "needs-you":
      return "needs-you"
    case "unread":
      return "review"
    case "working":
      return "working"
    case null:
      return "idle"
  }
}

/**
 * The figure's activity for the pet conversation's chat slice, or the activity
 * tray's highest state while that conversation is quiet.
 */
export function petFigureActivityOf(
  slice: PetFigureConversationView | undefined,
  trayTop: PetActivitySection | null = null
): PetFigureActivity {
  if (!slice) return trayActivity(trayTop)
  switch (slice.status) {
    case "streaming":
      return replyTextStreaming(slice.messages) ? "speaking" : "thinking"
    case "awaiting_approval":
      return "waiting"
    case "error":
      return "error"
    case "idle":
      return trayActivity(trayTop)
  }
}

/** What the renderer draws for an activity. */
export interface PetFigureExpression {
  state: PetVisualState
  /** Reply text is arriving: skins that can, move the mouth. */
  speaking: boolean
}

/**
 * The figure's resting expression. Do not disturb rests it whatever the
 * conversation does. Speaking keeps the idle body, so the figure still follows
 * the pointer while it talks.
 */
export function petFigureExpressionOf(input: {
  activity: PetFigureActivity
  dndActive: boolean
}): PetFigureExpression {
  if (input.dndActive) return { state: "sleeping", speaking: false }
  switch (input.activity) {
    case "thinking":
    case "working":
      return { state: "thinking", speaking: false }
    case "speaking":
      return { state: "idle", speaking: true }
    case "waiting":
    case "needs-you":
      return { state: "waiting", speaking: false }
    case "review":
      return { state: "review", speaking: false }
    case "error":
      return { state: "error", speaking: false }
    case "idle":
      return { state: "idle", speaking: false }
  }
}
