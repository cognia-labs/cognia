import type { EngineSession } from "@cognia/agent-config-types"
import {
  editedInMirror,
  mirrorEditGeneration,
  externalLink,
  externalLinks,
  externalPanelLink,
  isSidecarEngine,
  sidecarEngineOfOptions,
  sidecarForkFrom,
  sidecarForkOf,
  sidecarNativeId,
  sidecarStorage,
  sidecarVisibilityDigest,
  withAcknowledgedTranscript,
  withExternalConversation,
  withInvalidatedTranscript,
  withLinkVisibilityDigest,
  withSidecarConversation,
  withSidecarVisibilityDigest,
  withoutEngineLinks,
  withoutExternalLinks,
  withoutNativeConversation,
  withoutPendingFork,
  withoutSidecarConversation,
  REWINDABLE_CONVERSATIONS_MAX,
  rewindableConversations,
  withRewindableConversation,
} from "./engine-session"

const isGateway = (id: string) => id.startsWith("cognia-gateway:")
const store = { backend: "host-sqlite" as const, workspace: "/repo" }

describe("reading the pointer", () => {
  const claude: EngineSession = {
    engine: "claude-agent-sdk",
    nativeId: "sdk-1",
    storage: store,
    personalVisibilityDigest: "d1",
    generation: "g1",
  }
  const codex: EngineSession = {
    engine: "external",
    agentId: "codex",
    nativeId: "thread-1",
    personalVisibilityDigest: "d2",
    retained: [{ agentId: "pi", nativeId: "cognia-gateway:t1:n" }],
  }

  it("answers a sidecar conversation only on the rail that owns it", () => {
    expect(isSidecarEngine("ai-sdk")).toBe(true)
    expect(isSidecarEngine("external")).toBe(false)
    expect(isSidecarEngine(undefined)).toBe(false)
    expect(sidecarNativeId(claude)).toBe("sdk-1")
    expect(sidecarNativeId(claude, "claude-agent-sdk")).toBe("sdk-1")
    expect(sidecarNativeId(claude, "ai-sdk")).toBeUndefined()
    expect(sidecarNativeId(codex)).toBeUndefined()
    expect(sidecarStorage(claude)).toEqual(store)
    expect(sidecarStorage({ engine: "claude-agent-sdk", storage: store })).toBeUndefined()
  })

  it("reads a pending fork without calling it a conversation", () => {
    const fork: EngineSession = { engine: "claude-agent-sdk", forkFrom: "parent", storage: store }
    expect(sidecarForkFrom(fork)).toBe("parent")
    expect(sidecarForkFrom(fork, "ai-sdk")).toBeUndefined()
    expect(sidecarNativeId(fork)).toBeUndefined()
    expect(sidecarStorage(fork)).toEqual(store)
  })

  it("lists the external pointer first, then the retained tasks oldest first", () => {
    expect(externalLink(codex)).toEqual({
      agentId: "codex",
      nativeId: "thread-1",
      personalVisibilityDigest: "d2",
    })
    expect(externalLink(claude)).toBeUndefined()
    expect(externalPanelLink(codex)).toEqual({ agentId: "codex", sessionId: "thread-1" })
    expect(externalLinks(codex).map((link) => link.nativeId)).toEqual([
      "thread-1",
      "cognia-gateway:t1:n",
    ])
    expect(externalLinks({ retained: codex.retained }).map((link) => link.agentId)).toEqual(["pi"])
  })

  it("keeps an external link's digest out of the sidecar's", () => {
    expect(sidecarVisibilityDigest(claude)).toBe("d1")
    expect(sidecarVisibilityDigest({ personalVisibilityDigest: "pending" })).toBe("pending")
    expect(sidecarVisibilityDigest(codex)).toBeUndefined()
  })

  it("picks the rail from the resolved spec, else from the provider", () => {
    expect(sidecarEngineOfOptions({ execution: { runtimeAdapter: "ai-sdk" } })).toBe("ai-sdk")
    expect(
      sidecarEngineOfOptions({ execution: { runtimeAdapter: "claude-agent-sdk" }, provider: "x" })
    ).toBe("claude-agent-sdk")
    expect(sidecarEngineOfOptions({ provider: "anthropic" })).toBe("claude-agent-sdk")
    expect(sidecarEngineOfOptions({ provider: "openai" })).toBe("ai-sdk")
    expect(sidecarEngineOfOptions(undefined)).toBe("claude-agent-sdk")
  })
})

