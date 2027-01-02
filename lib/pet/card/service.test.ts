/** @jest-environment jsdom */
import type { PendingApproval } from "@cognia/agent-config-types"
import { isSessionOpen } from "@/lib/chat/steer-runtime"
import { LiveVoiceCallError } from "@/lib/runtime/live-voice-call"
import { useChatStore } from "@/stores/chat/chat-store"

import {
  PET_CARD_PANE_ID,
  PET_CARD_PRESENCE_TTL_MS,
  PET_CARD_SOURCE,
  type PetCardRequest,
} from "./protocol"
import {
  createPetCardService,
  type PetCardOutgoing,
  type PetCardSendOutcome,
  type PetCardServiceDeps,
} from "./service"

const req = <R extends Omit<PetCardRequest, "requestId" | "source">>(body: R, requestId = "r1") =>
  ({ requestId, source: PET_CARD_SOURCE, ...body }) as unknown as PetCardRequest

const approval = (overrides: Partial<PendingApproval> = {}): PendingApproval => ({
  sessionId: "c1",
  requestId: "a1",
  toolUseID: "t1",
  toolName: "Bash",
  input: {},
  ...overrides,
})

function makeDeps(overrides: Partial<PetCardServiceDeps> = {}) {
  let current: string | null = "c1"
  const held: string[] = []
  const timers: Array<{ run: () => void; ms: number; cleared: boolean }> = []
  const deps: PetCardServiceDeps = {
    conversationId: () => current,
    snapshot: jest.fn(async () => ({
      pet: null,
      conversationId: current,
      dndUntil: null,
      state: null,
      approvals: [],
      liveTail: [],
      offerShortcut: false,
      call: "ready" as const,
      activity: { rows: [], counts: { "needs-you": 0, unread: 0, working: 0 } },
      dictation: { source: "browser" as const, language: "en-US", ready: true, autoFormat: false },
    })),
    readTimeline: jest.fn(async () => ({ items: [] }) as never),
    takeMessageTarget: jest.fn(() => "m"),
    locateMessage: jest.fn(async () => ({ found: true, revision: 2 })),
    readTurnMessages: jest.fn(async () => ({ messages: [] }) as never),
    readMedia: jest.fn(async () => null),
    send: jest.fn(async () => "accepted" as const),
    prepareAttachment: jest.fn(async ({ file }) => ({ ok: true as const, value: file.name })),
    attachmentChanged: jest.fn(),
    dictations: {
      start: jest.fn(),
      audio: jest.fn(() => true),
      stop: jest.fn(async () => "hello"),
      cancel: jest.fn(),
    },
    calls: {
      prepare: jest.fn(async () => ({ candidates: [] }) as never),
      openSession: jest.fn(async () => ({}) as never),
      decideTool: jest.fn(async () => ({ approved: true })),
      runTool: jest.fn(async () => ({ result: 1 })),
      cancelTool: jest.fn(async () => undefined),
      decideHandOver: jest.fn(async () => ({ say: "Ready." })),
      save: jest.fn(async () => undefined),
      report: jest.fn(async () => undefined),
      end: jest.fn(async () => undefined),
      drop: jest.fn(),
    },
    persona: jest.fn(async () => "You are Pebble."),
    openActivity: jest.fn(async () => true),
    clearActivity: jest.fn(async () => undefined),
    formatDictation: jest.fn(async (_id: string, text: string) => `${text}.`),
    stop: jest.fn(async () => "stopped" as const),
    pendingApproval: jest.fn(() => approval()),
    answerApproval: jest.fn(async () => true),
    dismissApproval: jest.fn(() => true),
    markRead: jest.fn(async () => {}),
    clear: jest.fn(async () => ({ conversationId: "c2", previousConversationKept: false })),
    openInMain: jest.fn(async () => {}),
    answerShortcutOffer: jest.fn(async () => {}),
    openSource: jest.fn(async () => {}),
    stopSource: jest.fn(async () => {}),
    topicStanding: jest.fn(async () => "open" as const),
    answerTopic: jest.fn(async (_topic: string, watch: boolean) =>
      watch ? ("watching" as const) : ("declined" as const)
    ),
    pickerOptions: jest.fn(async () => ({ characters: [] })),
    choosePet: jest.fn(async () => "c3"),
    holdPane: jest.fn((id: string) => held.push(id)),
    releasePane: jest.fn((id: string) => {
      const index = held.indexOf(id)
      if (index >= 0) held.splice(index, 1)
    }),
    setTimer: (run, ms) => {
      const timer = { run, ms, cleared: false }
      timers.push(timer)
      return timer
    },
    clearTimer: (handle) => {
      ;(handle as { cleared: boolean }).cleared = true
    },
    ...overrides,
  }
  return {
    deps,
    held,
    timers,
    setConversation: (id: string | null) => {
      current = id
    },
    fireLatestTimer: () => {
      const timer = [...timers].reverse().find((entry) => !entry.cleared)
      timer?.run()
    },
  }
}

