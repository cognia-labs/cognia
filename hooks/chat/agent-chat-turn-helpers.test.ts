jest.mock("@/lib/db/messages", () => ({
  ...jest.requireActual("@/lib/db/messages"),
  persistMessages: jest.fn().mockResolvedValue(undefined),
  persistStreamingMessages: jest.fn().mockResolvedValue(undefined),
}))
const mockRecordExternalAgentUsage = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/db/session-usage", () => ({
  ...jest.requireActual("@/lib/db/session-usage"),
  recordExternalAgentUsage: (...args: unknown[]) => mockRecordExternalAgentUsage(...args),
}))
const mockSessionProjects = new Map<string, string>()
jest.mock("@/lib/db/sessions", () => ({
  ...jest.requireActual("@/lib/db/sessions"),
  getSession: jest.fn(async (id: string) =>
    mockSessionProjects.has(id) ? { id, projectId: mockSessionProjects.get(id) } : undefined
  ),
}))

import type { SendContentBlock, SendOptions } from "@cognia/agent-config-types"
import { gateWorkbenchProviderPayload } from "@/lib/context-workbench/provider-payload"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"

import {
  asideContextForRegenerate,
  asideProviderHistoryMode,
  externalAsideTurnContent,
  userPromptText,
  rewriteUserPromptText,
  externalTurnPrompt,
  executePersonalExternalTurn,
  redirectSendToBundleAliases,
  resolveNativeTurnTarget,
  createExternalIdleEventConsumer,
} from "./agent-chat-turn-helpers"

describe("attachment prompt hook isolation", () => {
  const content = [
    { type: "text" as const, text: "PRIVATE ATTACHMENT BODY" },
    { type: "text" as const, text: "Summarize the report" },
    { type: "text" as const, text: "Unrelated appended context" },
  ]
  it("selects only the authored block after attachment provenance", () => {
    expect(userPromptText(content, 1)).toBe("Summarize the report")
    expect(userPromptText(content.slice(0, 1), 1)).toBe("")
  })
  it("rewrites only authored prose and preserves every attachment/context block", () => {
    expect(rewriteUserPromptText(content, "Rewritten request", 1)).toEqual([
      content[0],
      { type: "text", text: "Rewritten request" },
      content[2],
    ])
    expect(rewriteUserPromptText(content.slice(0, 1), "Do not replace the file", 1)).toEqual(
      content.slice(0, 1)
    )
    expect(rewriteUserPromptText("original", "new")).toBe("new")
  })
})

