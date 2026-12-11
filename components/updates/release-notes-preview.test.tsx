/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

const openExternalMock = jest.fn(async (_url: string) => {})
jest.mock("@/lib/tauri/opener", () => ({ openExternal: (url: string) => openExternalMock(url) }))
jest.mock("sonner", () => ({ toast: { error: jest.fn(), success: jest.fn() } }))

import { toast } from "sonner"
import { ReleaseNotesPreview } from "./release-notes-preview"

beforeEach(() => {
  jest.clearAllMocks()
})

describe("<ReleaseNotesPreview /> (A07)", () => {
  it("shows formatted UTC date, collapsible long notes, and deep link", () => {
    const longBody = "Line one.\nLine two.\nLine three.\nLine four.\nLine five full details."
    render(
      <ReleaseNotesPreview
        version="2.0.0"
        notes={longBody}
        releasedAt="2026-12-01T00:00:00Z"
        testIdPrefix="test-notes"
      />
    )
    expect(screen.getByTestId("test-notes-date")).toHaveTextContent("Dec 1, 2026")
    expect(screen.getByTestId("test-notes-body")).not.toHaveTextContent("Line five full details.")

    const toggle = screen.getByTestId("test-notes-toggle")
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByTestId("test-notes-body")).toHaveTextContent("Line five full details.")

    const link = screen.getByTestId("test-notes-details-link")
    expect(link).toHaveAttribute("href", "https://cognia.cn/changelog/v2.0.0")
    fireEvent.click(link)
    expect(openExternalMock).toHaveBeenCalledWith("https://cognia.cn/changelog/v2.0.0")
  })

  it("renders an explicit empty-notes notice and surfaces openExternal failure", async () => {
    openExternalMock.mockRejectedValueOnce(new Error("blocked"))
    render(<ReleaseNotesPreview version="2.0.0" notes={undefined} testIdPrefix="empty-notes" />)
    expect(screen.getByTestId("empty-notes-empty")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("empty-notes-details-link"))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
  })
})
