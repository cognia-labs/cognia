/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("@/lib/updates/release-notes", () => ({
  ...jest.requireActual("@/lib/updates/release-notes"),
  RELEASES: [
    {
      version: "0.1.0",
      date: "2026-05-30",
      highlightKeys: ["foundation", "crossPlatform"],
      highlights: [
        {
          id: "foundation",
          category: "added",
          title: { en: "Initial public foundation release", zh: "首个公开基础版本发布" },
          description: {
            en: "Core workspace and verification baseline.",
            zh: "核心工作空间与发布校验基线。",
          },
        },
      ],
    },
  ],
}))

const openExternalMock = jest.fn(async (_u: string) => {})
jest.mock("@/lib/tauri/opener", () => ({ openExternal: (u: string) => openExternalMock(u) }))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))

import { toast } from "sonner"
import { WhatsNewCard } from "./whats-new-card"
import { CHANGELOG_URL, RELEASES_URL } from "@/lib/constants/external-urls"

beforeEach(() => {
  jest.clearAllMocks()
})

describe("<WhatsNewCard />", () => {
  it("renders the latest release expanded with UTC date, category badge, and highlight description (A01, A03, G17)", () => {
    render(<WhatsNewCard />)
    expect(screen.getByTestId("whatsnew-trigger-0.1.0")).toHaveTextContent("0.1.0")
    expect(screen.getByTestId("whatsnew-trigger-0.1.0")).toHaveTextContent("May 30, 2026")
    expect(screen.getByTestId("whatsnew-category-foundation")).toHaveTextContent("Added")
    expect(screen.getByText("Initial public foundation release")).toBeInTheDocument()
    expect(screen.getByText("Core workspace and verification baseline.")).toBeInTheDocument()
  })

  it("provides native links to the website changelog and GitHub releases and surfaces open errors (A02)", async () => {
    render(<WhatsNewCard />)
    const changelogLink = screen.getByTestId("whatsnew-full-changelog")
    expect(changelogLink).toHaveAttribute("href", CHANGELOG_URL)
    fireEvent.click(changelogLink)
    expect(openExternalMock).toHaveBeenCalledWith(CHANGELOG_URL)

    const releasesLink = screen.getByTestId("whatsnew-view-all")
    expect(releasesLink).toHaveAttribute("href", RELEASES_URL)
    openExternalMock.mockRejectedValueOnce(new Error("opener failed"))
    fireEvent.click(releasesLink)
    expect(openExternalMock).toHaveBeenCalledWith(RELEASES_URL)
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
  })
})
