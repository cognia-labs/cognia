/** @jest-environment jsdom */
import { getDb } from "@/lib/db/schema"
import { createSession, getSession } from "@/lib/db/sessions"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { useChatStore } from "@/stores/chat"
import {
  createOpenNativeSessionInChatDeps,
  NativeSessionBindError,
  openNativeSessionInChat,
  type OpenNativeSessionInChatDeps,
} from "./open-native-session-in-chat"

const mockLiveSessions = jest.fn()
const mockGetSession = jest.fn()
const mockBind = jest.fn()
jest.mock("@/lib/ai/agent/external/manager", () => ({
  getExternalAgentManager: () => ({
    liveSessions: (...args: unknown[]) => mockLiveSessions(...args),
    getSession: (...args: unknown[]) => mockGetSession(...args),
    bindSessionToConversation: (...args: unknown[]) => mockBind(...args),
  }),
}))

const mockStartNewSession = jest.fn()
jest.mock("@/lib/chat/start-session", () => ({
  startNewSession: (...args: unknown[]) => mockStartNewSession(...args),
}))

function fakeDeps(overrides: Partial<OpenNativeSessionInChatDeps> = {}) {
  const calls: string[] = []
  const live = new Set<string>()
  const deps: OpenNativeSessionInChatDeps = {
    isLive: jest.fn((_agentId: string, id: string) => live.has(id)),
    resume: jest.fn(async (id: string) => {
      calls.push(`resume:${id}`)
      live.add(id)
      return { id }
    }),
    findChat: jest.fn(async () => null),
    startChat: jest.fn(async () => {
      calls.push("startChat")
      return { id: "chat-new" }
    }),
    discardChat: jest.fn(async (id: string) => {
      calls.push(`discard:${id}`)
    }),
    setRuntime: jest.fn(() => {
      calls.push("setRuntime")
    }),
    setLink: jest.fn(() => {
      calls.push("setLink")
    }),
    addReply: jest.fn(async () => {
      calls.push("addReply")
    }),
    bind: jest.fn(() => {
      calls.push("bind")
      return true
    }),
    ...overrides,
  }
  return { deps, calls }
}

