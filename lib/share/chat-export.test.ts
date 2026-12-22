import {
  assertChatShareAccess,
  buildChatShare,
  buildMultiChatShare,
  buildQuoteCardShare,
} from "./chat-export"
import type { ChatSession } from "@cognia/agent-config-types"
import { assertPersonalShareSnapshot } from "./personal-snapshot"

const sortBy = jest.fn().mockResolvedValue([{ id: "m1" }])
const anyOf = jest.fn(() => ({ sortBy }))
const getCharacter = jest.fn()
const getSession = jest.fn()
const runRows = jest.fn().mockResolvedValue([])
const testDb = {
  messages: { where: () => ({ equals: () => ({ sortBy }), anyOf }) },
  characters: { get: getCharacter },
  sessions: { get: getSession },
  executionRuns: { where: () => ({ equals: (id: string) => ({ toArray: () => runRows(id) }) }) },
}
// Exporters are written in the reader's locale; the global next-intl mock
// resolves keys against the generated en.json.
jest.mock("@/lib/export/labels", () => {
  const actual = jest.requireActual("@/lib/export/labels")
  const { useTranslations: englishTranslator } = jest.requireMock("next-intl")
  return {
    ...actual,
    loadExportLabels: async () =>
      actual.exportLabelsFrom(englishTranslator("export.document"), "en"),
  }
})
jest.mock("@/lib/db/schema", () => ({
  getDb: () => testDb,
}))

const renderSingleExport = jest.fn((_arg: unknown) => ({
  content: "RENDERED",
  mimeType: "text/html",
  filename: "x.html",
}))
jest.mock("@/lib/export/single", () => ({
  renderSingleExport: (arg: unknown) => renderSingleExport(arg),
}))

const materializeChatShareMedia = jest.fn(async (messages: unknown[]) => ({
  messages,
  attachments: [] as unknown[],
  unavailable: 0,
}))
jest.mock("./chat-media", () => ({
  materializeChatShareMedia: (messages: unknown[]) => materializeChatShareMedia(messages),
}))

const resolveMessages = jest.fn()
jest.mock("@/lib/export/resolve-session-messages", () => ({
  resolveAuthoritativeSessionMessages: (...args: unknown[]) => resolveMessages(...args),
}))
const actualResolve = jest.requireActual<typeof import("@/lib/export/resolve-session-messages")>(
  "@/lib/export/resolve-session-messages"
).resolveAuthoritativeSessionMessages

const session = { id: "s1", title: "My chat" } as ChatSession
const assertSharedSessionExport = jest.fn()
jest.mock("@/lib/collab/shared-session-access", () => ({
  assertSharedSessionExport: (...args: unknown[]) => assertSharedSessionExport(...args),
}))
const recordPersonalSinkReceipt = jest.fn().mockResolvedValue(undefined)
const readRunPersonalTaint = jest.fn().mockResolvedValue({ verified: true, marks: [] })
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  recordPersonalSinkReceipt: (...args: unknown[]) => recordPersonalSinkReceipt(...args),
  readRunPersonalTaint: (...args: unknown[]) => readRunPersonalTaint(...args),
}))

beforeEach(() => {
  jest.clearAllMocks()
  sortBy.mockResolvedValue([{ id: "m1" }])
  resolveMessages.mockImplementation(actualResolve)
  assertSharedSessionExport.mockResolvedValue(undefined)
  getCharacter.mockResolvedValue(undefined)
  getSession.mockResolvedValue(session)
  runRows.mockResolvedValue([])
  readRunPersonalTaint.mockResolvedValue({ verified: true, marks: [] })
})