describe("createPetCardService", () => {
  it("refuses a request for a conversation that is not the pet's", async () => {
    const { deps, setConversation } = makeDeps()
    const service = createPetCardService(deps)
    await expect(service.handle(req({ kind: "abort", conversationId: "other" }))).resolves.toEqual({
      ok: false,
      error: "conversation-changed",
    })
    setConversation(null)
    await expect(
      service.handle(
        req({ kind: "send", conversationId: "c1", clientRequestId: "x", text: "hi" }, "r2")
      )
    ).resolves.toEqual({ ok: false, error: "no-pet" })
    expect(deps.send).not.toHaveBeenCalled()
  })

  it("sends once per clientRequestId and lets a refused send be tried again", async () => {
    const send = jest.fn<Promise<PetCardSendOutcome>, [string, PetCardOutgoing<unknown>]>()
    send.mockResolvedValueOnce("busy").mockResolvedValue("accepted")
    const { deps } = makeDeps({ send })
    const service = createPetCardService(deps)
    const body = { kind: "send", conversationId: "c1", clientRequestId: "x", text: "hi" } as const
    await expect(service.handle(req(body, "r1"))).resolves.toEqual({ ok: false, error: "busy" })
    await expect(service.handle(req(body, "r2"))).resolves.toEqual({
      ok: true,
      value: { accepted: true },
    })
    await expect(service.handle(req(body, "r3"))).resolves.toEqual({
      ok: true,
      value: { accepted: true },
    })
    expect(send).toHaveBeenCalledTimes(2)
  })

  it("maps the send outcomes", async () => {
    for (const [outcome, error] of [
      ["unavailable", "unavailable"],
      ["refused", "failed"],
    ] as const) {
      const { deps } = makeDeps({ send: jest.fn(async () => outcome) })
      const service = createPetCardService(deps)
      await expect(
        service.handle(
          req({ kind: "send", conversationId: "c1", clientRequestId: "x", text: "hi" })
        )
      ).resolves.toEqual({ ok: false, error })
    }
  })

  const chunk = (requestId: string, overrides: object = {}) =>
    req(
      {
        kind: "attachmentChunk",
        conversationId: "c1",
        uploadId: "u1",
        name: "a.txt",
        mediaType: "text/plain",
        size: 2,
        index: 0,
        bytes: new Uint8Array([1, 2]),
        ...overrides,
      } as never,
      requestId
    )
  const withFile = (extra: object = {}) =>
    ({
      kind: "send",
      conversationId: "c1",
      clientRequestId: "x",
      text: "",
      attachments: ["u1"],
      ...extra,
    }) as never

  it("sends the files it prepared once, and lets them go when the send landed", async () => {
    const { deps } = makeDeps()
    const service = createPetCardService(deps)
    await expect(service.handle(chunk("r1"))).resolves.toEqual({
      ok: true,
      value: { state: { status: "preparing" } },
    })
    expect(deps.attachmentChanged).toHaveBeenCalledWith("u1", { status: "ready" })
    await expect(service.handle(req(withFile(), "r2"))).resolves.toMatchObject({ ok: true })
    expect(deps.send).toHaveBeenCalledWith("c1", {
      text: "",
      attachments: ["a.txt"],
      confirmedLarge: false,
    })
    // The same send asked again answers from the record, though the file is gone.
    await expect(service.handle(req(withFile(), "r3"))).resolves.toMatchObject({ ok: true })
    expect(deps.send).toHaveBeenCalledTimes(1)
    await expect(service.handle(req(withFile({ clientRequestId: "y" }), "r4"))).resolves.toEqual({
      ok: false,
      error: "attachment-missing",
    })
  })

  it("asks about a large send, keeping its files for the confirmed one", async () => {
    const send = jest
      .fn<Promise<PetCardSendOutcome>, [string, PetCardOutgoing<unknown>]>()
      .mockResolvedValueOnce({ largeTokens: 24_000.4 })
      .mockResolvedValueOnce("attachment-rejected")
      .mockResolvedValue("accepted")
    const service = createPetCardService(makeDeps({ send }).deps)
    await service.handle(chunk("r1"))
    await expect(service.handle(req(withFile(), "r2"))).resolves.toEqual({
      ok: false,
      error: "attachments-large",
      code: "24001",
    })
    await expect(service.handle(req(withFile(), "r3"))).resolves.toEqual({
      ok: false,
      error: "attachment-rejected",
    })
    await expect(
      service.handle(req(withFile({ confirmedLarge: true }), "r4"))
    ).resolves.toMatchObject({ ok: true })
    expect(send.mock.calls[2]![1].confirmedLarge).toBe(true)
  })

  it("lets files go when removed, with the card's lease and with the conversation", async () => {
    const { deps, fireLatestTimer } = makeDeps()
    const service = createPetCardService(deps)
    const missing = { ok: false, error: "attachment-missing" }
    await service.handle(chunk("r1"))
    await service.handle(req({ kind: "attachmentDiscard", uploadId: "u1" } as never, "r2"))
    await expect(service.handle(req(withFile(), "r3"))).resolves.toEqual(missing)

    await service.handle(req({ kind: "presence" }, "r4"))
    await service.handle(chunk("r5"))
    fireLatestTimer()
    await expect(service.handle(req(withFile(), "r6"))).resolves.toEqual(missing)

    await service.handle(chunk("r7"))
    service.conversationChanged("c1")
    await expect(service.handle(req(withFile(), "r8"))).resolves.toEqual(missing)
    await expect(service.handle(chunk("r9", { conversationId: "other" }))).resolves.toEqual({
      ok: false,
      error: "conversation-changed",
    })
    // A chunk of a file this window never started.
    await expect(service.handle(chunk("r10", { uploadId: "u9", index: 1 }))).resolves.toEqual(
      missing
    )
  })

  it("runs a dictation, and says with the engine's code why one failed", async () => {
    const { deps } = makeDeps()
    const service = createPetCardService(deps)
    const samples = new Float32Array(4)
    const audio = { kind: "dictationAudio", dictationId: "d", sampleRate: 16_000, samples } as const
    await expect(
      service.handle(req({ kind: "dictationStart", conversationId: "c1", dictationId: "d" }, "r1"))
    ).resolves.toEqual({ ok: true, value: { started: true } })
    await expect(service.handle(req(audio, "r2"))).resolves.toMatchObject({ ok: true })
    expect(deps.dictations.audio).toHaveBeenCalledWith("d", 16_000, samples)
    await expect(
      service.handle(req({ kind: "dictationStop", dictationId: "d" }, "r3"))
    ).resolves.toEqual({ ok: true, value: { text: "hello" } })
    await expect(
      service.handle(req({ kind: "dictationFormat", conversationId: "c1", text: "hi" }, "r4"))
    ).resolves.toEqual({ ok: true, value: { text: "hi." } })

    jest.mocked(deps.dictations.audio).mockReturnValue(false)
    await expect(service.handle(req(audio, "r5"))).resolves.toEqual({
      ok: false,
      error: "not-found",
    })
    jest
      .mocked(deps.dictations.stop)
      .mockRejectedValue(Object.assign(new Error(), { code: "dictation-provider-failed" }))
    await expect(
      service.handle(req({ kind: "dictationStop", dictationId: "d" }, "r6"))
    ).resolves.toEqual({ ok: false, error: "dictation", code: "dictation-provider-failed" })
    await service.handle(req({ kind: "dictationCancel", dictationId: "d" }, "r7"))
    expect(deps.dictations.cancel).toHaveBeenLastCalledWith("d")
    // The card gone: its microphone is not listened to any more.
    service.dispose()
    expect(deps.dictations.cancel).toHaveBeenLastCalledWith()
  })

  it("goes to a delivery's source, or stops it", async () => {
    const { deps } = makeDeps()
    const service = createPetCardService(deps)
    const from = { kind: "plugin", id: "p", name: "News" } as const
    await service.handle(req({ kind: "deliverySource", from, action: "open" }, "r1"))
    expect(deps.openSource).toHaveBeenCalledWith(from)
    expect(deps.stopSource).not.toHaveBeenCalled()
    await expect(
      service.handle(req({ kind: "deliverySource", from, action: "stop" }, "r2"))
    ).resolves.toEqual({ ok: true, value: { done: true } })
    expect(deps.stopSource).toHaveBeenCalledWith(from)
  })

  it("reads and answers an offered topic", async () => {
    const { deps } = makeDeps()
    const service = createPetCardService(deps)
    const ask = (requestId: string, watch?: boolean) =>
      service.handle(
        req(
          { kind: "watchTopic", topic: "curling", ...(watch === undefined ? {} : { watch }) },
          requestId
        )
      )
    await expect(ask("r1")).resolves.toEqual({ ok: true, value: { standing: "open" } })
    await expect(ask("r2", false)).resolves.toEqual({ ok: true, value: { standing: "declined" } })
    await expect(ask("r3", true)).resolves.toEqual({ ok: true, value: { standing: "watching" } })
    expect(deps.topicStanding).toHaveBeenCalledTimes(1)
  })

  it("answers a retried request id from the record: a retried clear clears once", async () => {
    const { deps } = makeDeps()
    const service = createPetCardService(deps)
    const clear = req({ kind: "clear", conversationId: "c1", confirm: true }, "same")
    const first = await service.handle(clear)
    const second = await service.handle(clear)
    expect(second).toEqual(first)
    expect(deps.clear).toHaveBeenCalledTimes(1)
  })

  it("answers approvals, refusing a settled one and a standing grant where none is offered", async () => {
    const pendingApproval = jest
      .fn<PendingApproval | null, [string, string]>()
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(approval({ suppressAlwaysAllowRule: true }))
      .mockReturnValue(approval())
    const { deps } = makeDeps({ pendingApproval })
    const service = createPetCardService(deps)
    const body = (decision: "allow" | "allow_always" | "deny", id: string) =>
      req({ kind: "approve", conversationId: "c1", approvalRequestId: "a1", decision }, id)
    await expect(service.handle(body("allow", "1"))).resolves.toEqual({
      ok: false,
      error: "already-resolved",
    })
    await expect(service.handle(body("allow_always", "2"))).resolves.toEqual({
      ok: false,
      error: "not-permitted",
    })
    await expect(
      service.handle(
        req(
          {
            kind: "approve",
            conversationId: "c1",
            approvalRequestId: "a1",
            decision: "deny",
            message: "back it up first",
          },
          "3"
        )
      )
    ).resolves.toEqual({ ok: true, value: { answered: true } })
    expect(deps.answerApproval).toHaveBeenCalledWith(approval(), "deny", {
      message: "back it up first",
    })
  })

  it("reports a missing chat runtime as unavailable", async () => {
    const { deps } = makeDeps({
      answerApproval: jest.fn(async () => false),
      stop: jest.fn(async () => "unavailable" as const),
    })
    const service = createPetCardService(deps)
    await expect(
      service.handle(
        req(
          { kind: "approve", conversationId: "c1", approvalRequestId: "a1", decision: "allow" },
          "1"
        )
      )
    ).resolves.toEqual({ ok: false, error: "unavailable" })
    await expect(
      service.handle(req({ kind: "abort", conversationId: "c1" }, "2"))
    ).resolves.toEqual({
      ok: false,
      error: "unavailable",
    })
  })

  it("stops a running turn and treats an idle one as nothing to stop", async () => {
    const stop = jest.fn<Promise<"stopped" | "idle" | "unavailable">, [string]>()
    stop.mockResolvedValueOnce("stopped").mockResolvedValueOnce("idle")
    const service = createPetCardService(makeDeps({ stop }).deps)
    await expect(
      service.handle(req({ kind: "abort", conversationId: "c1" }, "1"))
    ).resolves.toEqual({
      ok: true,
      value: { stopped: true },
    })
    await expect(
      service.handle(req({ kind: "abort", conversationId: "c1" }, "2"))
    ).resolves.toEqual({
      ok: true,
      value: { stopped: false },
    })
  })

  it("scopes a one-time target and its transcript lookup to the pet's current conversation", async () => {
    const { deps } = makeDeps()
    const service = createPetCardService(deps)
    const take = { kind: "takeMessageTarget", conversationId: "c1" } as const
    const locate = { kind: "locateMessage", conversationId: "c1", messageId: "m" } as const
    for (const request of [take, locate]) {
      await expect(
        service.handle(req({ ...request, conversationId: "wrong" }, request.kind))
      ).resolves.toMatchObject({ ok: false, error: "conversation-changed" })
    }
    expect(deps.takeMessageTarget).not.toHaveBeenCalled()
    expect(deps.locateMessage).not.toHaveBeenCalled()
    const first = req(take, "take")
    await expect(service.handle(first)).resolves.toEqual({ ok: true, value: { messageId: "m" } })
    await service.handle(first)
    expect(deps.takeMessageTarget).toHaveBeenCalledTimes(1)
    await expect(service.handle(req(locate, "locate"))).resolves.toEqual({
      ok: true,
      value: { found: true, revision: 2 },
    })
    expect(deps.locateMessage).toHaveBeenCalledWith({ sessionId: "c1", messageId: "m" })
  })

  it("passes a transcript read's code through, and fails other errors", async () => {
    const { deps } = makeDeps({
      readTimeline: jest
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error("stale"), { code: "TRANSCRIPT_STALE" }))
        .mockRejectedValueOnce(new Error("disk")),
    })
    const service = createPetCardService(deps)
    await expect(service.handle(req({ kind: "timeline", conversationId: "c1" }))).resolves.toEqual({
      ok: false,
      error: "transcript",
      code: "TRANSCRIPT_STALE",
    })
    await expect(service.handle(req({ kind: "timeline", conversationId: "c1" }))).resolves.toEqual({
      ok: false,
      error: "failed",
    })
    expect(deps.readTimeline).toHaveBeenCalledWith({ sessionId: "c1", direction: "backward" })
  })

  it("reads turn details and media for the pet conversation only", async () => {
    const { deps } = makeDeps()
    const service = createPetCardService(deps)
    await service.handle(
      req({
        kind: "turnMessages",
        conversationId: "c1",
        request: { turnKey: "t", revision: 1, detailRevision: 1 },
      })
    )
    expect(deps.readTurnMessages).toHaveBeenCalledWith({
      turnKey: "t",
      revision: 1,
      detailRevision: 1,
      sessionId: "c1",
    })
    await expect(
      service.handle(req({ kind: "media", conversationId: "c1", hash: "h", variant: "thumbnail" }))
    ).resolves.toEqual({ ok: false, error: "not-found" })
  })

  it("dismisses only an interrupted notice", async () => {
    const dismissApproval = jest.fn().mockReturnValueOnce(true).mockReturnValueOnce(false)
    const service = createPetCardService(makeDeps({ dismissApproval }).deps)
    const body = { kind: "dismissApproval", conversationId: "c1", approvalRequestId: "a1" } as const
    await expect(service.handle(req(body, "1"))).resolves.toEqual({
      ok: true,
      value: { dismissed: true },
    })
    await expect(service.handle(req(body, "2"))).resolves.toEqual({
      ok: false,
      error: "already-resolved",
    })
  })

  it("marks read through the watermark, picks pets and opens the main window", async () => {
    const { deps } = makeDeps()
    const service = createPetCardService(deps)
    await service.handle(req({ kind: "markRead", conversationId: "c1", readThrough: 40 }, "1"))
    expect(deps.markRead).toHaveBeenCalledWith("c1", 40)
    await expect(
      service.handle(req({ kind: "choosePet", choice: { characterId: "ch" } }, "2"))
    ).resolves.toEqual({ ok: true, value: { conversationId: "c3" } })
    await service.handle(req({ kind: "openInMain", target: "conversation" }, "3"))
    expect(deps.openInMain).toHaveBeenCalledWith("conversation")
    await expect(service.handle(req({ kind: "pickerOptions" }, "4"))).resolves.toEqual({
      ok: true,
      value: { characters: [] },
    })
  })

  it("records the answer to the shortcut offer once per request", async () => {
    const { deps } = makeDeps()
    const service = createPetCardService(deps)
    const answer = req({ kind: "answerShortcutOffer", take: true }, "offer")
    await expect(service.handle(answer)).resolves.toEqual({ ok: true, value: { answered: true } })
    await expect(service.handle(answer)).resolves.toEqual({ ok: true, value: { answered: true } })
    expect(deps.answerShortcutOffer).toHaveBeenCalledTimes(1)
    expect(deps.answerShortcutOffer).toHaveBeenCalledWith(true)
  })

  it("holds the pet conversation while the card's lease runs and follows it on a change", async () => {
    const { deps, held, timers, fireLatestTimer } = makeDeps()
    const service = createPetCardService(deps)
    await expect(service.handle(req({ kind: "presence" }, "p1"))).resolves.toEqual({
      ok: true,
      value: { held: true },
    })
    expect(held).toEqual(["c1"])
    expect(timers.at(-1)?.ms).toBe(PET_CARD_PRESENCE_TTL_MS)
    // A renewal re-arms the lease without holding twice.
    await service.handle(req({ kind: "presence" }, "p2"))
    expect(held).toEqual(["c1"])
    service.conversationChanged("c2")
    expect(held).toEqual(["c2"])
    expect(service.isHeld()).toBe(true)
    fireLatestTimer()
    expect(held).toEqual([])
    expect(service.isHeld()).toBe(false)
  })

  it("drops the hold when the card leaves, the pet goes, or the service stops", async () => {
    const { deps, held, setConversation } = makeDeps()
    const service = createPetCardService(deps)
    await service.handle(req({ kind: "presence" }, "p1"))
    await service.handle(req({ kind: "presence", leaving: true }, "p2"))
    expect(held).toEqual([])
    await service.handle(req({ kind: "presence" }, "p3"))
    service.conversationChanged(null)
    expect(held).toEqual([])
    setConversation(null)
    await expect(service.handle(req({ kind: "presence" }, "p4"))).resolves.toEqual({
      ok: true,
      value: { held: false },
    })
    setConversation("c1")
    await service.handle(req({ kind: "presence" }, "p5"))
    service.dispose()
    expect(held).toEqual([])
    await expect(service.handle(req({ kind: "snapshot" }, "p6"))).resolves.toEqual({
      ok: false,
      error: "unavailable",
    })
  })

  it("answers failed when a dependency throws", async () => {
    const { deps } = makeDeps({
      snapshot: jest.fn(async () => {
        throw new Error("db")
      }),
    })
    await expect(createPetCardService(deps).handle(req({ kind: "snapshot" }))).resolves.toEqual({
      ok: false,
      error: "failed",
    })
  })
})

