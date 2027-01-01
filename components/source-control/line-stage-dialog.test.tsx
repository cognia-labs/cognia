import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

import type { GitHunk } from "@cognia/plugin-contract/types/git/index"
import en from "@/i18n/messages/en/sourceControl.json"
import zh from "@/i18n/messages/zh-CN/sourceControl.json"
import { canPickLines, LineStageDialog, MAX_PICKABLE_LINES } from "./line-stage-dialog"

const LINES: [string, string][] = [
  ["context", "top"],
  ["del", "a"],
  ["del", "b"],
  ["add", "A"],
  ["add", "B"],
  ["context", "end"],
]
const MARK: Record<string, string> = { context: " ", add: "+", del: "-" }

const hunk: GitHunk = {
  header: "@@ -4,4 +4,4 @@",
  oldStart: 4,
  oldLines: 4,
  newStart: 4,
  newLines: 4,
  patch: [
    "diff --git a/f.ts b/f.ts",
    "--- a/f.ts",
    "+++ b/f.ts",
    "@@ -4,4 +4,4 @@",
    ...LINES.map(([kind, text]) => `${MARK[kind]}${text}`),
    "",
  ].join("\n"),
  lines: LINES.map(([kind, content]) => ({ kind, content: `${content}\n` })),
}

function open(over: Partial<React.ComponentProps<typeof LineStageDialog>> = {}) {
  const onApply = jest.fn(async (_patch: string): Promise<unknown> => undefined)
  const onClose = jest.fn()
  render(
    <LineStageDialog
      path="f.ts"
      hunk={hunk}
      direction="stage"
      onApply={onApply}
      onClose={onClose}
      {...over}
    />
  )
  return { onApply, onClose }
}

const line = (index: number) => screen.getByTestId(`line-stage-${index}`)
const confirm = () => screen.getByTestId("line-stage-confirm")

it("stages only the lines that were picked", async () => {
  const { onApply, onClose } = open()
  expect(confirm()).toBeDisabled()
  // Each line says which side and which number it is.
  expect(line(1)).toHaveAccessibleName("Removed line 5: a")
  expect(line(3)).toHaveAccessibleName("Added line 5: A")
  fireEvent.click(line(1))
  fireEvent.click(line(3))
  expect(screen.getByTestId("line-stage-count")).toHaveTextContent("2 of 4 changed lines selected")
  await act(async () => {
    fireEvent.click(confirm())
  })
  expect(onApply.mock.calls[0][0]).toContain("@@ -4,4 +4,4 @@\n top\n-a\n+A\n b\n end\n")
  expect(onClose).toHaveBeenCalled()
})

it("unstages against the side that is in the index", async () => {
  const { onApply } = open({ direction: "unstage" })
  fireEvent.click(line(4))
  await act(async () => {
    fireEvent.click(confirm())
  })
  // `A` stays staged, and the lines already removed from the index are not in it.
  expect(onApply.mock.calls[0][0]).toContain("@@ -4,3 +4,4 @@\n top\n A\n+B\n end\n")
})

it("extends with Shift, selects everything and clears", () => {
  open()
  fireEvent.click(line(1))
  fireEvent.click(line(4), { shiftKey: true })
  for (const index of [1, 2, 3, 4]) expect(line(index)).toBeChecked()
  fireEvent.click(screen.getByRole("button", { name: en.lines.none }))
  for (const index of [1, 2, 3, 4]) expect(line(index)).not.toBeChecked()
  expect(screen.getByRole("button", { name: en.lines.none })).toBeDisabled()
  fireEvent.click(screen.getByRole("button", { name: en.lines.all }))
  expect(screen.getByTestId("line-stage-count")).toHaveTextContent("4 of 4")
  // Context lines are not a choice.
  expect(screen.queryByTestId("line-stage-0")).not.toBeInTheDocument()
})

it("keeps the choice when Git refuses the patch", async () => {
  const onApply = jest.fn(async () => ({ kind: "failed" }))
  const { onClose } = open({ onApply })
  fireEvent.click(line(1))
  await act(async () => {
    fireEvent.click(confirm())
  })
  await waitFor(() => expect(confirm()).toBeEnabled())
  expect(onClose).not.toHaveBeenCalled()
  expect(line(1)).toBeChecked()
})

it("cannot be dismissed or sent twice while it applies", async () => {
  let finish: (value: unknown) => void = () => {}
  const onApply = jest.fn(() => new Promise<unknown>((resolve) => (finish = resolve)))
  const { onClose } = open({ onApply })
  fireEvent.click(line(1))
  fireEvent.click(confirm())
  expect(confirm()).toBeDisabled()
  fireEvent.keyDown(screen.getByTestId("line-stage-dialog"), { key: "Escape" })
  expect(onClose).not.toHaveBeenCalled()
  await act(async () => finish(undefined))
  expect(onApply).toHaveBeenCalledTimes(1)
  expect(onClose).toHaveBeenCalledTimes(1)
})

it("stays closed without a hunk", () => {
  open({ hunk: null })
  expect(screen.queryByTestId("line-stage-dialog")).not.toBeInTheDocument()
})

describe("canPickLines", () => {
  const withLines = (count: number, over: Partial<GitHunk> = {}): GitHunk => ({
    ...hunk,
    lines: Array.from({ length: count }, () => ({ kind: "add", content: "x\n" })),
    ...over,
  })
  it("offers a choice only where there is one to make", () => {
    expect(canPickLines(hunk)).toBe(true)
    expect(canPickLines(withLines(1))).toBe(false)
    expect(canPickLines(withLines(MAX_PICKABLE_LINES))).toBe(true)
    expect(canPickLines(withLines(MAX_PICKABLE_LINES + 1))).toBe(false)
    // The last hunk of a diff cut for size came without its patch.
    expect(canPickLines(withLines(2, { patch: "" }))).toBe(false)
  })
})

it("has the texts of every direction in both locales", () => {
  for (const messages of [en, zh]) {
    for (const direction of ["stage", "unstage", "restore"] as const) {
      for (const key of ["action", "title", "confirm"] as const) {
        expect(messages.lines[direction][key]).toBeTruthy()
      }
    }
  }
})