describe("buildChatShare", () => {
  it("withholds a retained private title after all marked source messages were deleted", async () => {
    sortBy.mockResolvedValueOnce([])
    runRows.mockResolvedValue([{ id: "retained-private-run" }])
    readRunPersonalTaint.mockResolvedValue({
      verified: true,
      marks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
    })
    const build = await buildChatShare({
      format: "html",
      session: { ...session, title: "private generated title" },
    })
    expect(build.payload.title).toBe("Conversation")
    expect(renderSingleExport).toHaveBeenCalledWith(
      expect.objectContaining({ session: expect.objectContaining({ title: "Conversation" }) })
    )
    expect(recordPersonalSinkReceipt).toHaveBeenCalledWith(
      { sessionId: "s1", sessionDerived: true },
      [{ kind: "local-person" }],
      "withhold",
      "private generated title",
      { kind: "public-share", sessionId: "s1", artifact: "title" }
    )
  })

  it("refuses a cached snapshot when later Host run marks change its public visibility", async () => {
    const build = await buildChatShare({ format: "html", session })
    runRows.mockResolvedValue([{ id: "later-marked-run" }])
    readRunPersonalTaint.mockResolvedValue({
      verified: true,
      marks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
    })
    await expect(assertPersonalShareSnapshot(build.payload)).rejects.toThrow("snapshot changed")
    expect(recordPersonalSinkReceipt).toHaveBeenCalledWith(
      { sessionId: "s1", sessionDerived: true },
      [{ kind: "local-person" }],
      "withhold",
      JSON.stringify(build.payload),
      { kind: "public-share", sessionId: "s1", artifact: "cached-snapshot" }
    )
  })

  it("keeps source-parent run marks on a branch title whose private rows were deleted", async () => {
    sortBy.mockResolvedValue([])
    getSession.mockImplementation(async (id: string) =>
      id === "parent" ? { ...session, id } : session
    )
    runRows.mockImplementation(async (id: string) =>
      id === "parent" ? [{ id: "parent-private-run" }] : []
    )
    readRunPersonalTaint.mockResolvedValue({
      verified: true,
      marks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
    })
    const build = await buildChatShare({
      format: "html",
      session: {
        ...session,
        branchSeed: { kind: "summary", content: "private seed" },
        parentSessionId: "parent",
      },
    })
    expect(build.payload.title).toBe("Conversation")
    expect(readRunPersonalTaint).toHaveBeenCalledWith({
      sessionId: "parent",
      executionRunId: "parent-private-run",
    })
  })
  it("withholds legacy connector history and its title before resolving share media", async () => {
    const privateMessage = {
      id: "legacy-private",
      sessionId: "s1",
      role: "assistant",
      createdAt: 1,
      parts: [
        { type: "text", text: "Private owner summary" },
        { type: "file", url: "cognia-media:private", mediaType: "image/png" },
      ],
    }
    sortBy.mockResolvedValueOnce([privateMessage])
    const build = await buildChatShare({
      format: "html",
      session: { ...session, platformBinding: { adapterId: "lark-owner" } } as ChatSession,
    })
    const messages = materializeChatShareMedia.mock.calls[0][0]
    expect(messages).toEqual([
      expect.objectContaining({
        id: "legacy-private",
        parts: [{ type: "text", text: "[Withheld: personal content of Host owner]" }],
      }),
    ])
    expect(JSON.stringify(messages)).not.toContain("cognia-media:private")
    expect(build.payload.title).toBe("Conversation")
    expect(recordPersonalSinkReceipt).toHaveBeenCalledWith(
      { sessionId: "s1", sessionDerived: true },
      [{ kind: "local-person" }],
      "withhold",
      JSON.stringify(privateMessage.parts),
      { kind: "public-share", sessionId: "s1", messageId: "legacy-private" }
    )
  })

  it("withholds explicit personal rows in a multi-conversation snapshot", async () => {
    sortBy.mockResolvedValueOnce([
      {
        id: "private",
        sessionId: "s1",
        parts: [{ type: "text", text: "private content" }],
        metadata: {
          personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
        },
      },
      { id: "ordinary", sessionId: "s2", parts: [{ type: "text", text: "ordinary" }] },
    ])
    await buildMultiChatShare({
      sessions: [session, { ...session, id: "s2" }],
      title: "Selection",
      copy: {
        count: "2",
        navigationLabel: "Conversations",
        previous: "Previous",
        next: "Next",
        frameTitle: "Conversation",
      },
    })
    expect(JSON.stringify(materializeChatShareMedia.mock.calls[0][0])).not.toContain(
      "private content"
    )
    expect(JSON.stringify(materializeChatShareMedia.mock.calls[0][0])).toContain("ordinary")
    expect(recordPersonalSinkReceipt).toHaveBeenCalledTimes(2)
  })

  it("rejects unauthorized shared exports before reading the local transcript", async () => {
    assertSharedSessionExport.mockRejectedValueOnce(new Error("forbidden"))
    await expect(buildChatShare({ format: "html", session })).rejects.toThrow("forbidden")
    expect(sortBy).not.toHaveBeenCalled()
    expect(renderSingleExport).not.toHaveBeenCalled()
  })
  it("fetches messages, renders, and wraps as a chat payload", async () => {
    const { payload, attachments } = await buildChatShare({ format: "html", session })
    expect(attachments).toEqual([])
    expect(sortBy).toHaveBeenCalledWith("createdAt")
    expect(renderSingleExport).toHaveBeenCalledWith(
      expect.objectContaining({ format: "html", session, messages: [{ id: "m1" }] })
    )
    expect(payload).toEqual({
      kind: "chat-html",
      mime: "text/html",
      data: "RENDERED",
      encoding: "utf8",
      title: "My chat",
    })
  })

  it("falls back to a default title when the session has none", async () => {
    const { payload } = await buildChatShare({
      format: "text",
      session: { id: "s2", title: "" } as ChatSession,
    })
    expect(payload.title).toBe("Conversation")
  })

  it("attaches encrypted structured provenance for a twin-bound conversation", async () => {
    getCharacter.mockResolvedValueOnce({ id: "character-1", twinId: "twin-1" })
    const { payload } = await buildChatShare({
      format: "text",
      session: { id: "s3", title: "Twin", characterId: "character-1" } as ChatSession,
    })
    expect(payload.provenance).toEqual([
      { source: "digital-twin", sourceId: "twin-1", disclosure: "ai-generated" },
    ])
  })
})