describe("moving the pointer", () => {
  it("records a sidecar conversation, completing a fork and keeping its storage and digest", () => {
    const fork: EngineSession = {
      engine: "claude-agent-sdk",
      forkFrom: "parent",
      storage: store,
      personalVisibilityDigest: "d1",
      generation: "g1",
    }
    expect(withSidecarConversation(fork, "claude-agent-sdk", "child")).toEqual({
      engine: "claude-agent-sdk",
      nativeId: "child",
      storage: store,
      personalVisibilityDigest: "d1",
      generation: "g1",
    })
  })

  it("does not carry one rail's storage onto the other", () => {
    const claude: EngineSession = { engine: "claude-agent-sdk", nativeId: "a", storage: store }
    expect(withSidecarConversation(claude, "ai-sdk", "b")).toEqual({
      engine: "ai-sdk",
      nativeId: "b",
    })
    expect(
      withSidecarConversation(claude, "claude-agent-sdk", "c", {
        storage: { backend: "filesystem" },
      }).storage
    ).toEqual({ backend: "filesystem" })
  })

  it("replaces an external pointer, retaining it only when it is a gateway task", () => {
    const local: EngineSession = {
      engine: "external",
      agentId: "codex",
      nativeId: "thread-1",
      personalVisibilityDigest: "agent-digest",
      invalidated: "g2",
      generation: "g2",
    }
    expect(
      withSidecarConversation(local, "claude-agent-sdk", "sdk-1", { isGatewayLink: isGateway })
    ).toEqual({
      engine: "claude-agent-sdk",
      nativeId: "sdk-1",
      invalidated: "g2",
      generation: "g2",
    })
    const task: EngineSession = {
      engine: "external",
      agentId: "pi",
      nativeId: "cognia-gateway:t:n",
    }
    expect(
      withSidecarConversation(task, "ai-sdk", "loop-1", { isGatewayLink: isGateway }).retained
    ).toEqual([{ agentId: "pi", nativeId: "cognia-gateway:t:n" }])
  })

  it("makes an external conversation the pointer and drops the sidecar one", () => {
    const claude: EngineSession = {
      engine: "claude-agent-sdk",
      nativeId: "sdk-1",
      forkFrom: "p",
      storage: store,
      generation: "g1",
    }
    const link = { agentId: "codex", nativeId: "thread-9", personalVisibilityDigest: "d" }
    expect(withExternalConversation(claude, link, [])).toEqual({
      engine: "external",
      agentId: "codex",
      nativeId: "thread-9",
      personalVisibilityDigest: "d",
      generation: "g1",
    })
  })

  it("branches only from a recorded sidecar conversation", () => {
    expect(
      sidecarForkOf({
        engine: "claude-agent-sdk",
        nativeId: "sdk-1",
        storage: store,
        generation: "g",
      })
    ).toEqual({ engine: "claude-agent-sdk", forkFrom: "sdk-1", storage: store })
    expect(sidecarForkOf({ engine: "external", agentId: "a", nativeId: "x" })).toBeUndefined()
    expect(sidecarForkOf(undefined)).toBeUndefined()
  })

  it("forgets conversations while the transcript fence survives", () => {
    const full: EngineSession = {
      engine: "external",
      agentId: "a",
      nativeId: "x",
      retained: [{ agentId: "a", nativeId: "cognia-gateway:t:n" }],
      generation: "g",
      invalidated: "g",
    }
    expect(withoutNativeConversation(full)).toEqual({
      retained: full.retained,
      generation: "g",
      invalidated: "g",
    })
    expect(withoutEngineLinks(full)).toEqual({ generation: "g", invalidated: "g" })
    expect(withoutEngineLinks({ engine: "ai-sdk", nativeId: "n" })).toBeUndefined()
    expect(withoutExternalLinks(full)).toEqual({ generation: "g", invalidated: "g" })
    const sidecar: EngineSession = { engine: "ai-sdk", nativeId: "n", retained: full.retained }
    expect(withoutExternalLinks(sidecar)).toEqual({ engine: "ai-sdk", nativeId: "n" })
    expect(withoutSidecarConversation(full)).toBe(full)
    expect(withoutSidecarConversation(sidecar)).toEqual({ retained: full.retained })
  })

  it("keeps the digest the next sidecar conversation is built under, never an agent's", () => {
    const stamped: EngineSession = {
      engine: "claude-agent-sdk",
      nativeId: "old",
      personalVisibilityDigest: "owner-and-requester",
      generation: "g",
    }
    expect(withoutSidecarConversation(stamped)).toEqual({
      personalVisibilityDigest: "owner-and-requester",
      generation: "g",
    })
    expect(
      withoutNativeConversation({
        engine: "external",
        agentId: "codex",
        nativeId: "thread",
        personalVisibilityDigest: "agent",
      })
    ).toBeUndefined()
    expect(withoutEngineLinks(stamped)).toEqual({ generation: "g" })
  })

  it("cancels a pending fork without forgetting a conversation already resumed", () => {
    const pending: EngineSession = {
      engine: "claude-agent-sdk",
      forkFrom: "parent",
      generation: "g",
    }
    expect(withoutPendingFork(pending)).toEqual({ generation: "g" })
    expect(
      withoutPendingFork({ engine: "claude-agent-sdk", nativeId: "own", forkFrom: "parent" })
    ).toEqual({ engine: "claude-agent-sdk", nativeId: "own" })
    const plain: EngineSession = { engine: "ai-sdk", nativeId: "n" }
    expect(withoutPendingFork(plain)).toBe(plain)
  })

  it("stamps a digest on the pointer and every retained link with the same id", () => {
    const session: EngineSession = {
      engine: "external",
      agentId: "pi",
      nativeId: "cognia-gateway:t:n",
      retained: [
        { agentId: "pi", nativeId: "cognia-gateway:t:n" },
        { agentId: "pi", nativeId: "cognia-gateway:u:n" },
      ],
    }
    const stamped = withLinkVisibilityDigest(session, "cognia-gateway:t:n", "d")
    expect(stamped?.personalVisibilityDigest).toBe("d")
    expect(stamped?.retained?.map((link) => link.personalVisibilityDigest)).toEqual([
      "d",
      undefined,
    ])
  })

  it("moves a sidecar digest off an external pointer before stamping it", () => {
    const codex: EngineSession = {
      engine: "external",
      agentId: "codex",
      nativeId: "thread-1",
      personalVisibilityDigest: "agent",
      generation: "g",
    }
    expect(withSidecarVisibilityDigest(codex, "builtin", isGateway)).toEqual({
      generation: "g",
      personalVisibilityDigest: "builtin",
    })
    expect(
      withSidecarVisibilityDigest({ engine: "claude-agent-sdk", nativeId: "s" }, "builtin")
    ).toEqual({ engine: "claude-agent-sdk", nativeId: "s", personalVisibilityDigest: "builtin" })
  })

  it("acknowledges only the invalidation the engine rebuilt under", () => {
    const invalidated = withInvalidatedTranscript({ engine: "ai-sdk", nativeId: "n" }, "g2")
    expect(invalidated).toEqual({
      engine: "ai-sdk",
      nativeId: "n",
      generation: "g2",
      invalidated: "g2",
    })
    expect(withAcknowledgedTranscript(invalidated, "g1")).toBe(invalidated)
    expect(withAcknowledgedTranscript(invalidated, "g2")).toEqual({
      engine: "ai-sdk",
      nativeId: "n",
      generation: "g2",
    })
    expect(withInvalidatedTranscript(undefined, "g3")).toEqual({
      generation: "g3",
      invalidated: "g3",
    })
  })
})