describe("externalTurnPrompt", () => {
  const doc = { type: "text" as const, text: "EXTRACTED REPORT BODY" }
  const typed = { type: "text" as const, text: "Summarize the report" }
  const link = { type: "text" as const, text: "Fetched page context" }
  const image: Extract<SendContentBlock, { type: "image" }> = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
  }
  const video: SendContentBlock = {
    type: "document",
    source: { type: "base64", media_type: "video/mp4", data: "AAAA" },
  }
  /** Nothing left out. */
  const none = { attachments: [], unnamed: 0 }

  it("sends a plain-string turn whole", () => {
    expect(externalTurnPrompt("fix the bug")).toEqual({
      request: "fix the bug",
      prompt: "fix the bug",
      images: [],
      omitted: none,
    })
  })

  it("reads the question past an extracted document and keeps the document ahead of it", () => {
    expect(externalTurnPrompt([doc, typed], 1)).toEqual({
      request: "Summarize the report",
      prompt: "EXTRACTED REPORT BODY\n\nSummarize the report",
      images: [],
      omitted: none,
    })
  })

  it("hands over an image beside its OCR text, by the attachment it came from", () => {
    const ocr = { type: "text" as const, text: "OCR LINES" }
    expect(externalTurnPrompt([image, ocr, doc, typed], 3)).toEqual({
      request: "Summarize the report",
      prompt: "OCR LINES\n\nEXTRACTED REPORT BODY\n\nSummarize the report",
      images: [{ block: image, attachment: 0 }],
      omitted: none,
    })
  })

  it("keeps provider lines in front and the fetched link context after the question", () => {
    const reply = { type: "text" as const, text: '[Replying to: "earlier"]' }
    expect(externalTurnPrompt([reply, doc, typed, link], 1, 1)).toEqual({
      request: "Summarize the report",
      prompt:
        '[Replying to: "earlier"]\n\nEXTRACTED REPORT BODY\n\nSummarize the report\n\nFetched page context',
      images: [],
      omitted: none,
    })
  })

  it("sends the question and its links when nothing is attached", () => {
    expect(externalTurnPrompt([typed, link], 0)).toEqual({
      request: "Summarize the report",
      prompt: "Summarize the report\n\nFetched page context",
      images: [],
      omitted: none,
    })
    expect(externalTurnPrompt([image, typed], 1)).toEqual({
      request: "Summarize the report",
      prompt: "Summarize the report",
      images: [{ block: image, attachment: 0 }],
      omitted: none,
    })
  })

  it("sends the attachment text alone when nothing was typed", () => {
    expect(externalTurnPrompt([doc], 1)).toEqual({
      request: "",
      prompt: "EXTRACTED REPORT BODY",
      images: [],
      omitted: none,
    })
  })

  it("names every frame of a sampled video by its one attachment", () => {
    const caption = { type: "text" as const, text: "Video: clip.mp4, 4 frames" }
    const frame = { ...image, source: { ...image.source, data: "frame" } }
    expect(externalTurnPrompt([caption, frame, frame, typed], 3).images).toEqual([
      { block: frame, attachment: 1 },
      { block: frame, attachment: 2 },
    ])
  })

  it("leaves out only blocks that are neither text nor an image, and ignores empty text", () => {
    expect(externalTurnPrompt([video, typed], 1).omitted).toEqual({ attachments: [0], unnamed: 0 })
    const result = externalTurnPrompt([typed, image, video, { type: "text", text: "  " }], 0)
    expect(result.omitted).toEqual({ attachments: [], unnamed: 1 })
    // An image no manifest names still goes, unnamed.
    expect(result.images).toEqual([{ block: image, attachment: null }])
    expect(result.prompt).toBe("Summarize the report")
  })
})

