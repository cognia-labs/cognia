import type { UIMessage } from "ai"

import {
  armRewindableStart,
  conversationRewindOf,
  disarmRewindableStart,
  engineEntryOf,
  mainChainEntryOf,
  planNativeRewind,
  takeRewindableStart,
  withEngineEntry,
} from "./native-rewind"

const user = (id: string): UIMessage => ({ id, role: "user", parts: [] })
const system = (id: string): UIMessage => ({ id, role: "system", parts: [] })
const reply = (id: string, sessionId?: string, entryId = `${id}-entry`, agentId?: string) =>
  ({
    id,
    role: "assistant",
    parts: [],
    ...(sessionId
      ? { metadata: { engineEntry: { sessionId, entryId, ...(agentId ? { agentId } : {}) } } }
      : {}),
  }) as UIMessage

describe("mainChainEntryOf", () => {
  it("places a main-chain SDK message and skips side chains, replays and unplaced frames", () => {
    expect(mainChainEntryOf({ uuid: "u1", session_id: "s1" })).toEqual({
      sessionId: "s1",
      entryId: "u1",
    })
    expect(mainChainEntryOf({ uuid: "u1", session_id: "s1", parent_tool_use_id: "t" })).toBe(
      undefined
    )
    expect(mainChainEntryOf({ uuid: "u1", session_id: "s1", isReplay: true })).toBe(undefined)
    expect(mainChainEntryOf({ uuid: "", session_id: "s1" })).toBe(undefined)
    expect(mainChainEntryOf({ uuid: "u1" })).toBe(undefined)
  })
})

describe("engineEntryOf", () => {
  it("reads a recorded entry and ignores a malformed one", () => {
    expect(engineEntryOf(reply("a", "s1", "e1"))).toEqual({ sessionId: "s1", entryId: "e1" })
    expect(engineEntryOf(reply("a", "t1", "turn-1", "codex"))).toEqual({
      sessionId: "t1",
      entryId: "turn-1",
      agentId: "codex",
    })
    expect(engineEntryOf(reply("a"))).toBeUndefined()
    expect(engineEntryOf({ metadata: { engineEntry: { sessionId: "s1" } } })).toBeUndefined()
  })
})

describe("withEngineEntry", () => {
  it("stamps the turn's reply and replaces an earlier entry of the same turn", () => {
    const first = withEngineEntry([user("u1"), reply("a1")], { sessionId: "s1", entryId: "e1" })
    expect(engineEntryOf(first[1])).toEqual({ sessionId: "s1", entryId: "e1" })
    const later = withEngineEntry(first, { sessionId: "s1", entryId: "e2" })
    expect(engineEntryOf(later[1])).toEqual({ sessionId: "s1", entryId: "e2" })
  })

  it("keeps the list when the entry is already recorded", () => {
    const stamped = withEngineEntry([user("u1"), reply("a1")], { sessionId: "s1", entryId: "e1" })
    expect(withEngineEntry(stamped, { sessionId: "s1", entryId: "e1" })).toBe(stamped)
  })

  it("never stamps a reply from before the turn's own prompt", () => {
    const messages = [user("u1"), reply("a1"), user("u2")]
    expect(withEngineEntry(messages, { sessionId: "s1", entryId: "e9" })).toBe(messages)
  })

  it("stamps the last reply of the turn across system markers", () => {
    const stamped = withEngineEntry([user("u1"), reply("a1"), reply("a2"), system("n1")], {
      sessionId: "s1",
      entryId: "e2",
    })
    expect(engineEntryOf(stamped[1])).toBeUndefined()
    expect(engineEntryOf(stamped[2])).toEqual({ sessionId: "s1", entryId: "e2" })
  })
})

