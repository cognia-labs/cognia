/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"
import zhCollaboration from "@/i18n/messages/zh-CN/chatCollaboration.json"
import { SharedAttachmentUnavailableRow } from "./shared-attachment-unavailable-row"

// The suite-wide next-intl mock resolves keys against the English bundle.
describe("SharedAttachmentUnavailableRow", () => {
  it("names the attachment and says why it cannot be opened", () => {
    render(<SharedAttachmentUnavailableRow filename="notes.txt" />)
    const note = screen.getByRole("note")
    expect(note).toHaveTextContent("notes.txt is unavailable.")
    expect(note).toHaveTextContent("never reached the shared conversation, or it was deleted")
    expect(note).toHaveAttribute("data-inert", "shared-attachment-unavailable")
  })

  it("is inert: nothing to click", () => {
    render(<SharedAttachmentUnavailableRow filename="notes.txt" />)
    expect(screen.queryByRole("button")).toBeNull()
    expect(screen.queryByRole("link")).toBeNull()
  })

  it("falls back to a generic label without a name", () => {
    render(<SharedAttachmentUnavailableRow />)
    expect(screen.getByRole("note")).toHaveTextContent("Attachment unavailable.")
  })

  it("has every string in Chinese too", () => {
    for (const key of [
      "sharedAttachmentUnavailable",
      "sharedAttachmentUnavailableNamed",
      "sharedAttachmentUnavailableDetail",
    ] as const) {
      expect(zhCollaboration[key]).toEqual(expect.any(String))
    }
    expect(zhCollaboration.sharedAttachmentUnavailableNamed).toContain("{name}")
  })
})