describe("redirectSendToBundleAliases", () => {
  // The owning workspace's two roots, as a canonical bundle checks them out.
  const lease = { primaryAlias: "/isolated/app", additionalAliases: ["/isolated/docs"] }
  const aliasesBySource = new Map([
    ["/repo", "/isolated/app"],
    ["/docs", "/isolated/docs"],
  ])
  const sourceSend: SendOptions = {
    model: "sonnet",
    cwd: "/repo",
    additionalDirectories: ["/docs"],
    trustedWorkspaceRoots: ["/repo", "/docs"],
  }
  /** What the sidecar honours: a trusted root that is also active for the send. */
  const honoured = (options: SendOptions) => {
    const active = [options.cwd, ...(options.additionalDirectories ?? [])]
    return (options.trustedWorkspaceRoots ?? []).filter((root) => active.includes(root))
  }

  it("moves the trust proof onto the aliases the send now runs in", () => {
    const redirected = redirectSendToBundleAliases(sourceSend, lease, aliasesBySource)

    expect(redirected).toEqual({
      model: "sonnet",
      cwd: "/isolated/app",
      additionalDirectories: ["/isolated/docs"],
      trustedWorkspaceRoots: ["/isolated/app", "/isolated/docs"],
    })
    // Without the remap the source paths are inactive and prove nothing, so
    // the sidecar refused every requested claudeAgentSdk skill or plugin.
    expect(honoured({ ...redirected, trustedWorkspaceRoots: ["/repo", "/docs"] })).toEqual([])
    expect(honoured(redirected)).toEqual(["/isolated/app", "/isolated/docs"])
  })

  it("grants an alias only the trust of the exact source root it checks out", () => {
    const redirected = redirectSendToBundleAliases(
      // "/docs" was never trusted; "/repo/packages/app" is a different root
      // from "/repo" and its grant was never given for "/isolated/app".
      { ...sourceSend, trustedWorkspaceRoots: ["/repo/packages/app", " /repo "] },
      lease,
      aliasesBySource
    )

    expect(redirected.trustedWorkspaceRoots).toEqual(["/repo/packages/app", "/isolated/app"])
    expect(honoured(redirected)).toEqual(["/isolated/app"])
  })

  it("keeps an aliased proof when the turn lease re-points the same bundle again", () => {
    const bound = redirectSendToBundleAliases(sourceSend, lease, aliasesBySource)
    const leased = redirectSendToBundleAliases(bound, lease, aliasesBySource)

    expect(leased.trustedWorkspaceRoots).toEqual(["/isolated/app", "/isolated/docs"])
  })

  it("moves the write boundary to the copies without granting any new roots", () => {
    const redirected = redirectSendToBundleAliases(
      {
        ...sourceSend,
        confinement: { enabled: true, roots: ["/repo", "/docs/guides", "/shared"] },
      },
      lease,
      aliasesBySource
    )

    expect(redirected.confinement).toEqual({
      enabled: true,
      roots: ["/isolated/app", "/isolated/docs/guides", "/shared"],
    })
    expect(redirectSendToBundleAliases(redirected, lease, aliasesBySource).confinement).toEqual(
      redirected.confinement
    )
  })

  it("keeps the directories the send named, moving the ones inside a checked-out root into it", () => {
    const redirected = redirectSendToBundleAliases(
      {
        ...sourceSend,
        // An @-referenced folder elsewhere, one inside the app checkout, a slash
        // command's path, the docs root itself, and the primary root again.
        additionalDirectories: ["/notes", "/repo/src", "/docs", "/shared/fixtures", "/repo"],
      },
      lease,
      aliasesBySource
    )

    expect(redirected.cwd).toBe("/isolated/app")
    expect(redirected.additionalDirectories).toEqual([
      "/isolated/docs",
      "/notes",
      "/isolated/app/src",
      "/shared/fixtures",
    ])
  })

  it("keeps a project root the bundle did not check out as it was", () => {
    const redirected = redirectSendToBundleAliases(
      { ...sourceSend, additionalDirectories: ["/docs"] },
      { primaryAlias: "/isolated/app", additionalAliases: [] },
      new Map([["/repo", "/isolated/app"]])
    )

    expect(redirected.additionalDirectories).toEqual(["/docs"])
  })

  it("adds no proof to a send that carried none", () => {
    const { trustedWorkspaceRoots: _dropped, ...untrusted } = sourceSend
    const redirected = redirectSendToBundleAliases(untrusted, lease, aliasesBySource)

    expect(redirected).not.toHaveProperty("trustedWorkspaceRoots")
    expect(redirected.cwd).toBe("/isolated/app")
  })
})

describe("native external session continuation", () => {
  beforeEach(() => {
    useAgentRuntimeStore.setState({
      runtimeRef: { kind: "external", agentId: "pi" },
      sessionRuntimeRefs: {},
      sessionExternalLinks: {},
    })
  })

  const link = (sessionId: string, agentId = "pi") =>
    useAgentRuntimeStore.getState().setSessionExternalLink("chat", { agentId, sessionId })
  const resolve = (
    input: Partial<Parameters<typeof resolveNativeTurnTarget>[0]> = {}
  ): ReturnType<typeof resolveNativeTurnTarget> =>
    resolveNativeTurnTarget({
      chatSessionId: "chat",
      agentId: "pi",
      canResume: async () => true,
      ...input,
    })
  const hosted = { agentId: "pi", nativeSessionId: "original-native" }

  it("continues the selected fork, whatever older bindings say", async () => {
    link("forked-native")
    await expect(
      resolve({ hosted, open: "opened", stored: "stored", imported: "imported" })
    ).resolves.toEqual({ sessionId: "forked-native", imported: false })
  })

  it("falls back through the tool host, the open session, the stored one and the import", async () => {
    link("cognia-gateway:task:session")
    const rest = { open: "opened", stored: "stored", imported: "imported" }
    await expect(resolve({ hosted, ...rest })).resolves.toMatchObject({
      sessionId: "original-native",
    })
    await expect(
      resolve({ hosted: { ...hosted, agentId: "codex" }, ...rest })
    ).resolves.toMatchObject({ sessionId: "opened" })
    await expect(resolve({ ...rest, open: undefined })).resolves.toMatchObject({
      sessionId: "stored",
      imported: false,
    })
    await expect(resolve({ imported: "imported" })).resolves.toEqual({
      sessionId: "imported",
      imported: true,
    })
    await expect(resolve({ stored: "cognia-gateway:task:session" })).resolves.toEqual({
      imported: false,
    })
  })

  it("still counts as the import once a turn has stored its session", async () => {
    await expect(resolve({ stored: "imported", imported: "imported" })).resolves.toEqual({
      sessionId: "imported",
      imported: true,
    })
  })

  it("answers none when that session is gone, instead of an older one", async () => {
    link("deleted")
    const canResume = jest.fn(async (id: string) => id !== "deleted")
    await expect(
      resolve({ hosted, stored: "stored", imported: "imported", canResume })
    ).resolves.toEqual({ imported: false })
    expect(canResume.mock.calls).toEqual([["deleted", "live"]])
  })
})

