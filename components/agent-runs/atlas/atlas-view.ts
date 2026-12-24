/** What every view of the atlas is handed, so they stay in step with each other. */

import type { Atlas, AtlasFrame } from "@/lib/execution/atlas/model"
import type { TaskHandoverOutcome } from "@/lib/execution/run-control-dispatch"
import type { AtlasText } from "./use-atlas-text"

/** A person gives a task nobody started to a member. */
export type GiveTask = (taskId: string, memberId: string) => Promise<TaskHandoverOutcome>

export interface AtlasSelection {
  /** `usage` is the run's own spending; its id is the run's. */
  kind: "stage" | "task" | "member" | "dock" | "usage"
  id: string
}

export interface AtlasViewProps {
  atlas: Atlas
  frame: AtlasFrame
  text: AtlasText
  selection?: AtlasSelection
  onSelect: (selection: AtlasSelection) => void
  /** The tasks a filter keeps; absent when nothing is filtered. */
  kept?: ReadonlySet<string>
  showTokens: boolean
}

export const isSelected = (
  selection: AtlasSelection | undefined,
  kind: AtlasSelection["kind"],
  id: string
): boolean => selection?.kind === kind && selection.id === id
