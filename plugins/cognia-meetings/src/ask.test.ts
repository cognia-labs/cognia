import { askAboutMeeting, extractStructuredActionItems, recipeQuestionText } from "./ask"
import { createFakeMeetingHost } from "./meeting.test-helpers"
import { MeetingError, type MeetingSession, type TranscriptSegment } from "./types"

function sampleSession(overrides: Partial<MeetingSession> = {}): MeetingSession {
  return {
    id: "mtg_ask_1",
    schemaVersion: 1,
    requestId: "req_ask",
    mode: "participant-bot",
    provider: "feishu",
    ref: { provider: "feishu", topic: "Launch Sync" },
    connectionRef: "conn_1",
    attendance: "joined",
    capture: "live",
    artifact: "none",
    personalEvidence: "none",
    controlRevision: 1,
    contentRevision: 1,
    generation: 1,
    deadlineAt: 9_999_999_999,
    notes: "Key goal: lock Q4 date",
    coverage: {
      segmentCount: 2,
      unknownSpeakerCount: 0,
      rawBytes: 256,
      gaps: [],
      sharedDocuments: [],
    },
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

const sampleSegments: TranscriptSegment[] = [
  {
    id: "seg_aaaa1111",
    sessionId: "mtg_ask_1",
    sourceEventId: "ev_1",
    sourceItemKey: "k1",
    speakerId: "ou_alice",
    displayName: "Alice",
    startTimeMs: 1_700_000_000_000,
    text: "Early topic: budget review.",
    finality: "final",
    receivedAt: 1_700_000_000_000,
  },
  {
    id: "seg_bbbb2222",
    sessionId: "mtg_ask_1",
    sourceEventId: "ev_2",
    sourceItemKey: "k2",
    speakerId: "ou_bob",
    displayName: "Bob",
    startTimeMs: 1_700_000_600_000, // +10 minutes later
    text: "Bob will ship the release checklist by Friday.",
    finality: "final",
    receivedAt: 1_700_000_600_000,
  },
]

describe("askAboutMeeting & extractStructuredActionItems", () => {
  it("streams deltas, enforces 5m Catch-Me-Up window, wraps untrusted content, and extracts inline citations", async () => {
    const host = createFakeMeetingHost()
    host.aiChatMock.mockImplementationOnce(async function* (messages: Array<{ content: string }>) {
      // Catch-Me-Up 5m window should include Bob (+10m) and exclude Alice (0m).
      const userPrompt = messages[1]!.content
      expect(userPrompt).toContain("seg_bbbb2222")
      expect(userPrompt).not.toContain("seg_aaaa1111")
      expect(userPrompt).toContain("Key goal: lock Q4 date")
      yield { content: "Bob owns ", finishReason: undefined }
      yield { content: "the checklist [seg_bbbb2222].", finishReason: "stop" }
    })

    const deltas: string[] = []
    const ans = await askAboutMeeting({
      ctx: host.ctx,
      session: sampleSession(),
      segments: sampleSegments,
      question: recipeQuestionText("catch-up", "en"),
      locale: "en",
      recentWindowMs: 5 * 60 * 1000,
      onDelta: (d) => deltas.push(d),
      now: () => 5_000,
    })

    expect(deltas).toEqual(["Bob owns ", "Bob owns the checklist [seg_bbbb2222]."])
    expect(ans.answer).toBe("Bob owns the checklist [seg_bbbb2222].")
    expect(ans.citations).toHaveLength(1)
    expect(ans.citations[0]!.segmentId).toBe("seg_bbbb2222")
    expect(ans.answeredAt).toBe(5_000)
  })

  it("refuses empty questions or sessions with neither segments nor notes", async () => {
    const host = createFakeMeetingHost()
    await expect(
      askAboutMeeting({
        ctx: host.ctx,
        session: sampleSession({ notes: undefined }),
        segments: [],
        question: "What happened?",
      })
    ).rejects.toThrow(MeetingError)

    await expect(
      askAboutMeeting({
        ctx: host.ctx,
        session: sampleSession(),
        segments: sampleSegments,
        question: "   ",
      })
    ).rejects.toMatchObject({ code: "invalid-target" })
  })

  it("extracts structured action items from fenced JSON and drops fabricated segment IDs", async () => {
    const host = createFakeMeetingHost()
    host.aiChatMock.mockImplementationOnce(async function* () {
      yield {
        content: `\`\`\`json
[
  {"text": "Ship release checklist", "owner": "Bob", "dueDate": "Friday", "sourceSegmentId": "seg_bbbb2222"},
  {"text": "Verify metrics", "sourceSegmentId": "seg_fake_hallucinated"}
]
\`\`\``,
        finishReason: "stop",
      }
    })

    const items = await extractStructuredActionItems({
      ctx: host.ctx,
      session: sampleSession(),
      segments: sampleSegments,
      locale: "en",
      now: () => 9_000,
    })

    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      text: "Ship release checklist",
      owner: "Bob",
      dueDate: "Friday",
      done: false,
      sourceSegmentId: "seg_bbbb2222",
    })
    expect(items[1]).toMatchObject({
      text: "Verify metrics",
      done: false,
      sourceSegmentId: undefined,
    })
  })
})
