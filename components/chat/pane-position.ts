/**
 * Where a chat pane stands in a split, for what may only be drawn once beside
 * an edge of the chat workspace (the folded conversation list's controls).
 */

import { createContext } from "react"

/** A pane on its own touches both edges. */
export type PanePosition = "only" | "first" | "last"

/** Set by `ChatPaneGroup` around each pane. */
export const PanePositionContext = createContext<PanePosition>("only")

/** Whether the pane at `position` is the one beside that edge. */
export function paneTouchesEdge(position: PanePosition, edge: "left" | "right"): boolean {
  return position === "only" || position === (edge === "left" ? "first" : "last")
}
