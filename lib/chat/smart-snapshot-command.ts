"use client"

import { registerCommand } from "@/lib/plugin/commands/registry"
import { resolveComposerDestination } from "./composer-destinations"
import { SMART_SNAPSHOT_COMMAND_ID } from "./smart-snapshot"

let holders = 0
let disposeCommand: (() => void) | undefined

/**
 * Keep `chat.captureSmartSnapshot` registered while at least one composer is
 * mounted, so split panes, sidechats and overlapping transitions share one
 * command. It captures into the composer `resolveComposerDestination` picks.
 */
export function registerSmartSnapshotCommand(title: string): () => void {
  if (typeof document === "undefined") return () => {}
  holders += 1
  if (!disposeCommand) {
    disposeCommand = registerCommand({
      id: SMART_SNAPSHOT_COMMAND_ID,
      pluginId: null,
      category: "Chat",
      title,
      handler: async () => {
        await resolveComposerDestination()?.captureSmartSnapshot()
      },
    })
  }
  let released = false
  return () => {
    if (released) return
    released = true
    holders -= 1
    if (holders === 0) {
      disposeCommand?.()
      disposeCommand = undefined
    }
  }
}