describe("buildChatShare media and branches (ADR-0222)", () => {
  it("renders the materialized transcript and hands its attachments over", async () => {
    const attachment = { path: "/attachments/big.png", name: "big.png", mime: "image/png" }
    materializeChatShareMedia.mockResolvedValueOnce({
      messages: [{ id: "m1-resolved" }],
      attachments: [attachment],
      unavailable: 2,
    })
    const build = await buildChatShare({ format: "jsonl", session, includeAllBranches: true })
    expect(materializeChatShareMedia).toHaveBeenCalledWith([{ id: "m1" }])
    expect(renderSingleExport).toHaveBeenCalledWith(
      expect.objectContaining({ messages: [{ id: "m1-resolved" }], includeAllBranches: true })
    )
    expect(build.attachments).toEqual([attachment])
    expect(build.unavailableMedia).toBe(2)
  })
})

/** An edited question: the first version and its image reply are hidden. */
function editedThread(sessionId: string) {
  const row = (id: string, metadata: object, part: object) => ({
    id,
    sessionId,
    role: "user",
    metadata,
    parts: [part],
  })
  return [
    row(`${sessionId}-old`, { branchGroupId: "g", branchIndex: 0 }, { type: "text", text: "old" }),
    row(
      `${sessionId}-old-image`,
      { branchOwnerId: `${sessionId}-old` },
      { type: "file", url: "cognia-media:old", mediaType: "image/gif" }
    ),
    row(
      `${sessionId}-new`,
      { branchGroupId: "g", branchIndex: 1 },
      { type: "text", text: "current" }
    ),
  ]
}
const materializedIds = () =>
  (materializeChatShareMedia.mock.calls[0]![0] as Array<{ id: string }>).map((row) => row.id)

describe("a share publishes one set of messages (S01)", () => {
  it("collects media only from the branch the transcript shows", async () => {
    sortBy.mockResolvedValue(editedThread("s1"))
    await buildChatShare({ format: "html", session })
    expect(materializedIds()).toEqual(["s1-new"])
  })

  it("follows the owner's branch choice and ignores all-branches for a readable format", async () => {
    sortBy.mockResolvedValue(editedThread("s1"))
    await buildChatShare({
      format: "text",
      session: { ...session, activeBranchByGroup: { g: "s1-old" } },
      includeAllBranches: true,
    })
    expect(materializedIds()).toEqual(["s1-old", "s1-old-image"])
  })

  it("keeps every branch's media when a JSONL share asks for all of them", async () => {
    sortBy.mockResolvedValue(editedThread("s1"))
    await buildChatShare({ format: "jsonl", session, includeAllBranches: true })
    expect(materializedIds()).toEqual(["s1-old", "s1-old-image", "s1-new"])
  })

  it("applies to every conversation of a bundle, reading the rows once (P10)", async () => {
    // Interleaved, as one createdAt-sorted read returns them.
    const [a, b] = [editedThread("s1"), editedThread("s2")]
    sortBy.mockResolvedValueOnce(a.flatMap((row, index) => [row, b[index]!]))
    await buildMultiChatShare({
      sessions: [{ ...session, id: "s2" }, session],
      title: "Selection",
      copy: { count: "2", navigationLabel: "n", previous: "p", next: "x", frameTitle: "f" },
    })
    expect(materializedIds()).toEqual(["s2-new", "s1-new"])
    expect(sortBy).toHaveBeenCalledTimes(1)
  })
})

