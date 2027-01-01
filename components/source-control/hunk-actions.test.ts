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
import { HUNK_ACTION_ICON, hunkLineRange, sendHunkToChatAction } from "./hunk-actions"

function hunk(partial: Partial<GitHunk>): GitHunk {
  return {
    header: "@@ -1,1 +1,1 @@",
    oldStart: 1,
    oldLines: 1,
    newStart: 1,
    newLines: 1,
    patch: "patch",
    lines: [],
    ...partial,
  }
}

describe("HUNK_ACTION_ICON", () => {
  it("draws every hunk action with its own glyph", () => {
    expect(HUNK_ACTION_ICON).toEqual({
      stage: CheckIcon,
      unstage: MinusIcon,
      lines: ListChecksIcon,
      discard: Undo2Icon,
      send: MessageSquarePlusIcon,
      apply: ArrowDownToLineIcon,
      revert: RotateCcwIcon,
    })
    const glyphs = Object.values(HUNK_ACTION_ICON)
    expect(new Set(glyphs).size).toBe(glyphs.length)
  })
})

describe("hunkLineRange", () => {
  it("covers the hunk's new-side lines", () => {
    expect(hunkLineRange(hunk({ newStart: 12, newLines: 7 }))).toEqual({
      startLine: 12,
      endLine: 18,
    })
  })

  it("anchors a pure deletion on one line", () => {
    expect(hunkLineRange(hunk({ newStart: 40, newLines: 0 }))).toEqual({
      startLine: 40,
      endLine: 40,
    })
  })

  it("never names a line before the first", () => {
    // A deletion at the top of a file reports `+0,0`.
    expect(hunkLineRange(hunk({ newStart: 0, newLines: 0 }))).toEqual({
      startLine: 1,
      endLine: 1,
    })
  })
})

describe("sendHunkToChatAction", () => {
  it("hands the change's own patch and lines to the chat", () => {
    const onSend = jest.fn()
    const action = sendHunkToChatAction("Add this change to chat", "src/a.ts", onSend)
    expect(action).toMatchObject({ icon: "send", label: "Add this change to chat" })
    action.onClick(hunk({ newStart: 3, newLines: 2, patch: "@@ -3 +3,2 @@\n+x\n+y" }))
    expect(onSend).toHaveBeenCalledWith({
      path: "src/a.ts",
      diffText: "@@ -3 +3,2 @@\n+x\n+y",
      range: { startLine: 3, endLine: 4 },
    })
  })
})
