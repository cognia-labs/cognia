/**
 * @jest-environment jsdom
 */
import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createFakeMeetingHost } from "../meeting.test-helpers"
import { MeetingRuntime } from "../runtime"
import type { MeetingSession, TranscriptSegment } from "../types"
import { TranscriptPanel } from "./transcript-panel"
import { en, registerMeetingsI18n, unregisterMeetingsI18n } from "./ui.test-helpers"

let runtime: MeetingRuntime
let session: MeetingSession
let segments: TranscriptSegment[]
const scrollIntoView = jest.fn()

beforeAll(async () => {
  registerMeetingsI18n()
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: scrollIntoView,
  })
  runtime = new MeetingRuntime(createFakeMeetingHost().ctx)
  const imported = await runtime.importTranscriptSession({
    title: "Architecture Review",
    provider: "zoom",
    rawText: "Alice: We adopt container queries.\nBob: I add the Dexie regression test.",
  })
  session = imported.session
  segments = await runtime.listSegments(session.id)
})

afterAll(async () => {
  await runtime.dispose()
  unregisterMeetingsI18n()
})

beforeEach(() => scrollIntoView.mockClear())
afterEach(cleanup)

const shown = (segment: TranscriptSegment) => document.getElementById(segment.id) !== null

describe("TranscriptPanel jump requests (P1-5)", () => {
  it("clears the filter hiding a jumped-to segment, scrolls to it once, and keeps later typing", async () => {
    const user = userEvent.setup()
    const [alice, bob] = [segments[0]!, segments[1]!]
    const view = render(<TranscriptPanel session={session} segments={segments} />)
    const search = screen.getByLabelText(en("transcript.searchPlaceholder"))

    await user.type(search, "Dexie")
    expect(shown(alice)).toBe(false)
    expect(shown(bob)).toBe(true)

    view.rerender(
      <TranscriptPanel
        session={session}
        segments={segments}
        highlightedSegmentId={alice.id}
        highlightSeq={1}
      />
    )
    expect(search).toHaveValue("")
    expect(shown(alice)).toBe(true)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)

    // The request is spent: filtering again is the person's choice.
    await user.type(search, "Dexie")
    expect(search).toHaveValue("Dexie")
    expect(shown(alice)).toBe(false)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)

    // The same segment asked for again is a new request.
    view.rerender(
      <TranscriptPanel
        session={session}
        segments={segments}
        highlightedSegmentId={alice.id}
        highlightSeq={2}
      />
    )
    expect(search).toHaveValue("")
    expect(scrollIntoView).toHaveBeenCalledTimes(2)
  })

  it("reveals a jumped-to segment once it loads", async () => {
    const user = userEvent.setup()
    const [alice, bob] = [segments[0]!, segments[1]!]
    const view = render(
      <TranscriptPanel
        session={session}
        segments={[alice]}
        highlightedSegmentId={bob.id}
        highlightSeq={1}
      />
    )
    const search = screen.getByLabelText(en("transcript.searchPlaceholder"))
    await user.type(search, "container")
    expect(scrollIntoView).not.toHaveBeenCalled()

    view.rerender(
      <TranscriptPanel
        session={session}
        segments={segments}
        highlightedSegmentId={bob.id}
        highlightSeq={1}
      />
    )
    expect(search).toHaveValue("")
    expect(shown(bob)).toBe(true)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
  })
})
