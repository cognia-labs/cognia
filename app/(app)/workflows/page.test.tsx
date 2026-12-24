/**
 * @jest-environment jsdom
 *
 * The page is a 6-line shell that delegates to either the desktop or mobile
 * workflow library based on viewport. We mock both bodies + `useIsMobile` so
 * the test stays at the route layer, verifying the wallpaper-scope marker
 * (`data-bg-target="canvas"`) on the desktop wrapper.
 */

jest.mock("@/components/workflow/library/workflow-library", () => ({
  WorkflowLibrary: () => <div data-testid="workflow-library-stub" />,
}))

jest.mock("@/components/mobile/workflow/workflow-list-route", () => ({
  WorkflowListRoute: () => <div data-testid="workflow-list-mobile-stub" />,
}))

jest.mock("@/components/mobile/workflow/pending-human-input-card", () => ({
  PendingHumanInputCard: ({ linkedId }: { linkedId?: string }) => (
    <div data-testid="form-stub">{linkedId}</div>
  ),
}))

let mockSearch = ""
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mockSearch),
}))

let mockIsMobile = false
jest.mock("@/hooks/ui/use-mobile", () => ({
  useIsMobile: () => mockIsMobile,
}))

import { render, screen } from "@testing-library/react"
import WorkflowsLibraryPage from "./page"

describe("WorkflowsLibraryPage", () => {
  it("renders the desktop library inside a canvas-scoped wrapper", () => {
    mockIsMobile = false
    const { container } = render(<WorkflowsLibraryPage />)
    expect(screen.getByTestId("workflow-library-stub")).toBeInTheDocument()
    const wrapper = container.querySelector("[data-bg-target='canvas']")
    expect(wrapper).not.toBeNull()
    expect(wrapper?.className).toContain("h-full")
  })

  it("shows the form a link named above the library, where the phone's list is not shown", () => {
    mockIsMobile = false
    const { unmount } = render(<WorkflowsLibraryPage />)
    expect(screen.queryByTestId("form-stub")).not.toBeInTheDocument()
    unmount()
    mockSearch = "form=f1"
    render(<WorkflowsLibraryPage />)
    expect(screen.getByTestId("form-stub")).toHaveTextContent("f1")
    expect(screen.getByTestId("workflow-library-stub")).toBeInTheDocument()
    mockSearch = ""
  })

  it("renders the mobile list directly on mobile (no canvas wrapper)", () => {
    mockIsMobile = true
    const { container } = render(<WorkflowsLibraryPage />)
    expect(screen.getByTestId("workflow-list-mobile-stub")).toBeInTheDocument()
    expect(container.querySelector("[data-bg-target='canvas']")).toBeNull()
  })
})
