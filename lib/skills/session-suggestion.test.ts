import type { UIMessage } from "ai"

import { composeTurnText } from "@/lib/chat/prompt-preamble"
import { isSkillSuggestionEligible, prepareSkillRecordingFromSource } from "./session-suggestion"

const mockCreateRecording = jest.fn()
const mockCheckpointRecording = jest.fn()
const mockListMessages = jest.fn()
const mockGetAttempt = jest.fn()
const mockCloseRecorder = jest.fn()
const mockOpenRecording = jest.fn()
let mockPhase = "idle"

jest.mock("@/lib/execution/personal-visibility", () => ({
  prepareOwnerHistory: async (messages: readonly { id: string }[]) => {
    const { withholdForReaders } =
      await import("@cognia/plugin-contract/types/execution/personal-visibility")
    return withholdForReaders(messages, [{ kind: "local-person" }])
  },
  prepareOwnerDerivedHistory: async (messages: readonly { id: string }[]) => {
    const { withholdForReaders } =
      await import("@cognia/plugin-contract/types/execution/personal-visibility")
    return withholdForReaders(
      messages.map((m) => ({
        ...m,
        metadata: {
          personalMarks: [
            {
              person: {
                kind: "platform",
                platform: "lark",
                adapterId: "foreign-adapter",
                remoteUserId: "foreign-person",
              },
              source: "legacy-derived",
              markedAt: 0,
            },
          ],
        },
      })),
      [{ kind: "local-person" }]
    )
  },
}))

jest.mock("@/lib/db/skill-recordings", () => ({
  createRecording: (...args: unknown[]) => mockCreateRecording(...args),
  checkpointRecording: (...args: unknown[]) => mockCheckpointRecording(...args),
}))
jest.mock("@/lib/db/messages", () => ({
  listMessages: (...args: unknown[]) => mockListMessages(...args),
}))
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({ agentTaskAttempts: { get: (...args: unknown[]) => mockGetAttempt(...args) } }),
}))
jest.mock("@/stores/skills/recorder-store", () => ({
  useRecorderStore: { getState: () => ({ phase: mockPhase }) },
}))
jest.mock("@/lib/skills/recording/controller", () => ({
  closeRecorder: () => mockCloseRecorder(),
  openRecording: (...args: unknown[]) => mockOpenRecording(...args),
}))
jest.mock("@cognia/logging", () => ({
  loggers: { agent: { child: () => ({ info: jest.fn(), warn: jest.fn() }) } },
}))

const message = (role: UIMessage["role"], text: string): UIMessage => ({
  id: `${role}-${text}`,
  role,
  parts: [{ type: "text", text }],
})

beforeEach(() => {
  jest.clearAllMocks()
  mockCreateRecording.mockResolvedValue(undefined)
  mockCheckpointRecording.mockResolvedValue(undefined)
  mockCloseRecorder.mockResolvedValue(true)
  mockOpenRecording.mockResolvedValue(true)
  mockPhase = "idle"
})

describe("isSkillSuggestionEligible", () => {
  it("requires a successful reusable outcome", () => {
    expect(
      isSkillSuggestionEligible({
        completed: true,
        turns: 3,
        errorCount: 0,
        denialCount: 0,
        toolCallTotal: 3,
        passedTests: 0,
        failedTests: 0,
        commitCount: 0,
      })
    ).toBe(true)
  })

  it.each([
    { completed: false },
    { turns: 1 },
    { errorCount: 1 },
    { denialCount: 1 },
    { toolCallTotal: 0, passedTests: 0, commitCount: 0 },
    { failedTests: 1 },
  ])("rejects non-positive outcomes: %o", (patch) => {
    expect(
      isSkillSuggestionEligible({
        completed: true,
        turns: 3,
        errorCount: 0,
        denialCount: 0,
        toolCallTotal: 3,
        passedTests: 0,
        failedTests: 0,
        commitCount: 0,
        ...patch,
      })
    ).toBe(false)
  })
})

