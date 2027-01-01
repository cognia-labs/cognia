/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"
import zhCollaboration from "@/i18n/messages/zh-CN/chatCollaboration.json"
import { SharedAttachmentPendingRow } from "./shared-attachment-pending-row"

// The suite-wide next-intl mock resolves keys against the English bundle.
describe("SharedAttachmentPendingRow", () => {
  it("names the attachment that is still being fetched, with nothing to press", () => {
    render(<SharedAttachmentPendingRow filename="notes.txt" />)
    const note = screen.getByRole("note")
    expect(note).toHaveTextContent("notes.txt has not arrived yet.")
    expect(note).toHaveAttribute("data-inert", "shared-attachment-pending")
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("falls back to a generic label without a name", () => {
    render(<SharedAttachmentPendingRow />)
    expect(screen.getByRole("note")).toHaveTextContent("An attachment has not arrived yet.")
  })

  it("has every string in Chinese too", () => {
    expect(zhCollaboration.sharedAttachmentPending).toEqual(expect.any(String))
    expect(zhCollaboration.sharedAttachmentPendingNamed).toContain("{name}")
  })
})
