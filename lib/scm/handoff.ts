/**
 * Going on at the computer with what a paired device shows in Source Control.
 * The device sends the repository, the branch and the file it is on, and the
 * tool it has no room for. The Host's desktop window asks the person there
 * before it opens anything, so nobody loses the page they are working on.
 */

import type { SourceControlTool } from "@/lib/git/capabilities"
import { parseGitTarget } from "@/lib/git/target"
import { transport } from "@/lib/tauri"

export const HANDOFF_COMMAND = "source_control_handoff_offer"

/** What goes with it, besides the repository. */
export interface HandoffContext {
  branch?: string | null
  file?: { path: string; staged: boolean } | null
  tool?: SourceControlTool
}

/** Ask the desktop window of the connected Host to go on with `rootDir`. */
export async function offerHandoff(
  rootDir: string,
  { branch, file, tool }: HandoffContext = {}
): Promise<void> {
  const target = parseGitTarget(rootDir)
  if (target.kind !== "remote")
    throw new Error("only a repository of a paired Host can be handed on")
  await transport.call(HANDOFF_COMMAND, {
    workspaceId: target.workspaceId,
    ...(target.relativePath ? { relativePath: target.relativePath } : {}),
    ...(branch ? { branch } : {}),
    ...(file ? { file: { path: file.path, staged: file.staged } } : {}),
    ...(tool ? { tool } : {}),
  })
}

/** One that arrived at the desktop window. */
export interface ReceivedHandoff extends HandoffContext {
  /** The repository's folder on this machine. */
  rootDir: string
  /** What its workspace is called here. */
  workspace: string
  /** The device it came from, when it is still on the list. */
  device: string | null
}

let waiting: ReceivedHandoff | null = null
const listeners = new Set<(handoff: ReceivedHandoff) => void>()

/** Show it in the window, or keep the newest until something there can. */
export function receiveHandoff(handoff: ReceivedHandoff): void {
  if (listeners.size === 0) waiting = handoff
  else for (const listener of [...listeners]) listener(handoff)
}

export function onHandoff(listener: (handoff: ReceivedHandoff) => void): () => void {
  listeners.add(listener)
  if (waiting) {
    const handoff = waiting
    waiting = null
    listener(handoff)
  }
  return () => listeners.delete(listener)
}
