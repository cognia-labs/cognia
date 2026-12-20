/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"

const openExternalMock = jest.fn(async (_u: string) => {})
jest.mock("@/lib/tauri/opener", () => ({ openExternal: (u: string) => openExternalMock(u) }))

const requestReportProblemMock = jest.fn()
jest.mock("@/stores/ui/ui-store", () => ({
  useUIStore: (
    selector: (s: { requestReportProblem: typeof requestReportProblemMock }) => unknown
  ) => selector({ requestReportProblem: requestReportProblemMock }),
}))

import { ResourcesCard } from "./resources-card"
import { DOCS_URL, GITHUB_URL, STATUS_PAGE_URL } from "@/lib/constants/external-urls"

beforeEach(() => {
  jest.clearAllMocks()
})

describe("<ResourcesCard />", () => {
  it("renders all 6 balanced resource tiles including service status (G13)", () => {
    render(<ResourcesCard />)
    for (const key of ["docs", "issues", "status", "releases", "repo", "community"]) {
      expect(screen.getByTestId(`resource-${key}`)).toBeInTheDocument()
    }
  })

  it("opens semantic external links and triggers in-app ReportProblemDialog for issues (G10, G14)", () => {
    render(<ResourcesCard />)
    const docs = screen.getByTestId("resource-docs")
    expect(docs.tagName).toBe("A")
    expect(docs).toHaveAttribute("href", DOCS_URL)
    fireEvent.click(docs)
    expect(openExternalMock).toHaveBeenCalledWith(DOCS_URL)

    const status = screen.getByTestId("resource-status")
    expect(status.tagName).toBe("A")
    expect(status).toHaveAttribute("href", STATUS_PAGE_URL)
    fireEvent.click(status)
    expect(openExternalMock).toHaveBeenCalledWith(STATUS_PAGE_URL)

    fireEvent.click(screen.getByTestId("resource-repo"))
    expect(openExternalMock).toHaveBeenCalledWith(GITHUB_URL)

    fireEvent.click(screen.getByTestId("resource-issues"))
    expect(requestReportProblemMock).toHaveBeenCalledWith({ surface: "about" })
  })
})