describe("revalidating against the Host's history on a paired device (S09)", () => {
  const marked = {
    id: "early-private",
    sessionId: "s1",
    role: "assistant",
    parts: [{ type: "text", text: "private" }],
    metadata: {
      personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
    },
  }
  const recent = { id: "recent", sessionId: "s1", role: "user", parts: [] }

  beforeEach(() => {
    // The local window lacks the early message the Host still holds.
    sortBy.mockResolvedValue([recent])
  })

  it("accepts a snapshot whose withheld message is outside the local window", async () => {
    resolveMessages.mockResolvedValue({ session, messages: [marked, recent], source: "host" })
    const build = await buildChatShare({ format: "html", session })
    await expect(assertPersonalShareSnapshot(build.payload)).resolves.toBeUndefined()
  })

  it("still refuses when a message is marked on the Host after the build", async () => {
    resolveMessages.mockResolvedValueOnce({ session, messages: [recent], source: "host" })
    const build = await buildChatShare({ format: "html", session })
    resolveMessages.mockResolvedValue({ session, messages: [marked, recent], source: "host" })
    await expect(assertPersonalShareSnapshot(build.payload)).rejects.toThrow("snapshot changed")
  })

  it("reads a branch's parent from the Host too", async () => {
    getSession.mockImplementation(async (id: string) => ({ ...session, id }))
    resolveMessages.mockImplementation(async (target: ChatSession) => ({
      session: target,
      messages: target.id === "parent" ? [marked] : [recent],
      source: "host",
    }))
    const build = await buildChatShare({
      format: "html",
      session: {
        ...session,
        branchSeed: { kind: "summary", content: "seed" },
        parentSessionId: "parent",
      },
    })
    expect(build.payload.title).toBe("Conversation")
  })
})

