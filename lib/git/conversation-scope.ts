/**
 * "What did this conversation change?" — the files a chat touched, as paths
 * inside one repository, so the dock's review can narrow the working tree's
 * changes to them.
 *
 * Two records, merged because each covers what the other misses:
 *
 * - The tool calls in the conversation (Write / Edit / MultiEdit /
 *   NotebookEdit / apply_patch): on every host, and live for the turn still
 *   running, but blind to a file a shell command rewrote.
 * - The code-adoption turns (`codeAdoptionTurns`): the desktop host diffs the
 *   working tree around each settled turn, so it sees every write, shell
 *   included, but only once the turn has settled and only on desktop.
 *
 * The comparison itself is unchanged: a narrowed review still shows each
 * file's diff against the index / HEAD, not against the moment the
 * conversation started, and says so.
 */

import type { UIMessage } from "ai"
import type { CodeAdoptionTurnRow } from "@/lib/code-adoption/types"
import { isPathWithinRoot, relativePathWithinRoot } from "@/lib/files/permissions"
import { resolveLinkPath } from "@/lib/terminal/terminal-links"
import { editedPathsOfPart } from "@/lib/chat/tool-summary"
import type { GitFileChange, GitStatus } from "@cognia/plugin-contract/types/git/index"

/**
 * Every path the conversation's completed file-editing tool calls wrote, as
 * written (absolute, or relative to the session's working directory). A call
 * that failed, was denied or is still waiting wrote nothing.
 */
export function editedPathsFromMessages(messages: readonly UIMessage[]): string[] {
  return messages.flatMap((message) =>
    message.role === "assistant" ? (message.parts ?? []).flatMap(editedPathsOfPart) : []
  )
}

/**
 * Repository-relative paths (forward slashes) the conversation touched in the
 * repository at `rootPath`.
 */
export function conversationRepoPaths({
  rootPath,
  toolPaths,
  turns,
}: {
  rootPath: string
  toolPaths: readonly string[]
  turns: readonly CodeAdoptionTurnRow[]
}): Set<string> {
  const paths = new Set<string>()
  for (const raw of toolPaths) {
    const rel = relativePathWithinRoot(resolveLinkPath(rootPath, raw), rootPath)
    if (rel) paths.add(rel)
  }
  for (const turn of turns) {
    // A turn records paths relative to its repository's working tree; it
    // counts here when it ran in this repository (its root, or a folder in it).
    if (!isPathWithinRoot(turn.workspaceRoot, rootPath)) continue
    for (const file of turn.files) paths.add(file.path.replace(/\\/g, "/"))
  }
  return paths
}

function inScope(change: GitFileChange, paths: ReadonlySet<string>): boolean {
  return paths.has(change.path) || (change.origPath !== null && paths.has(change.origPath))
}

/** `status` narrowed to the changes whose path (or rename source) is in `paths`. */
export function scopeStatus(status: GitStatus, paths: ReadonlySet<string>): GitStatus {
  return {
    ...status,
    staged: status.staged.filter((c) => inScope(c, paths)),
    changes: status.changes.filter((c) => inScope(c, paths)),
    merge: status.merge.filter((c) => inScope(c, paths)),
  }
}

/** Distinct changed paths across every group. */
export function changedPathCount(status: GitStatus | null | undefined): number {
  if (!status) return 0
  return new Set([...status.staged, ...status.changes, ...status.merge].map((c) => c.path)).size
}
