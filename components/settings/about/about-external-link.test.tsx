/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

const openExternalMock = jest.fn<Promise<void>, [string]>(async () => {})
jest.mock("@/lib/tauri/opener", () => ({
  openExternal: (url: string) => openExternalMock(url),
}))

jest.mock("sonner", () => ({
  toast: { error: jest.fn() },
}))

import { toast } from "sonner"
import { AboutExternalLink } from "./about-external-link"

beforeEach(() => {
  jest.clearAllMocks()
  openExternalMock.mockResolvedValue(undefined)
})

describe("<AboutExternalLink />", () => {
  it("renders a real semantic anchor and routes clicks through openExternal", () => {
    render(
      <AboutExternalLink href="https://docs.cognia.app" data-testid="ext">
        Docs
      </AboutExternalLink>
    )
    const link = screen.getByTestId("ext")
    expect(link.tagName).toBe("A")
    expect(link).toHaveAttribute("href", "https://docs.cognia.app")
    expect(link).toHaveAttribute("target", "_blank")
    fireEvent.click(link)
    expect(openExternalMock).toHaveBeenCalledWith("https://docs.cognia.app")
  })

  it("surfaces openExternal failures via toast instead of unhandled rejection", async () => {
    openExternalMock.mockRejectedValueOnce(new Error("blocked"))
    render(
      <AboutExternalLink href="https://docs.cognia.app" data-testid="ext">
        Docs
      </AboutExternalLink>
    )
    fireEvent.click(screen.getByTestId("ext"))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
  })

  it("preserves native modified clicks (Cmd/Ctrl-click) on web", () => {
    render(
      <AboutExternalLink href="https://docs.cognia.app" data-testid="ext">
        Docs
      </AboutExternalLink>
    )
    fireEvent.click(screen.getByTestId("ext"), { ctrlKey: true })
    expect(openExternalMock).not.toHaveBeenCalled()
  })
})
