import { render, screen } from "@testing-library/react"
import AgentRunsPage from "./page"

const replace = jest.fn()
let searchParams = new URLSearchParams()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => searchParams,
}))

let lastProps: Record<string, unknown> = {}
jest.mock("@/components/agent-runs/agent-runs-panel", () => ({
  AgentRunsPanel: (props: Record<string, unknown>) => {
    lastProps = props
    return <div data-testid="panel">{props.notice as React.ReactNode}</div>
  },
}))

let mockPaired = false
jest.mock("@/lib/workspace/project-writes", () => ({
  useIsPairedWorkspaceClient: () => mockPaired,
}))
jest.mock("@/components/mobile/run-approvals/run-approvals-card", () => ({
  RunApprovalsCard: ({ linkedId }: { linkedId?: string }) => (
    <div data-testid="run-approvals-card-stub">{linkedId}</div>
  ),
}))

beforeEach(() => {
  mockPaired = false
  replace.mockReset()
  searchParams = new URLSearchParams()
  lastProps = {}
})

describe("AgentRunsPage", () => {
  it("renders the panel inside a Suspense boundary", () => {
    render(<AgentRunsPage />)
    expect(screen.getByTestId("panel")).toBeInTheDocument()
  })

  /** The panel lists what waits; the page only says which agent a link was about. */
  it("is the panel and nothing else, with the linked agent passed on", () => {
    searchParams = new URLSearchParams("fleet=f1")
    const { container } = render(<AgentRunsPage />)
    expect(container.childElementCount).toBe(1)
    expect(container.firstElementChild).toBe(screen.getByTestId("panel"))
    expect(lastProps.highlightedFleetSessionId).toBe("f1")
  })

  it("answers the Host's approvals on a paired device, the tapped one named", () => {
    mockPaired = true
    searchParams = new URLSearchParams("approval=tool:r1")
    render(<AgentRunsPage />)
    expect(screen.getByTestId("run-approvals-card-stub")).toHaveTextContent("tool:r1")
  })

  it("leaves the approvals to the attention list where the runs are local", () => {
    render(<AgentRunsPage />)
    expect(screen.queryByTestId("run-approvals-card-stub")).toBeNull()
  })

  it("passes ?run= / ?kind= / ?status= through to the panel", () => {
    searchParams = new URLSearchParams("run=execution:goal:g1&kind=team&status=failed")
    render(<AgentRunsPage />)
    expect(lastProps.selectedId).toBe("execution:goal:g1")
    expect(lastProps.filterKind).toBe("team")
    expect(lastProps.statusGroup).toBe("failed")
  })

  /**
   * A hand-edited or stale URL must not filter the list down to nothing:
   * an unknown value falls back to "all" rather than being cast through.
   */
  it("falls back to all for a filter value outside the closed set", () => {
    searchParams = new URLSearchParams("kind=scheduled-task&status=succeeded")
    render(<AgentRunsPage />)
    expect(lastProps.filterKind).toBe("all")
    expect(lastProps.statusGroup).toBe("all")
  })

  it("writes ?run= when a run is selected", () => {
    render(<AgentRunsPage />)
    ;(lastProps.onSelect as (id: string | null) => void)("execution:plan:p1")
    expect(replace).toHaveBeenCalledWith(expect.stringContaining("run=execution%3Aplan%3Ap1"))
  })

  it("drops ?kind= when the filter resets to all", () => {
    searchParams = new URLSearchParams("kind=goal")
    render(<AgentRunsPage />)
    ;(lastProps.onFilterKind as (k: string) => void)("all")
    expect(replace).toHaveBeenCalledWith(expect.not.stringContaining("kind="))
  })

  it("drops ?status= when the status filter resets to all", () => {
    searchParams = new URLSearchParams("status=running")
    render(<AgentRunsPage />)
    ;(lastProps.onStatusGroup as (g: string) => void)("all")
    expect(replace).toHaveBeenCalledWith(expect.not.stringContaining("status="))
  })
})
