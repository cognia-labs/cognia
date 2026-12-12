/**
 * @jest-environment jsdom
 */
import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createFakeMeetingHost } from "../meeting.test-helpers"
import { MeetingRuntime } from "../runtime"
import { AskPanel } from "./ask-panel"
import { en, registerMeetingsI18n, unregisterMeetingsI18n } from "./ui.test-helpers"

beforeAll(registerMeetingsI18n)
afterAll(unregisterMeetingsI18n)
afterEach(cleanup)

describe("AskPanel", () => {
  it("starts another session with an empty history and keeps the draft question", async () => {
    const user = userEvent.setup()
    const host = createFakeMeetingHost()
    const runtime = new MeetingRuntime(host.ctx)
    const first = await runtime.importTranscriptSession({
      title: "Launch Sync",
      provider: "zoom",
      rawText: "Alice: Launch moves to Friday.",
    })
    const second = await runtime.importTranscriptSession({
      title: "Hiring Sync",
      provider: "zoom",
      rawText: "Bob: Two offers went out.",
    })
    host.aiChatMock.mockImplementationOnce(async function* () {
      yield { content: "The launch moves to Friday.", finishReason: "stop" as const }
    })

    const view = render(
      <AskPanel runtime={runtime} session={first.session} onJumpToSegment={() => {}} />
    )
    const input = screen.getByLabelText(en("ask.placeholder"))
    await user.type(input, "When is the launch?{Enter}")
    expect(await screen.findByText("The launch moves to Friday.")).toBeInTheDocument()

    await user.type(input, "Who got offers?")
    view.rerender(
      <AskPanel runtime={runtime} session={second.session} onJumpToSegment={() => {}} />
    )
    expect(screen.queryByText("The launch moves to Friday.")).not.toBeInTheDocument()
    expect(input).toHaveValue("Who got offers?")

    await runtime.dispose()
  })
})
