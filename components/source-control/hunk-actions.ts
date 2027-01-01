/**
 * The direct actions on one hunk — Stage, Unstage, either of them for chosen
 * lines, Discard, handing the change to the chat, and the ledger's Apply and
 * Revert (ADR-0267) — as the diff viewer's change navigator and the hunk review
 * list both offer them. One definition, so the places that show them can never
 * disagree on what an action is called, how it looks, or what it does.
 */

import {
  ArrowDownToLineIcon,
  CheckIcon,
  ListChecksIcon,
  MessageSquarePlusIcon,
  MinusIcon,
  RotateCcwIcon,
  Undo2Icon,
} from "lucide-react"
import type { GitHunk } from "@cognia/plugin-contract/types/git/index"

export interface HunkAction {
  label: string
  icon: "stage" | "unstage" | "lines" | "discard" | "send" | "apply" | "revert"
  onClick: (hunk: GitHunk) => void
  /** Optional per-hunk visibility filter (e.g. Apply vs Revert per hunk state). */
  when?: (hunk: GitHunk) => boolean
}

/** One glyph per hunk action, wherever the action is offered. */
export const HUNK_ACTION_ICON = {
  stage: CheckIcon,
  unstage: MinusIcon,
  lines: ListChecksIcon,
  discard: Undo2Icon,
  send: MessageSquarePlusIcon,
  apply: ArrowDownToLineIcon,
  revert: RotateCcwIcon,
} as const satisfies Record<HunkAction["icon"], unknown>

/**
 * What a diff surface hands the chat: a file's whole diff, or one change of it
 * with the lines it covers, so the reply can be about those lines.
 */
export interface DiffChatPayload {
  path: string
  diffText: string
  /** The change's lines on the new side, 1-based and inclusive. */
  range?: { startLine: number; endLine: number }
}

/**
 * The new-side lines one hunk covers. A pure deletion covers no new line; it
 * is anchored on the line the removed text sat before.
 */
export function hunkLineRange(hunk: GitHunk): { startLine: number; endLine: number } {
  const startLine = Math.max(1, hunk.newStart)
  return { startLine, endLine: Math.max(startLine, hunk.newStart + hunk.newLines - 1) }
}

/** Hand one change, with its lines, to the chat. */
export function sendHunkToChatAction(
  label: string,
  path: string,
  onSendToChat: (payload: DiffChatPayload) => void
): HunkAction {
  return {
    icon: "send",
    label,
    onClick: (hunk) => onSendToChat({ path, diffText: hunk.patch, range: hunkLineRange(hunk) }),
  }
}