describe("openNativeSessionInChat", () => {
  it("resumes, creates a conversation, then binds marker → lane → link in that order", async () => {
    const { deps, calls } = fakeDeps()
    const result = await openNativeSessionInChat(
      "agent-1",
      {
        sessionId: "native-1",
        title: "  Fix login  ",
        cwd: "/repo",
        additionalDirectories: ["/lib"],
      },
      deps
    )
    expect(result).toEqual({
      chatSessionId: "chat-new",
      nativeSessionId: "native-1",
      reused: false,
    })
    expect(deps.resume).toHaveBeenCalledWith("native-1", {
      cwd: "/repo",
      additionalDirectories: ["/lib"],
    })
    expect(deps.startChat).toHaveBeenCalledWith({ title: "Fix login", workingDir: "/repo" })
    // A link written before the lane is refused by the store, so order matters.
    expect(calls).toEqual(["resume:native-1", "startChat", "bind", "setRuntime", "setLink"])
    expect(deps.setRuntime).toHaveBeenCalledWith("chat-new", "agent-1")
    expect(deps.bind).toHaveBeenCalledWith("agent-1", "native-1", "chat-new")
    expect(deps.setLink).toHaveBeenCalledWith("chat-new", {
      agentId: "agent-1",
      sessionId: "native-1",
    })
  })

  it("opens a new conversation with the agent's last reply, in the workspace it belongs to", async () => {
    const { deps, calls } = fakeDeps()
    await openNativeSessionInChat(
      "agent-1",
      { sessionId: "native-1", projectId: "project-1", lastReply: " Which region?\n" },
      deps
    )
    expect(deps.startChat).toHaveBeenCalledWith({ projectId: "project-1" })
    expect(deps.addReply).toHaveBeenCalledWith("chat-new", "Which region?")
    expect(calls.at(-1)).toBe("addReply")
  })

  it("does not repeat the reply in a conversation that already exists", async () => {
    const { deps } = fakeDeps({ findChat: jest.fn(async () => "chat-old") })
    await openNativeSessionInChat(
      "agent-1",
      { sessionId: "native-1", lastReply: "Which region?" },
      deps
    )
    expect(deps.addReply).not.toHaveBeenCalled()
  })

  it("does not resume a session the agent already holds open", async () => {
    const { deps } = fakeDeps({ isLive: jest.fn(() => true) })
    await openNativeSessionInChat("agent-1", { sessionId: "native-1" }, deps)
    expect(deps.resume).not.toHaveBeenCalled()
    // No title or directory: the seed stays empty rather than blank strings.
    expect(deps.startChat).toHaveBeenCalledWith({})
  })

  it("focuses the conversation that already continues the session", async () => {
    const { deps } = fakeDeps({ findChat: jest.fn(async () => "chat-old") })
    const result = await openNativeSessionInChat("agent-1", { sessionId: "native-1" }, deps)
    expect(result).toEqual({ chatSessionId: "chat-old", nativeSessionId: "native-1", reused: true })
    expect(deps.startChat).not.toHaveBeenCalled()
    expect(deps.bind).toHaveBeenCalledWith("agent-1", "native-1", "chat-old")
  })

  it("binds the id a resume answered with, and looks up both ids", async () => {
    const findChat = jest.fn(async (_agent: string, id: string) =>
      id === "native-1" ? "chat-old" : null
    )
    const { deps } = fakeDeps({
      isLive: jest.fn((_agent: string, id: string) => id === "native-2"),
      resume: jest.fn(async () => ({ id: "native-2" })),
      findChat,
    })
    const result = await openNativeSessionInChat("agent-1", { sessionId: "native-1" }, deps)
    expect(findChat.mock.calls.map((call) => call[1])).toEqual(["native-2", "native-1"])
    expect(result).toEqual({ chatSessionId: "chat-old", nativeSessionId: "native-2", reused: true })
    expect(deps.setLink).toHaveBeenCalledWith("chat-old", {
      agentId: "agent-1",
      sessionId: "native-2",
    })
  })

  it("creates no conversation when the agent refuses the resume", async () => {
    const { deps } = fakeDeps({
      resume: jest.fn(async () => {
        throw new Error("resume refused")
      }),
    })
    await expect(
      openNativeSessionInChat("agent-1", { sessionId: "native-1" }, deps)
    ).rejects.toThrow("resume refused")
    expect(deps.startChat).not.toHaveBeenCalled()
    expect(deps.setRuntime).not.toHaveBeenCalled()
  })

  it("creates no conversation for a session that is not live after its resume (EA46)", async () => {
    const { deps } = fakeDeps({ resume: jest.fn(async (id: string) => ({ id })) })
    await expect(
      openNativeSessionInChat("agent-1", { sessionId: "native-1" }, deps)
    ).rejects.toBeInstanceOf(NativeSessionBindError)
    expect(deps.startChat).not.toHaveBeenCalled()
  })

  it("takes back the conversation it made when the binding is refused (EA46)", async () => {
    const { deps, calls } = fakeDeps({ bind: jest.fn(() => false) })
    await expect(
      openNativeSessionInChat("agent-1", { sessionId: "native-1" }, deps)
    ).rejects.toBeInstanceOf(NativeSessionBindError)
    expect(calls).toEqual(["resume:native-1", "startChat", "discard:chat-new"])
  })

  it("reports why the lane was refused, whatever the cleanup does", async () => {
    const { deps } = fakeDeps({
      setRuntime: jest.fn(async () => {
        throw new Error("workspace is being removed")
      }),
      discardChat: jest.fn(async () => {
        throw new Error("database closed")
      }),
    })
    await expect(
      openNativeSessionInChat("agent-1", { sessionId: "native-1" }, deps)
    ).rejects.toThrow("workspace is being removed")
    expect(deps.discardChat).toHaveBeenCalledWith("chat-new")
    expect(deps.setLink).not.toHaveBeenCalled()
  })

  it("leaves a conversation that already existed as it was when the binding is refused", async () => {
    const { deps, calls } = fakeDeps({
      findChat: jest.fn(async () => "chat-old"),
      bind: jest.fn(() => false),
    })
    await expect(
      openNativeSessionInChat("agent-1", { sessionId: "native-1" }, deps)
    ).rejects.toBeInstanceOf(NativeSessionBindError)
    expect(calls).toEqual(["resume:native-1"])
  })
})