describe("buildMultiChatShare", () => {
  it("rejects the entire selection before reading any transcript when one source denies export", async () => {
    assertSharedSessionExport
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("forbidden"))
    await expect(
      buildMultiChatShare({
        sessions: [session, { ...session, id: "denied" }],
        title: "Selection",
        copy: {
          count: "2",
          navigationLabel: "Conversations",
          previous: "Previous",
          next: "Next",
          frameTitle: "Conversation",
        },
      })
    ).rejects.toThrow("forbidden")
    expect(anyOf).not.toHaveBeenCalled()
    expect(renderSingleExport).not.toHaveBeenCalled()
  })

  it("bounds outstanding authorization requests for large selections", async () => {
    const release: Array<() => void> = []
    let active = 0
    let peak = 0
    assertSharedSessionExport.mockImplementation(() => {
      active += 1
      peak = Math.max(peak, active)
      return new Promise<void>((resolve) =>
        release.push(() => {
          active -= 1
          resolve()
        })
      )
    })
    const check = assertChatShareAccess(
      Array.from({ length: 17 }, (_, id) => ({ ...session, id: String(id) }))
    )
    while (assertSharedSessionExport.mock.calls.length < 17 || release.length) {
      release.splice(0).forEach((resolve) => resolve())
      await Promise.resolve()
    }
    await check
    expect(peak).toBeLessThanOrEqual(8)
    expect(assertSharedSessionExport).toHaveBeenCalledTimes(17)
  })

  it("preserves selection order while reusing the single-conversation renderer", async () => {
    const sessions = [
      { id: "s1", title: "First" },
      { id: "s2", title: "Second" },
    ] as ChatSession[]
    sortBy.mockResolvedValueOnce([
      { id: "m-first", sessionId: "s1" },
      { id: "m-second", sessionId: "s2" },
    ])
    renderSingleExport
      .mockReturnValueOnce({
        content: "<html><body>FIRST TRANSCRIPT</body></html>",
        mimeType: "text/html",
        filename: "first.html",
      })
      .mockReturnValueOnce({
        content: "<html><body>SECOND TRANSCRIPT</body></html>",
        mimeType: "text/html",
        filename: "second.html",
      })

    const { payload } = await buildMultiChatShare({
      sessions,
      title: "Selected conversations",
      copy: {
        count: "2 conversations",
        navigationLabel: "Shared conversations",
        previous: "Previous conversation",
        next: "Next conversation",
        frameTitle: "Conversation",
      },
    })

    expect(anyOf).toHaveBeenCalledWith(["s1", "s2"])
    expect(sortBy).toHaveBeenCalledTimes(1)
    expect(renderSingleExport).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        format: "html",
        session: sessions[0],
        messages: [{ id: "m-first", sessionId: "s1" }],
      })
    )
    expect(renderSingleExport).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        format: "html",
        session: sessions[1],
        messages: [{ id: "m-second", sessionId: "s2" }],
      })
    )
    expect(payload).toMatchObject({
      kind: "chat-animated",
      mime: "text/html",
      encoding: "utf8",
      title: "Selected conversations",
    })
    expect(payload.data.match(/<iframe/g)).toHaveLength(1)
    expect(payload.data.indexOf("FIRST TRANSCRIPT")).toBeLessThan(
      payload.data.indexOf("SECOND TRANSCRIPT")
    )
  })

  it("escapes session data before embedding it in the executable bundle", async () => {
    sortBy.mockResolvedValueOnce([])
    renderSingleExport.mockReturnValueOnce({
      content: "</script><img src=x onerror=alert(1)>",
      mimeType: "text/html",
      filename: "unsafe.html",
    })

    const { payload } = await buildMultiChatShare({
      sessions: [{ id: "unsafe", title: "</script><img src=x>" } as ChatSession],
      title: "</script><img src=x>",
      copy: {
        count: "1 conversation",
        navigationLabel: "Shared conversations",
        previous: "Previous conversation",
        next: "Next conversation",
        frameTitle: "Conversation",
      },
    })

    expect(payload.data).not.toContain("</script><img src=x")
    expect(payload.data).toContain("\\u003c/script\\u003e")
    expect(payload.data).toContain("&lt;/script&gt;&lt;img src=x&gt;")
  })
})

