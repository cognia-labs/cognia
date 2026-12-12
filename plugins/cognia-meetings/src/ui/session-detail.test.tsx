/**
 * @jest-environment jsdom
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("@cognia/plugin-ui", () =>
  jest
    .requireActual<{ pluginUiWithLiveQuery: () => Record<string, unknown> }>("./ui.test-helpers")
    .pluginUiWithLiveQuery()
)

import { setActiveMeetingState } from "../active"
import { createFakeMeetingHost } from "../meeting.test-helpers"
import { MeetingRuntime } from "../runtime"
import { SessionDetail } from "./session-detail"
import { en, registerMeetingsI18n, unregisterMeetingsI18n } from "./ui.test-helpers"

const scrollIntoView = jest.fn()

beforeAll(() => {
  registerMeetingsI18n()
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: scrollIntoView,
  })
})
afterAll(unregisterMeetingsI18n)
afterEach(() => {
  setActiveMeetingState(null, null)
  cleanup()
})

describe("SessionDetail", () => {
  it("opens the transcript at a new segment asked for while it is shown", async () => {
    const user = userEvent.setup()
    const host = createFakeMeetingHost()
    const runtime = new MeetingRuntime(host.ctx)
    const { session } = await runtime.importTranscriptSession({
      title: "Architecture Review",
      provider: "zoom",
      rawText: "Alice: We adopt container queries.\nBob: I add the Dexie regression test.",
    })
    const segments = await runtime.listSegments(session.id)
    setActiveMeetingState(host.ctx, runtime)

    const view = render(<SessionDetail runtime={runtime} session={session} onBack={() => {}} />)
    const transcriptTab = () => screen.getByRole("tab", { name: new RegExp(en("tabs.transcript")) })
    expect(await screen.findByText(/container queries/)).toBeInTheDocument()

    await user.click(screen.getByRole("tab", { name: en("tabs.ask") }))
    expect(transcriptTab()).toHaveAttribute("aria-selected", "false")
    scrollIntoView.mockClear()

    view.rerender(
      <SessionDetail
        runtime={runtime}
        session={session}
        initialHighlightedSegmentId={segments[1]!.id}
        onBack={() => {}}
      />
    )
    expect(transcriptTab()).toHaveAttribute("aria-selected", "true")
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1))

    await runtime.dispose()
  })
})