describe("planNativeRewind", () => {
  it("cuts after the last kept reply when every kept reply is rewindable", () => {
    const kept = [user("u1"), reply("a1", "s1", "e1"), user("u2"), reply("a2", "s2", "e2")]
    expect(planNativeRewind(kept, ["s1", "s2"])).toEqual({ sessionId: "s2", entryId: "e2" })
  })

  it("refuses when one kept reply came from a conversation that is not rewindable", () => {
    const kept = [user("u1"), reply("a1", "seeded", "e1"), user("u2"), reply("a2", "s2", "e2")]
    expect(planNativeRewind(kept, ["s2"])).toBeNull()
  })

  it("refuses a reply no engine recorded (another engine, a local notice)", () => {
    expect(planNativeRewind([user("u1"), reply("a1")], ["s1"])).toBeNull()
  })

  it("refuses when an unanswered message would be cut away", () => {
    const kept = [user("u1"), reply("a1", "s1", "e1"), user("u2")]
    expect(planNativeRewind(kept, ["s1"])).toBeNull()
  })

  it("skips system markers after the last reply", () => {
    const kept = [user("u1"), reply("a1", "s1", "e1"), system("compact")]
    expect(planNativeRewind(kept, ["s1"])).toEqual({ sessionId: "s1", entryId: "e1" })
  })

  it("matches the engine: an external agent's entries never cut a sidecar conversation", () => {
    const kept = [user("u1"), reply("a1", "t1", "turn-1", "codex")]
    expect(planNativeRewind(kept, ["t1"])).toBeNull()
    expect(planNativeRewind(kept, ["t1"], { agentId: "codex" })).toEqual({
      sessionId: "t1",
      entryId: "turn-1",
      agentId: "codex",
    })
    expect(planNativeRewind(kept, ["t1"], { agentId: "other" })).toBeNull()
  })

  it("has nothing to cut when nothing is kept or nothing is rewindable", () => {
    expect(planNativeRewind([], ["s1"])).toBeNull()
    expect(planNativeRewind([user("u1"), reply("a1", "s1")], [])).toBeNull()
  })
})

describe("conversationRewindOf", () => {
  const kept = [user("u1"), reply("a1", "s1", "e1")]

  it("is native for Claude Code when the kept replies allow a cut, else a text hand-over", () => {
    expect(
      conversationRewindOf({ engine: "claude-agent-sdk", nativeId: "s1", rewindable: ["s1"] }, kept)
    ).toBe("native")
    expect(conversationRewindOf({ engine: "claude-agent-sdk", nativeId: "s1" }, kept)).toBe(
      "transcript"
    )
    // Nothing kept: the turn starts afresh and loses nothing.
    expect(conversationRewindOf({ engine: "claude-agent-sdk", nativeId: "s1" }, [])).toBe("native")
  })

  it("rebuilds Cognia's own loop from the saved messages", () => {
    expect(conversationRewindOf({ engine: "ai-sdk", nativeId: "loop" }, kept)).toBe("rebuild")
  })

  it("cuts an external agent only where it can fork at a turn", () => {
    const codexKept = [user("u1"), reply("a1", "t1", "turn-1", "codex")]
    const pointer = {
      engine: "external" as const,
      agentId: "codex",
      nativeId: "t1",
      rewindable: ["t1"],
    }
    expect(conversationRewindOf(pointer, codexKept, { nativeCut: true })).toBe("native")
    // Every other external engine keeps the text hand-over (labelled, by design).
    expect(conversationRewindOf(pointer, codexKept, { nativeCut: false })).toBe("transcript")
    expect(conversationRewindOf(pointer, codexKept)).toBe("transcript")
  })

  it("says nothing while the thread has no engine conversation", () => {
    expect(conversationRewindOf(undefined, kept)).toBeUndefined()
    expect(conversationRewindOf({ generation: "g1" }, kept)).toBeUndefined()
  })
})

describe("rewindable starts", () => {
  afterEach(() => disarmRewindableStart("thread"))

  it("is taken once, by the turn that armed it", () => {
    armRewindableStart("thread", "turn-1")
    expect(takeRewindableStart("thread", "turn-2")).toBe(false)
    expect(takeRewindableStart("thread", "turn-1")).toBe(true)
    expect(takeRewindableStart("thread", "turn-1")).toBe(false)
  })

  it("is not armed without a turn, and a later send disarms it", () => {
    armRewindableStart("thread", undefined)
    expect(takeRewindableStart("thread", undefined)).toBe(false)
    armRewindableStart("thread", "turn-1")
    disarmRewindableStart("thread")
    expect(takeRewindableStart("thread", "turn-1")).toBe(false)
  })
})