describe("the card's hold keeps approvals from being auto-denied", () => {
  afterEach(() => {
    useChatStore.getState().releasePane("pet-chat", PET_CARD_PANE_ID)
  })

  it("makes the pet conversation open while the lease runs, and not after it lapses", async () => {
    let lapse: (() => void) | null = null
    const service = createPetCardService(
      makeDeps({
        conversationId: () => "pet-chat",
        holdPane: (id) => useChatStore.getState().retainPane(id, PET_CARD_PANE_ID),
        releasePane: (id) => useChatStore.getState().releasePane(id, PET_CARD_PANE_ID),
        setTimer: (run) => {
          lapse = run
          return 1
        },
        clearTimer: () => {},
      }).deps
    )
    // Without the card, a permission request from the pet conversation would
    // be denied as "not open" (`hooks/chat/agent-chat-events.ts`).
    expect(isSessionOpen("pet-chat")).toBe(false)
    await service.handle(req({ kind: "presence" }))
    expect(isSessionOpen("pet-chat")).toBe(true)
    lapse!()
    expect(isSessionOpen("pet-chat")).toBe(false)
    service.dispose()
  })
})

describe("the activity tray", () => {
  it("opens a row, or says it is gone", async () => {
    const { deps } = makeDeps({ openActivity: jest.fn(async (rowId) => rowId === "run:1") })
    const service = createPetCardService(deps)
    await expect(
      service.handle(req({ kind: "openActivity", rowId: "run:1" } as never))
    ).resolves.toEqual({ ok: true, value: { opened: true } })
    await expect(
      service.handle(req({ kind: "openActivity", rowId: "run:2" } as never, "r2"))
    ).resolves.toEqual({ ok: false, error: "not-found" })
  })

  it("marks rows as seen", async () => {
    const { deps } = makeDeps()
    const service = createPetCardService(deps)
    await expect(
      service.handle(req({ kind: "clearActivity", rowIds: ["run:1"] } as never))
    ).resolves.toEqual({ ok: true, value: { cleared: true } })
    expect(deps.clearActivity).toHaveBeenCalledWith(["run:1"])
  })
})

