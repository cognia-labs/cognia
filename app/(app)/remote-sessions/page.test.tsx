import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import RemoteSessionsPage from "./page"

const replace = jest.fn()
let searchParams = new URLSearchParams()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => searchParams,
}))

const mounts: string[] = []
let detailProps: Record<string, unknown> | null = null
jest.mock("@/components/mobile/remote-sessions/remote-session-detail", () => {
  const { useEffect } = jest.requireActual<typeof import("react")>("react")
  return {
    REMOTE_SESSION_TABS: ["transcript", "changes", "tests"],
    RemoteSessionDetail: function RemoteSessionDetail(props: { sessionId: string }) {
      detailProps = props
      const mounted = props.sessionId
      useEffect(() => {
        mounts.push(mounted)
        // Mount only: a session switch must not reuse the view.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])
      return <div data-testid="detail">{props.sessionId}</div>
    },
  }
})
jest.mock("@/components/mobile/remote-sessions/remote-sessions-list", () => ({
  RemoteSessionsList: ({ onSelect }: { onSelect: (id: string) => void }) => (
    <button onClick={() => onSelect("from-list")}>pick</button>
  ),
}))

beforeEach(() => {
  replace.mockReset()
  searchParams = new URLSearchParams()
  mounts.length = 0
  detailProps = null
})

describe("RemoteSessionsPage", () => {
  it("lists the sessions without a link, and opens the picked one plainly", async () => {
    const user = userEvent.setup()
    render(<RemoteSessionsPage />)
    expect(screen.queryByTestId("detail")).not.toBeInTheDocument()

    await user.click(screen.getByText("pick"))
    expect(detailProps).toEqual({ sessionId: "from-list" })

    await user.click(screen.getByTestId("remote-sessions-back"))
    expect(screen.getByText("pick")).toBeInTheDocument()
    expect(replace).not.toHaveBeenCalled()
  })

  it("hands the linked decision, tab and run to the session it names", () => {
    searchParams = new URLSearchParams("session=s-1&decision=req-1&tab=changes&run=exec-1")
    render(<RemoteSessionsPage />)
    expect(detailProps).toEqual({
      sessionId: "s-1",
      decisionId: "req-1",
      linkedTab: "changes",
      executionRunId: "exec-1",
    })
  })

  it("ignores a tab it does not have", () => {
    searchParams = new URLSearchParams("session=s-1&tab=settings")
    render(<RemoteSessionsPage />)
    expect(detailProps?.linkedTab).toBeUndefined()
  })

  it("follows a second tap while already open, into a view of its own", () => {
    searchParams = new URLSearchParams("session=s-1&decision=req-1")
    const view = render(<RemoteSessionsPage />)

    searchParams = new URLSearchParams("session=s-1&decision=req-2")
    view.rerender(<RemoteSessionsPage />)
    expect(detailProps?.decisionId).toBe("req-2")
    expect(mounts).toEqual(["s-1"])

    searchParams = new URLSearchParams("session=s-2&decision=req-3")
    view.rerender(<RemoteSessionsPage />)
    expect(screen.getByTestId("detail")).toHaveTextContent("s-2")
    expect(mounts).toEqual(["s-1", "s-2"])
  })

  it("Back clears the link, so the same notification opens it again", async () => {
    const user = userEvent.setup()
    searchParams = new URLSearchParams("session=s-1&decision=req-1")
    const view = render(<RemoteSessionsPage />)

    await user.click(screen.getByTestId("remote-sessions-back"))
    expect(replace).toHaveBeenCalledWith("/remote-sessions", { scroll: false })
    expect(screen.queryByTestId("detail")).not.toBeInTheDocument()

    searchParams = new URLSearchParams()
    view.rerender(<RemoteSessionsPage />)
    expect(screen.queryByTestId("detail")).not.toBeInTheDocument()

    searchParams = new URLSearchParams("session=s-1&decision=req-1")
    view.rerender(<RemoteSessionsPage />)
    expect(detailProps?.decisionId).toBe("req-1")
  })
})