describe("public chat share scope & anonymization (#2 / #3)", () => {
  it("strips reasoning, tool details, systemPrompt, workingDir, senderId, personalMarks, and providerMetadata by default", async () => {
    const richSession = {
      id: "s-pub",
      title: "Public chat",
      model: "claude-opus-4-6",
      kind: "direct",
      systemPrompt: "SECRET_SYSTEM_PROMPT",
      workingDir: "/Users/alice/secret-repo",
      collaboration: { sharedSessionId: "room-1", orgId: "org-1" },
    } as unknown as ChatSession

    sortBy.mockResolvedValueOnce([
      {
        id: "m-user",
        sessionId: "s-pub",
        role: "user",
        senderId: "lark:ou_secret_sender",
        senderKind: "human",
        collaboration: { authorUserId: "u-secret" },
        parts: [
          {
            type: "text",
            text: "<cognia_context_abcdef123456>\nContext the app attached to the user's message. The user's own message follows after the closing tag.\n\nPRIVATE_ATTACHED_FILE_REF\n</cognia_context_abcdef123456>\n\nHello public world",
            providerMetadata: { secret: "provider-token" },
          },
        ],
        createdAt: 100,
      },
      {
        id: "m-assistant",
        sessionId: "s-pub",
        role: "assistant",
        senderId: "agent-secret",
        parts: [
          { type: "reasoning", text: "HIDDEN_CHAIN_OF_THOUGHT" },
          {
            type: "tool-bash",
            toolCallId: "tc-1",
            state: "output-available",
            input: { command: "cat ~/.ssh/id_rsa" },
            output: "RAW_TOOL_OUTPUT_SECRET",
            callProviderMetadata: { trace: "internal" },
          },
          {
            type: "sources",
            sources: [
              { origin: "memory", title: "Private memory", url: "" },
              { origin: "cognia-web", title: "Public docs", url: "https://example.com" },
            ],
          },
          { type: "text", text: "Final public answer" },
        ],
        createdAt: 200,
      },
    ])

    await buildChatShare({ format: "json", session: richSession })

    const passed = renderSingleExport.mock.calls[0][0] as {
      session: Record<string, unknown>
      messages: Array<Record<string, unknown>>
      includeMetadata?: boolean
      anonymous?: boolean
    }
    expect(passed.includeMetadata).toBe(false)
    expect(passed.anonymous).toBe(true)
    expect(passed.session).not.toHaveProperty("systemPrompt")
    expect(passed.session).not.toHaveProperty("workingDir")
    expect(passed.session).not.toHaveProperty("model")
    expect(passed.session).not.toHaveProperty("collaboration")

    const serialized = JSON.stringify(passed.messages)
    expect(serialized).toContain("Hello public world")
    expect(serialized).toContain("Final public answer")
    expect(serialized).toContain("Public docs")
    expect(serialized).not.toContain("HIDDEN_CHAIN_OF_THOUGHT")
    expect(serialized).not.toContain("RAW_TOOL_OUTPUT_SECRET")
    expect(serialized).not.toContain("cat ~/.ssh/id_rsa")
    expect(serialized).not.toContain("PRIVATE_ATTACHED_FILE_REF")
    expect(serialized).not.toContain("Private memory")
    expect(serialized).not.toContain("lark:ou_secret_sender")
    expect(serialized).not.toContain("agent-secret")
    expect(serialized).not.toContain("u-secret")
    expect(serialized).not.toContain("provider-token")
  })

  it("allows explicit opt-in to reasoning, tool details, metadata, and session config while still hiding sender identity", async () => {
    const richSession = {
      id: "s-pub",
      title: "Public chat",
      model: "claude-opus-4-6",
      systemPrompt: "OPTED_IN_PROMPT",
      workingDir: "/workspace/app",
      collaboration: { sharedSessionId: "room-1" },
    } as unknown as ChatSession

    sortBy.mockResolvedValueOnce([
      {
        id: "m-assistant",
        sessionId: "s-pub",
        role: "assistant",
        senderId: "lark:ou_must_never_leak",
        parts: [
          { type: "reasoning", text: "VISIBLE_REASONING" },
          {
            type: "tool-read",
            toolCallId: "tc-2",
            state: "output-available",
            input: { path: "README.md" },
            output: "VISIBLE_TOOL_OUT",
          },
          { type: "text", text: "Answer" },
        ],
        createdAt: 200,
      },
    ])

    await buildChatShare({
      format: "markdown",
      session: richSession,
      includeReasoning: true,
      includeToolDetails: true,
      includeMetadata: true,
      includeSessionConfig: true,
    })

    const passed = renderSingleExport.mock.calls[0][0] as {
      session: Record<string, unknown>
      messages: Array<Record<string, unknown>>
      includeMetadata?: boolean
    }
    expect(passed.includeMetadata).toBe(true)
    expect(passed.session.model).toBe("claude-opus-4-6")
    expect(passed.session.systemPrompt).toBe("OPTED_IN_PROMPT")
    expect(passed.session.workingDir).toBe("/workspace/app")
    expect(passed.session).not.toHaveProperty("collaboration")

    const serialized = JSON.stringify(passed.messages)
    expect(serialized).toContain("VISIBLE_REASONING")
    expect(serialized).toContain("VISIBLE_TOOL_OUT")
    expect(serialized).not.toContain("lark:ou_must_never_leak")
  })

  it("always strips prompt preambles for jsonl-chat and keeps includeSessionConfig independent of includeMetadata (#2)", async () => {
    const richSession = {
      id: "s-cfg",
      title: "Config test",
      systemPrompt: "ONLY_SYSTEM_PROMPT",
      workingDir: "/workspace/only-dir",
    } as unknown as ChatSession
    sortBy.mockResolvedValueOnce([
      {
        id: "m-preamble",
        sessionId: "s-cfg",
        role: "user",
        parts: [
          {
            type: "text",
            text: "<cognia_context_abcdef123456>\nContext the app attached to the user's message. The user's own message follows after the closing tag.\n\nHIDDEN_PREAMBLE_DOC\n</cognia_context_abcdef123456>\n\nPlain question",
          },
        ],
        createdAt: 1,
      },
    ])

    await buildChatShare({
      format: "jsonl-chat",
      session: richSession,
      includeToolDetails: true,
      includeMetadata: false,
      includeSessionConfig: true,
    })

    const passed = renderSingleExport.mock.calls[0][0] as {
      messages: Array<Record<string, unknown>>
      includeMetadata?: boolean
      includeSessionConfig?: boolean
    }
    expect(passed.includeMetadata).toBe(false)
    expect(passed.includeSessionConfig).toBe(true)
    expect(JSON.stringify(passed.messages)).toContain("Plain question")
    expect(JSON.stringify(passed.messages)).not.toContain("HIDDEN_PREAMBLE_DOC")
  })
})