describe("a voice call", () => {
  const ask = (body: object, id?: string) => req(body as never, id)

  it("is prepared for the pet conversation, speaking as the pet", async () => {
    const { deps } = makeDeps()
    const service = createPetCardService(deps)
    await expect(
      service.handle(ask({ kind: "callPrepare", conversationId: "c1", callId: "k" }))
    ).resolves.toEqual({ ok: true, value: { candidates: [] } })
    expect(deps.calls.prepare).toHaveBeenCalledWith("k", {
      sessionId: "c1",
      persona: "You are Pebble.",
    })
    await expect(
      service.handle(ask({ kind: "callPrepare", conversationId: "other", callId: "k" }, "r2"))
    ).resolves.toEqual({ ok: false, error: "conversation-changed" })
  })

  it("carries the call's own refusals by their code", async () => {
    const { deps } = makeDeps()
    ;(deps.calls.openSession as jest.Mock).mockRejectedValue(new LiveVoiceCallError("rate-limit"))
    ;(deps.calls.end as jest.Mock).mockRejectedValue(new Error("quota"))
    const service = createPetCardService(deps)
    const session = { deploymentId: "d1", reconnect: false }
    await expect(
      service.handle(ask({ kind: "callSession", callId: "k", session }))
    ).resolves.toEqual({ ok: false, error: "call", code: "rate-limit" })
    const transcript = { turns: [], tools: [] }
    const end = ask({ kind: "callEnd", callId: "k", transcript }, "r2")
    await expect(service.handle(end)).resolves.toEqual({ ok: false, error: "failed" })
    // A repeat is a retry, not the remembered failure.
    ;(deps.calls.end as jest.Mock).mockResolvedValue(undefined)
    await expect(service.handle(end)).resolves.toEqual({ ok: true, value: { ended: true } })
  })

  it("decides, runs, cancels, saves and reports through the call host", async () => {
    const { deps } = makeDeps()
    const service = createPetCardService(deps)
    const tool = { toolCallId: "t", toolName: "search", args: {} }
    const transcript = { turns: [], tools: [] }
    const report = { kind: "phase", phase: "listening" }
    const answers = await Promise.all(
      [
        { kind: "callDecide", callId: "k", tool },
        { kind: "callTool", callId: "k", toolCallId: "t" },
        { kind: "callCancelTool", callId: "k", toolCallId: "t" },
        { kind: "callHandOver", callId: "k", request: { conversation: "User: hi", done: [] } },
        { kind: "callSave", callId: "k", transcript },
        { kind: "callReport", callId: "k", report },
      ].map((body, index) => service.handle(ask(body, `q${index}`)))
    )
    expect(answers.map((answer) => (answer.ok ? answer.value : answer))).toEqual([
      { approved: true },
      { result: 1 },
      { cancelled: true },
      { say: "Ready." },
      { saved: true },
      { taken: true },
    ])
    expect(deps.calls.report).toHaveBeenCalledWith("k", report)
  })

  it("ends with the card's lease", async () => {
    const { deps } = makeDeps()
    const service = createPetCardService(deps)
    await service.handle(ask({ kind: "presence" }))
    await service.handle(ask({ kind: "presence", leaving: true }, "r2"))
    expect(deps.calls.drop).toHaveBeenCalled()
  })
})
