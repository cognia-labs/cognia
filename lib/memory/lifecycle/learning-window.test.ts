import {
  firstUnread,
  learningTranscript,
  learningWindow,
  positionBefore,
  type LearningMessage,
} from "./learning-window"

/** "u1 a1 u2" → messages sent one second apart. */
const conversation = (spec: string): LearningMessage[] =>
  spec.split(" ").map((id, index) => ({
    id,
    role: id.startsWith("u") ? "user" : "assistant",
    createdAt: (index + 1) * 1_000,
  }))

const at = (transcript: readonly LearningMessage[], id: string) => {
  const message = transcript.find((entry) => entry.id === id)!
  return { lastMessageId: id, lastMessageAt: message.createdAt }
}

const read = (...args: Parameters<typeof learningWindow<LearningMessage>>) => {
  const window = learningWindow(...args)
  if (!window.ok) return window.code
  return window.exchanges.map(({ context, messages }) =>
    [context, messages].map((list) => list.map(({ id }) => id).join(" ")).join(" | ")
  )
}

describe("learningWindow", () => {
  it("reads only what follows the position, one exchange at a time", () => {
    const transcript = conversation("u1 a1 u2 a2 u3 a3")
    expect(read(transcript, at(transcript, "a1"))).toEqual(["u1 a1 | u2 a2", "u2 a2 | u3 a3"])
    expect(read(transcript, at(transcript, "a3"))).toEqual([])
  })

  it("starts with the last exchange when there is no position", () => {
    expect(read(conversation("u1 a1 u2 u3 a3 a4"), undefined)).toEqual(["u1 a1 | u2 u3 a3 a4"])
  })

  it("keeps messages sent before the reply in the exchange that answers them", () => {
    const transcript = conversation("u1 a1 u2 u3 a3 u4 a4")
    expect(read(transcript, at(transcript, "a1"))).toEqual(["u1 a1 | u2 u3 a3", "u3 a3 | u4 a4"])
  })

  it("stops at the last finished reply", () => {
    const transcript = conversation("u1 a1 u2 a2 u3 a3")
    transcript[5]!.parts = [{ type: "tool-Bash", state: "input-available" }]
    expect(read(transcript, at(transcript, "a1"))).toEqual(["u1 a1 | u2 a2"])
    expect(read(transcript.slice(0, 3), at(transcript, "a1"))).toEqual([])
  })

  it("leaves the turn now running to the job its end will queue", () => {
    const transcript = conversation("u1 a1 u2 a2 u3 a3")
    const startedAt = transcript[4]!.createdAt + 1
    expect(read(transcript, at(transcript, "a1"), { before: startedAt })).toEqual(["u1 a1 | u2 a2"])
  })

  it("ends at the message it is given, and says so when that one is gone", () => {
    const transcript = conversation("u1 a1 u2 a2 u3 a3")
    expect(read(transcript, at(transcript, "a1"), { messageId: "a2" })).toEqual(["u1 a1 | u2 a2"])
    expect(read(transcript, at(transcript, "a1"), { messageId: "gone" })).toBe("source_missing")
  })

  describe("when the handled message is gone", () => {
    const before = conversation("u1 a1 u2 a2")
    const position = at(before, "a2")
    const later = (id: string): LearningMessage => ({
      id,
      role: id.startsWith("u") ? "user" : "assistant",
      createdAt: 9_000 + Number(id.slice(1)),
    })

    it("reads the question again with its regenerated reply", () => {
      expect(read([...before.slice(0, 3), later("a3")], position)).toEqual(["u1 a1 | u2 a3"])
    })

    it("reads the rewritten question", () => {
      expect(read([...before.slice(0, 2), later("u3"), later("a4")], position)).toEqual([
        "u1 a1 | u3 a4",
      ])
    })

    it("has nothing to read after a cut", () => {
      expect(read(before.slice(0, 2), position)).toEqual([])
    })
  })
})

describe("positionBefore", () => {
  it("names the message before, or the moment before the first one", () => {
    const transcript = conversation("u1 a1 u2")
    expect(positionBefore(transcript, transcript[2]!)).toEqual(at(transcript, "a1"))
    const start = positionBefore(transcript, transcript[0]!)
    expect(start).toEqual({ lastMessageId: null, lastMessageAt: 999 })
    expect(firstUnread(transcript, start)).toBe(0)
  })
})

describe("learningTranscript", () => {
  it("tells what a person wrote from an automation's prompt and from attached context", () => {
    const messages = learningTranscript([
      {
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "I use pnpm" }],
        metadata: { createdAt: 5 },
      },
      {
        id: "u2",
        role: "user",
        parts: [{ type: "text", text: "[background task] done" }],
        metadata: { createdAt: 6, automatedTurn: { producer: "background-result" } },
      },
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "ok" }] },
    ])
    expect(messages).toMatchObject([
      { id: "u1", text: "I use pnpm", byPerson: true, createdAt: 5 },
      { id: "u2", byPerson: false, createdAt: 6 },
      { id: "a1", text: "ok", byPerson: false, createdAt: 0 },
    ])
  })
})