describe("createOpenNativeSessionInChatDeps", () => {
  const dbFixture = createRecreatedDbTestFixture()
  beforeAll(dbFixture.initialize)
  afterAll(dbFixture.dispose)

  /** The agent's live sessions, by native id, with the marker the manager stamps. */
  const live = new Map<string, { id: string; metadata?: { cogniaSessionId?: string } }>()
  const external = { kind: "external", agentId: "agent-1" } as const
  const links = () => useAgentRuntimeStore.getState().sessionExternalLinks
  const open = async (sessionId: string) =>
    openNativeSessionInChat(
      "agent-1",
      { sessionId },
      await createOpenNativeSessionInChatDeps(async (id) => {
        live.set(id, { id })
        return { id }
      })
    )

  beforeEach(async () => {
    jest.clearAllMocks()
    await dbFixture.restore()
    live.clear()
    useAgentRuntimeStore.setState({
      sessionExternalLinks: {},
      sessionRuntimeRefs: {},
      sessionCompositions: {},
    })
    useChatStore.getState().setActiveSession(null)
    mockLiveSessions.mockImplementation(() => [...live.values()])
    mockGetSession.mockImplementation((_agentId: string, id: string) => live.get(id))
    mockBind.mockImplementation((_agentId: string, id: string, chatId: string) => {
      const session = live.get(id)
      if (session) session.metadata = { cogniaSessionId: chatId }
      return Boolean(session)
    })
    mockStartNewSession.mockImplementation(async (seed: { title?: string; activate?: boolean }) => {
      const chat = await createSession({ title: seed.title ?? "New" })
      if (seed.activate !== false) useChatStore.getState().setActiveSession(chat.id)
      return chat
    })
  })

  it("pins the lane on the row and links the new conversation", async () => {
    const { chatSessionId, reused } = await open("native-1")
    expect(reused).toBe(false)
    expect((await getSession(chatSessionId))?.runtimeRef).toEqual(external)
    expect(links()[chatSessionId]).toEqual({ agentId: "agent-1", sessionId: "native-1" })
    expect(live.get("native-1")?.metadata?.cogniaSessionId).toBe(chatSessionId)

    expect(await open("native-1")).toMatchObject({ chatSessionId, reused: true })
  })

  it("still continues the session after a restart, from the row alone", async () => {
    const { chatSessionId } = await open("native-1")
    expect((await getSession(chatSessionId))?.engineSession).toMatchObject({
      engine: "external",
      agentId: "agent-1",
      nativeId: "native-1",
    })

    // Another process: nothing live, no marker, no link.
    live.clear()
    useAgentRuntimeStore.setState({ sessionExternalLinks: {} })
    expect(await open("native-1")).toMatchObject({ chatSessionId, reused: true })
    expect(await getDb().sessions.count()).toBe(1)
    expect((await open("native-2")).chatSessionId).not.toBe(chatSessionId)
  })

  it("keeps what the row already knows about the session it is on", async () => {
    const engineSession = {
      engine: "external",
      agentId: "agent-1",
      nativeId: "native-1",
      personalVisibilityDigest: "owner-only",
    } as const
    const chat = await createSession({ title: "Known", runtimeRef: external, engineSession })
    expect(await open("native-1")).toMatchObject({ chatSessionId: chat.id, reused: true })
    expect((await getSession(chat.id))?.engineSession).toEqual(engineSession)
  })

  it("writes the agent's last reply as the conversation's first message", async () => {
    const deps = await createOpenNativeSessionInChatDeps(async (id) => {
      live.set(id, { id })
      return { id }
    })
    const { chatSessionId } = await openNativeSessionInChat(
      "agent-1",
      { sessionId: "native-1", lastReply: "Which region?" },
      deps
    )
    const messages = await getDb().messages.where("sessionId").equals(chatSessionId).toArray()
    expect(messages).toMatchObject([
      { role: "assistant", parts: [{ type: "text", text: "Which region?" }] },
    ])
  })

  it.each([
    ["its row alone, as after a reload", undefined],
    ["the live link", { agentId: "agent-1", sessionId: "native-fork" }],
  ])("leaves a conversation on the fork it moved to, known from %s (EA45)", async (_from, link) => {
    const child = await createSession({
      title: "Fork",
      runtimeRef: external,
      engineSession: { engine: "external", agentId: "agent-1", nativeId: "native-fork" },
    })
    // The turn before the fork stamped the parent; nothing takes that back.
    for (const id of ["native-parent", "native-fork"])
      live.set(id, { id, metadata: { cogniaSessionId: child.id } })
    useAgentRuntimeStore.getState().rememberSessionChoices([child])
    useAgentRuntimeStore.getState().setSessionExternalLink(child.id, link)

    const parent = await open("native-parent")
    expect(parent.reused).toBe(false)
    expect(parent.chatSessionId).not.toBe(child.id)
    expect(links()[child.id]).toEqual(link)
    expect((await getSession(child.id))?.engineSession?.nativeId).toBe("native-fork")

    expect(await open("native-fork")).toMatchObject({ chatSessionId: child.id, reused: true })
  })

  it.each([
    ["still opening on this agent", { runtimeRef: external }, true],
    [
      "switched to another agent",
      { runtimeRef: { kind: "external", agentId: "agent-2" } as const },
      false,
    ],
    [
      "switched to the built-in engine",
      { runtimeRef: { kind: "builtin", engine: "ai-sdk" } as const },
      false,
    ],
  ])("judges a marked conversation that was never bound, %s", async (_label, row, reused) => {
    const chat = await createSession({ title: "Marked", ...row })
    live.set("native-1", { id: "native-1", metadata: { cogniaSessionId: chat.id } })
    expect((await open("native-1")).reused).toBe(reused)
  })

  it("skips a deleted conversation and one that a Host runs", async () => {
    const hosted = await createSession({ title: "Hosted", runtimeRef: external })
    live.set("native-1", { id: "native-1", metadata: { cogniaSessionId: "chat-deleted" } })
    useAgentRuntimeStore.setState({
      sessionExternalLinks: {
        [hosted.id]: {
          agentId: "agent-1",
          sessionId: "native-1",
          host: { configId: "agent-1" },
        } as never,
      },
    })
    expect((await open("native-1")).reused).toBe(false)
  })

  describe("when the agent lets go of the session before the binding (EA46)", () => {
    let previous: string
    beforeEach(async () => {
      previous = (await createSession({ title: "Reading this" })).id
      useChatStore.getState().setActiveSession(previous)
      mockBind.mockReturnValue(false)
    })

    it("removes the empty conversation and leaves the open one on screen", async () => {
      await expect(open("native-1")).rejects.toBeInstanceOf(NativeSessionBindError)
      expect(mockStartNewSession).toHaveBeenCalledTimes(1)
      expect((await getDb().sessions.toArray()).map((row) => row.id)).toEqual([previous])
      expect(useChatStore.getState().activeSessionId).toBe(previous)
    })

    it("keeps a conversation somebody already wrote in", async () => {
      let created!: string
      mockBind.mockImplementation((_agentId, _id, chatId: string) => {
        created = chatId
        return false
      })
      const start = mockStartNewSession.getMockImplementation()!
      mockStartNewSession.mockImplementation(async (seed) => {
        const chat = await start(seed)
        await getDb().messages.add({
          id: "m1",
          sessionId: chat.id,
          role: "user",
          parts: [{ type: "text", text: "hi" }],
          createdAt: 1,
        } as never)
        return chat
      })
      await expect(open("native-1")).rejects.toBeInstanceOf(NativeSessionBindError)
      expect(await getSession(created)).toBeDefined()
    })
  })
})