describe("buildQuoteCardShare (S02)", () => {
  it("produces a chat-quote payload with valid Host projection proof", async () => {
    sortBy.mockResolvedValue([
      {
        id: "m-quote",
        sessionId: "s1",
        role: "assistant",
        parts: [{ type: "text", text: "Hello quoted world" }],
        createdAt: 100,
      },
    ])

    const build = await buildQuoteCardShare({
      sessionId: "s1",
      messageId: "m-quote",
      role: "assistant",
      authorName: "Amiya",
      text: "Hello quoted world",
      model: "opus",
      timestamp: new Date("2026-01-10T12:00:00Z"),
      sessionTitle: "My chat",
    })

    expect(build.payload.kind).toBe("chat-quote")
    expect(build.payload.data).toContain("Hello quoted world")
    await expect(assertPersonalShareSnapshot(build.payload)).resolves.toBeUndefined()
    expect(assertSharedSessionExport).toHaveBeenCalledWith(session)
  })

  it("withholds personal-marked message body, author, and tainted title on quote cards", async () => {
    const personalMsg = {
      id: "m-secret",
      sessionId: "s1",
      role: "user",
      metadata: {
        personalMarkVersion: 1,
        personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
      },
      parts: [{ type: "text", text: "TOP SECRET QUOTE" }],
      createdAt: 100,
    }
    sortBy.mockResolvedValue([personalMsg])
    getSession.mockResolvedValue({ ...session, title: "Secret Topic" })

    const build = await buildQuoteCardShare({
      sessionId: "s1",
      messageId: "m-secret",
      role: "user",
      authorName: "Alice",
      text: "TOP SECRET QUOTE",
      timestamp: new Date("2026-01-10T12:00:00Z"),
      sessionTitle: "Secret Topic",
    })

    expect(build.payload.title).toBe("Conversation")
    expect(build.payload.data).not.toContain("TOP SECRET QUOTE")
    expect(build.payload.data).not.toContain("Secret Topic")
    expect(build.payload.data).not.toContain("Alice")
    expect(build.payload.data).toContain("Withheld:")
    expect(build.sessionId).toBe("s1")
    await expect(assertPersonalShareSnapshot(build.payload)).resolves.toBeUndefined()
  })

  it("omits unpreviewed session titles and strips user authorName on anonymous quote cards (S02)", async () => {
    sortBy.mockResolvedValue([
      {
        id: "m-user",
        sessionId: "s1",
        role: "user",
        parts: [{ type: "text", text: "Hi there" }],
        createdAt: 100,
      },
    ])
    getSession.mockResolvedValue({ ...session, title: "Private Conversation Name" })

    const build = await buildQuoteCardShare({
      sessionId: "s1",
      messageId: "m-user",
      role: "user",
      authorName: "Real Person Name",
      text: "Hi there",
      timestamp: new Date("2026-01-10T12:00:00Z"),
    })

    expect(build.sessionId).toBe("s1")
    expect(build.payload.data).not.toContain("Private Conversation Name")
    expect(build.payload.data).not.toContain("Real Person Name")
    expect(build.payload.title).toBe("Cognia message card")
    await expect(assertPersonalShareSnapshot(build.payload)).resolves.toBeUndefined()
  })
})