describe("autonomous external turns", () => {
  it("persists delayed output and scopes approval while ignoring ordinary delivery and old links", async () => {
    const { useChatStore } = await import("@/stores/chat/chat-store")
    const messagesDb = await import("@/lib/db/messages")
    const { SessionCoalescingRegistry } = await import("@/lib/chat/stream-coalescing")
    const persist = jest.mocked(messagesDb.persistMessages).mockClear()
    const persistStreaming = jest.mocked(messagesDb.persistStreamingMessages).mockClear()
    useAgentRuntimeStore.setState({
      runtimeRef: { kind: "external", agentId: "pi" },
      sessionRuntimeRefs: {},
      sessionExternalLinks: {},
    })
    useAgentRuntimeStore
      .getState()
      .setSessionExternalLink("idle-chat", { agentId: "pi", sessionId: "native-idle" })
    useChatStore.getState().replaceSessionMessages("idle-chat", [])
    const registry = new SessionCoalescingRegistry({
      onCommit: (id, messages) => useChatStore.getState().replaceSessionMessages(id, messages),
      onPersist: () => {},
      persistDelayMs: 0,
    })
    const consume = createExternalIdleEventConsumer("idle-chat", "pi", "native-idle", registry)
    const base = {
      sessionId: "native-idle",
      timestamp: new Date(),
      delivery: "out_of_band" as const,
    }
    try {
      await consume({ ...base, type: "session_start" })
      await consume({
        ...base,
        type: "content_block_start",
        role: "user",
        messageId: "extension-user",
        block: { type: "text", text: "background request" },
      })
      await consume({
        ...base,
        type: "message_delta",
        delta: { type: "text", text: "delayed answer" },
      })
      await consume({
        ...base,
        delivery: undefined,
        type: "message_delta",
        delta: { type: "text", text: "duplicate" },
      })
      await consume({
        ...base,
        type: "permission_request",
        request: {
          id: "idle-approve",
          toolInfo: {
            id: "bash",
            name: "bash",
            description: "Run shell",
            parameters: { type: "object" },
          },
        },
      })
      expect(
        useChatStore
          .getState()
          .sessions["idle-chat"].pendingApprovals.some(
            (approval) =>
              approval.sessionId === "idle-chat" && approval.requestId.includes("idle-approve")
          )
      ).toBe(true)
      await consume({ ...base, type: "done", success: true })
      expect(persist).toHaveBeenCalledWith(
        "idle-chat",
        expect.arrayContaining([
          expect.objectContaining({
            role: "user",
            parts: [expect.objectContaining({ type: "text", text: "background request" })],
            // Out-of-band input the runtime reported, never the person's
            // instruction (ADR-0239).
            metadata: { automatedTurn: { producer: "external-runtime" } },
          }),
          expect.objectContaining({
            role: "assistant",
            parts: [expect.objectContaining({ type: "text", text: "delayed answer" })],
          }),
        ])
      )
      expect(useChatStore.getState().sessions["idle-chat"].status).toBe("idle")
      const count = persist.mock.calls.length
      useAgentRuntimeStore
        .getState()
        .setSessionExternalLink("idle-chat", { agentId: "pi", sessionId: "forked" })
      await consume({ ...base, type: "session_start" })
      await consume({
        ...base,
        type: "message_delta",
        delta: { type: "text", text: "old process" },
      })
      await consume({ ...base, type: "done", success: true })
      expect(persist).toHaveBeenCalledTimes(count)
    } finally {
      persist.mockClear()
      persistStreaming.mockClear()
      registry.release("idle-chat")
    }
  })
  it.each([
    ["native-own", "agent"],
    ["cognia-gateway:task-x", "cognia"],
  ] as const)(
    "books a runtime-owned turn on %s as paid by %s, in the conversation's workspace (F02)",
    async (nativeSessionId, payer) => {
      const { useChatStore } = await import("@/stores/chat/chat-store")
      const { SessionCoalescingRegistry } = await import("@/lib/chat/stream-coalescing")
      mockRecordExternalAgentUsage.mockClear()
      mockSessionProjects.set("usage-chat", "proj-usage")
      useAgentRuntimeStore.setState({
        runtimeRef: { kind: "external", agentId: "pi" },
        sessionRuntimeRefs: {},
        sessionExternalLinks: {},
      })
      useAgentRuntimeStore
        .getState()
        .setSessionExternalLink("usage-chat", { agentId: "pi", sessionId: nativeSessionId })
      useChatStore.getState().replaceSessionMessages("usage-chat", [])
      const registry = new SessionCoalescingRegistry({
        onCommit: (id, messages) => useChatStore.getState().replaceSessionMessages(id, messages),
        onPersist: () => {},
        persistDelayMs: 0,
      })
      const consume = createExternalIdleEventConsumer("usage-chat", "pi", nativeSessionId, registry)
      const base = {
        sessionId: nativeSessionId,
        timestamp: new Date(),
        delivery: "out_of_band" as const,
      }
      const tokenUsage = { promptTokens: 10, completionTokens: 4, totalTokens: 14 }
      try {
        await consume({ ...base, type: "session_start" })
        await consume({ ...base, type: "message_delta", delta: { type: "text", text: "hi" } })
        await consume({ ...base, type: "done", success: true, tokenUsage })
        expect(mockRecordExternalAgentUsage).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: "usage-chat",
            usage: tokenUsage,
            payer,
            providerId: "cognia:external-agent:pi",
            projectId: "proj-usage",
          })
        )
      } finally {
        mockSessionProjects.clear()
        registry.release("usage-chat")
      }
    }
  )
  it("flushes a detached autonomous reply and refuses late events", async () => {
    const { useChatStore } = await import("@/stores/chat/chat-store")
    const { SessionCoalescingRegistry } = await import("@/lib/chat/stream-coalescing")
    useAgentRuntimeStore.setState({
      runtimeRef: { kind: "external", agentId: "pi" },
      sessionRuntimeRefs: {},
      sessionExternalLinks: {},
    })
    useAgentRuntimeStore
      .getState()
      .setSessionExternalLink("detach-chat", { agentId: "pi", sessionId: "detached-native" })
    useChatStore.getState().replaceSessionMessages("detach-chat", [])
    const persist = jest.fn()
    const registry = new SessionCoalescingRegistry({
      onCommit: (id, messages) => useChatStore.getState().replaceSessionMessages(id, messages),
      onPersist: persist,
      persistDelayMs: 10000,
    })
    const consume = createExternalIdleEventConsumer(
      "detach-chat",
      "pi",
      "detached-native",
      registry
    )
    const base = {
      delivery: "out_of_band" as const,
      sessionId: "detached-native",
      timestamp: new Date(),
    }
    await consume({ ...base, type: "session_start" })
    await consume({
      ...base,
      type: "message_delta",
      delta: { type: "text", text: "retained partial" },
    })
    expect(persist).not.toHaveBeenCalled()
    await consume.dispose()
    expect(persist).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().sessions["detach-chat"].messages[0].parts).toEqual([
      expect.objectContaining({ type: "text", text: "retained partial" }),
    ])
    await consume({ ...base, type: "message_delta", delta: { type: "text", text: "discard late" } })
    expect(persist).toHaveBeenCalledTimes(1)
  })
})

