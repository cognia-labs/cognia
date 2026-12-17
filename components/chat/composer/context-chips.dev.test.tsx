import { render, screen } from "@testing-library/react"
import { Suspense } from "react"
import { ArtifactSelectionChips, AttachmentPreview } from "./context-chips.dev"

// Jest resolves the Pages Router implementation by default. Exercise the
// App Router's real Suspense behavior during the first chunk request.
jest.mock("next/dynamic", () => jest.requireActual("next/dist/shared/lib/app-dynamic"))

const mockLoad = jest.fn()
const mockFiles: string[] = []
const mockSelections: string[] = []
jest.mock("@/components/ai-elements/prompt-input", () => ({
  usePromptInputAttachments: () => ({ files: mockFiles }),
}))
jest.mock("@/stores/chat", () => ({
  useComposerContextSelections: (id: string) => (id === "active" ? mockSelections : []),
}))
jest.mock("./composer-session-context", () => ({ useComposerSessionId: () => "active" }))
jest.mock("./attachment-preview", () => {
  mockLoad("preview")
  return { AttachmentPreview: () => <span>Preview</span> }
})
jest.mock("./artifact-selection-chips", () => {
  mockLoad("selection")
  return { ArtifactSelectionChips: () => <span>Selection</span> }
})

it("activates only the requested chip group and keeps it mounted through removal", async () => {
  const chips = () => (
    <Suspense fallback={<p>Restoring workspace</p>}>
      <textarea aria-label="Message" defaultValue="Draft" />
      <ArtifactSelectionChips bare />
      <AttachmentPreview bare videoRoute={{ available: false, reason: "runtime" }} />
    </Suspense>
  )
  const { rerender } = render(chips())
  expect(mockLoad).not.toHaveBeenCalled()
  const composer = screen.getByRole("textbox")
  composer.focus()
  function expectActiveDraft() {
    expect(screen.queryByText("Restoring workspace")).not.toBeInTheDocument()
    expect(composer).toBeVisible()
    expect(composer).toHaveFocus()
    expect(composer).toHaveValue("Draft")
  }
  mockFiles.push("file")
  rerender(chips())
  expectActiveDraft()
  expect(screen.getByRole("status")).toBeVisible()
  const preview = await screen.findByText("Preview")
  expect(screen.queryByRole("status")).not.toBeInTheDocument()
  expectActiveDraft()
  expect(mockLoad.mock.calls).toEqual([["preview"]])
  mockFiles.pop()
  mockSelections.push("selection")
  rerender(chips())
  expectActiveDraft()
  expect(screen.getByRole("status")).toBeVisible()
  expect(preview).toBeVisible()
  expect(await screen.findByText("Selection")).toBeVisible()
  expectActiveDraft()
  expect(screen.getByText("Preview")).toBe(preview)
  expect(mockLoad.mock.calls).toEqual([["preview"], ["selection"]])
})