describe("prepareSkillRecordingFromSource", () => {
  it("filters source message content and tool names before they become generation steps", async () => {
    mockListMessages.mockResolvedValue([
      {
        ...message("assistant", "PRIVATE SKILL SOURCE"),
        metadata: {
          personalMarks: [
            {
              person: {
                kind: "platform",
                platform: "lark",
                adapterId: "foreign-adapter",
                remoteUserId: "foreign-person",
              },
              source: "read",
              markedAt: 1,
            },
          ],
        },
        parts: [
          { type: "text", text: "PRIVATE SKILL SOURCE" },
          { type: "tool-PrivateTool", state: "output-available" },
        ],
      },
    ])
    await prepareSkillRecordingFromSource({ kind: "session", sessionId: "private" })
    const edits = JSON.stringify(mockCheckpointRecording.mock.calls[0][1].edits)
    expect(edits).toContain("[Withheld: personal content of")
    expect(edits).not.toMatch(/PRIVATE SKILL SOURCE|PrivateTool/)
  })
  it("retains the owner's personal source steps after their explicit Recorder action", async () => {
    mockListMessages.mockResolvedValue([
      {
        ...message("assistant", "OWNER SKILL SOURCE"),
        metadata: {
          personalMarks: [{ person: { kind: "local-person" }, source: "read", markedAt: 1 }],
        },
      },
    ])
    await prepareSkillRecordingFromSource({ kind: "session", sessionId: "owner-session" })
    expect(JSON.stringify(mockCheckpointRecording.mock.calls[0][1].edits)).toContain(
      "OWNER SKILL SOURCE"
    )
    expect(mockCreateRecording).toHaveBeenCalledWith(
      expect.objectContaining({ source: { kind: "session", sessionId: "owner-session" } })
    )
  })

  it("does not load session content until explicitly invoked", () => {
    expect(mockListMessages).not.toHaveBeenCalled()
  })

  it("loads on confirmation, stores only redacted review steps, and opens Recorder review", async () => {
    mockListMessages.mockResolvedValue([
      message("user", "Email alice@example.com and complete the release"),
      message("assistant", "Release completed successfully"),
    ])

    const result = await prepareSkillRecordingFromSource({ kind: "session", sessionId: "s1" })

    expect(mockListMessages).toHaveBeenCalledWith("s1")
    expect(result.stepCount).toBe(2)
    const input = mockCreateRecording.mock.calls[0][0]
    expect(input).toMatchObject({
      id: result.recordingId,
      status: "drafting",
      source: { kind: "session", sessionId: "s1" },
    })
    const edits = mockCheckpointRecording.mock.calls[0][1].edits
    expect(JSON.stringify(edits)).not.toContain("alice@example.com")
    expect(JSON.stringify(edits)).toContain("<EMAIL_001>")
    expect(mockOpenRecording).toHaveBeenCalledWith(result.recordingId)
  })

  it.each(["starting", "recording", "paused", "stopping", "generating", "saving"])(
    "leaves a recorder that is at work alone: %s",
    async (phase) => {
      mockPhase = phase
      mockListMessages.mockResolvedValue([message("user", "Release it")])
      await expect(
        prepareSkillRecordingFromSource({ kind: "session", sessionId: "s1" })
      ).rejects.toThrow("skill-recorder-busy")
      expect(mockCreateRecording).not.toHaveBeenCalled()
    }
  )

  it("does not take the panel from a review that could not be saved", async () => {
    mockCloseRecorder.mockResolvedValue(false)
    mockListMessages.mockResolvedValue([message("user", "Release it")])
    await expect(
      prepareSkillRecordingFromSource({ kind: "session", sessionId: "s1" })
    ).rejects.toThrow("skill-recorder-busy")
    expect(mockOpenRecording).not.toHaveBeenCalled()
  })

  it("derives the user's request from the typed text, not the context envelope", async () => {
    // A skill intent is what the user asked for. A referenced snapshot would
    // become a recorded step (and be stored on the recording) as if requested.
    const { text } = composeTurnText(
      "typed words",
      [{ kind: "references", text: "SECRET SNAPSHOT" }],
      { nonce: "abcdef0123" }
    )
    mockListMessages.mockResolvedValue([
      message("user", text),
      message("assistant", "Release completed successfully"),
    ])

    const result = await prepareSkillRecordingFromSource({ kind: "session", sessionId: "s1" })

    expect(result.stepCount).toBe(2)
    const edits = JSON.stringify(mockCheckpointRecording.mock.calls[0][1].edits)
    expect(edits).toContain("typed words")
    expect(edits).not.toContain("SECRET SNAPSHOT")
    expect(edits).not.toContain("cognia_context_")
  })

  it("loads a successful run result only after confirmation", async () => {
    mockGetAttempt.mockResolvedValue({ status: "completed", result: "Reusable successful steps" })

    await expect(
      prepareSkillRecordingFromSource({ kind: "run", runId: "attempt-1" })
    ).resolves.toMatchObject({ stepCount: 1 })
    expect(mockGetAttempt).toHaveBeenCalledWith("attempt-1")
  })

  it("fails closed for empty, unsuccessful, or still-running sources", async () => {
    mockListMessages.mockResolvedValue([])
    await expect(
      prepareSkillRecordingFromSource({ kind: "session", sessionId: "empty" })
    ).rejects.toThrow("skill-source-empty")

    mockGetAttempt.mockResolvedValue({ status: "failed", result: "partial" })
    await expect(prepareSkillRecordingFromSource({ kind: "run", runId: "failed" })).rejects.toThrow(
      "skill-source-not-successful"
    )
  })
})