describe("aside provider-history ownership", () => {
  it("uses incremental context only for native SDK resumes", () => {
    expect(asideProviderHistoryMode({}, false)).toBe("sdk-resume")
    expect(asideProviderHistoryMode({ provider: "anthropic" }, false)).toBe("sdk-resume")
  })
  it("rebuilds every standalone turn, including Anthropic API turns", () => {
    expect(asideProviderHistoryMode({ provider: "anthropic" }, true)).toBe("rebuild")
    expect(asideProviderHistoryMode({ provider: "openai" }, true)).toBe("rebuild")
  })
  it("rebuilds retained AI SDK loops so permission grants and full context stay current", () => {
    expect(
      asideProviderHistoryMode({ provider: "openai", expectedRuntimeSessionId: "retained" }, false)
    ).toBe("rebuild")
    expect(
      asideProviderHistoryMode(
        { provider: "anthropic", execution: { runtimeAdapter: "ai-sdk" } } as SendOptions,
        false
      )
    ).toBe("rebuild")
  })
})

it("reuses provider-only context only for the same regenerated user turn", () => {
  const captured = { messageId: "user-a", context: "original parent", header: "reference" }
  expect(asideContextForRegenerate(captured, "user-a")).toBe(captured)
  // Live steering or a send from another window can replace the latest user row.
  expect(asideContextForRegenerate(captured, "user-b")).toBeUndefined()
  expect(asideContextForRegenerate(captured, undefined)).toBeUndefined()
})