describe("rewindable conversations (ADR-0268 P2.5)", () => {
  it("adds a conversation once, newest last, within the bound", () => {
    let pointer: EngineSession | undefined
    for (let index = 0; index < REWINDABLE_CONVERSATIONS_MAX + 2; index++) {
      pointer = withRewindableConversation(pointer, `s${index}`)
    }
    pointer = withRewindableConversation(pointer, "s5")
    const listed = rewindableConversations(pointer)
    expect(listed).toHaveLength(REWINDABLE_CONVERSATIONS_MAX)
    expect(listed.at(-1)).toBe("s5")
    expect(listed.filter((id) => id === "s5")).toHaveLength(1)
    expect(listed).not.toContain("s0")
  })

  it("survives every pointer move but a copy to another row", () => {
    const base: EngineSession = {
      engine: "claude-agent-sdk",
      nativeId: "s1",
      generation: "g",
      rewindable: ["s1"],
    }
    expect(withSidecarConversation(base, "claude-agent-sdk", "s2").rewindable).toEqual(["s1"])
    expect(withoutNativeConversation(base)?.rewindable).toEqual(["s1"])
    expect(withoutSidecarConversation(base)?.rewindable).toEqual(["s1"])
    expect(
      withExternalConversation(base, { agentId: "codex", nativeId: "t1" }, []).rewindable
    ).toEqual(["s1"])
    const external: EngineSession = {
      engine: "external",
      agentId: "codex",
      nativeId: "t1",
      rewindable: ["t1"],
    }
    expect(withSidecarVisibilityDigest(external, "d").rewindable).toEqual(["t1"])
    expect(withAcknowledgedTranscript({ ...base, invalidated: "g" }, "g")?.rewindable).toEqual([
      "s1",
    ])
    // A row moved to another workspace or Host cannot reach these conversations.
    expect(withoutEngineLinks(base)?.rewindable).toBeUndefined()
  })

  it("tells a device's own edit of its copy from the Host's generation", () => {
    const fromHost: EngineSession = { engine: "ai-sdk", generation: crypto.randomUUID() }
    expect(editedInMirror(undefined)).toBe(false)
    expect(editedInMirror(fromHost)).toBe(false)
    const edited = withInvalidatedTranscript(fromHost, mirrorEditGeneration())
    expect(editedInMirror(edited)).toBe(true)
    // The Host's next row replaces the copy, and the mark with it.
    expect(editedInMirror(withInvalidatedTranscript(edited, crypto.randomUUID()))).toBe(false)
    expect(mirrorEditGeneration()).not.toBe(mirrorEditGeneration())
  })

  it("is forgotten by a destructive edit and kept by a rewind's own fence", () => {
    const base: EngineSession = { engine: "claude-agent-sdk", nativeId: "s1", rewindable: ["s1"] }
    expect(withInvalidatedTranscript(base, "g2")).toEqual({
      engine: "claude-agent-sdk",
      nativeId: "s1",
      generation: "g2",
      invalidated: "g2",
    })
    expect(withInvalidatedTranscript(base, "g3", { keepRewindable: true })).toEqual({
      ...base,
      generation: "g3",
      invalidated: "g3",
    })
  })
})
