import { render, screen } from "@testing-library/react"
import {
  TranscriptSessionProvider,
  useMessageSessionId,
  useTranscriptSessionId,
} from "./transcript-session-context"
import { useChatStore } from "@/stores/chat"

function Probe() {
  return <span data-testid="probe">{useTranscriptSessionId() ?? "none"}</span>
}

describe("TranscriptSessionProvider", () => {
  it("is null outside a transcript", () => {
    render(<Probe />)
    expect(screen.getByTestId("probe")).toHaveTextContent("none")
  })

  it("gives the nearest transcript's session, inner lists winning", () => {
    render(
      <TranscriptSessionProvider sessionId="outer">
        <TranscriptSessionProvider sessionId="pane">
          <Probe />
        </TranscriptSessionProvider>
      </TranscriptSessionProvider>
    )
    expect(screen.getByTestId("probe")).toHaveTextContent("pane")
  })

  it("treats a missing session as none", () => {
    render(
      <TranscriptSessionProvider sessionId={undefined}>
        <Probe />
      </TranscriptSessionProvider>
    )
    expect(screen.getByTestId("probe")).toHaveTextContent("none")
  })
})

describe("useMessageSessionId", () => {
  function RowProbe({ message }: { message: unknown }) {
    return <span data-testid="row">{useMessageSessionId(message) ?? "none"}</span>
  }
  const shown = (message: unknown, transcript?: string) => {
    const row = <RowProbe message={message} />
    const view = render(
      transcript ? (
        <TranscriptSessionProvider sessionId={transcript}>{row}</TranscriptSessionProvider>
      ) : (
        row
      )
    )
    const text = screen.getByTestId("row").textContent
    view.unmount()
    return text
  }

  it("gives a live row its pane's conversation, never the focused one", () => {
    useChatStore.setState({ activeSessionId: "focused" })
    expect(shown({ id: "live" }, "pane")).toBe("pane")
    expect(shown({ id: "stored", metadata: { sessionId: "own" } }, "pane")).toBe("own")
  })

  it("uses the focused conversation only outside any transcript", () => {
    useChatStore.setState({ activeSessionId: "focused" })
    expect(shown({ id: "live" })).toBe("focused")
    useChatStore.setState({ activeSessionId: null })
    expect(shown({ id: "live" })).toBe("none")
  })
})