it("sends full parent snapshots on external lanes without borrowing the SDK cursor", () => {
  expect(
    asideProviderHistoryMode(
      { execution: { runtimeAdapter: "external" } } as unknown as SendOptions,
      false
    )
  ).toBe("rebuild")
})

it("fails closed if a non-direct runtime escapes aside routing", () => {
  expect(asideProviderHistoryMode({ routerFusionRun: {} } as SendOptions, false)).toBe(
    "unsupported"
  )
})

it("delivers side-question framing to external prompts without changing transcript content", () => {
  const typed = [{ type: "text" as const, text: "Explain this function" }]
  const content = externalAsideTurnContent(typed, true)
  const turn = externalTurnPrompt(content, 0, 1)
  expect(typed).toEqual([{ type: "text", text: "Explain this function" }])
  expect(turn.request).toBe("Explain this function")
  expect(turn.prompt).toContain("[Side chat]")
  expect(turn.prompt).toContain("reference material only")
  expect(turn.prompt).toContain("enable editing")
  expect(externalAsideTurnContent("Explain this function", false)).not.toContain("enable editing")
})

it("gates the full external side-chat prompt while leaving the typed transcript untouched", () => {
  const typed = [{ type: "text" as const, text: "Explain the report from jane@example.com" }]
  const gated = gateWorkbenchProviderPayload(
    { content: externalAsideTurnContent(typed, true), messages: [], sendOptions: {} },
    "Parent contact jane@example.com",
    "Main conversation — reference only"
  )
  const turn = externalTurnPrompt(gated.content, 0, 2)
  expect(turn.prompt).toContain("[Main conversation — reference only]")
  expect(turn.prompt).toContain("[Side chat]")
  expect(turn.prompt).not.toContain("jane@example.com")
  expect(typed[0].text).toContain("jane@example.com")
})

it("R10 external chat dispatch binds the exact Host run without changing prompt or options", async () => {
  const { personalEgressOptionsSource } = await import("@/lib/execution/personal-egress")
  const options = {
    agentId: "external",
    context: { custom: { conversationHistory: "clean history" } },
  }
  const execute = jest.fn(async (_prompt: string, _options: typeof options) => "done")
  const source = { sessionId: "chat", executionRunId: "host-chat-run" }
  await expect(executePersonalExternalTurn(execute, "next", options, source)).resolves.toBe("done")
  expect(execute).toHaveBeenCalledWith("next", options)
  expect(personalEgressOptionsSource(execute.mock.calls[0]?.[1])).toBe(source)
  expect(options).toEqual({
    agentId: "external",
    context: { custom: { conversationHistory: "clean history" } },
  })
})
