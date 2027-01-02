import { COMPOSER_VIDEO_SOURCE_MAX_BYTES } from "@/lib/chat/attachments/prepare"
import {
  decodePetCardReply,
  decodePetCardRequest,
  decodePetCardRequestMessage,
  isPetCardSnapshot,
  petCardChunkCount,
  petCardRunStatus,
  PET_CARD_ATTACHMENT_CHUNK_BYTES,
  PET_CARD_SOURCE,
} from "./protocol"

const base = { requestId: "r1", source: PET_CARD_SOURCE }

describe("decodePetCardRequest", () => {
  it("accepts every kind with its fields", () => {
    expect(decodePetCardRequest({ ...base, kind: "snapshot" })).toEqual({
      ...base,
      kind: "snapshot",
    })
    expect(decodePetCardRequest({ ...base, kind: "presence" })).toEqual({
      ...base,
      kind: "presence",
    })
    expect(decodePetCardRequest({ ...base, kind: "presence", leaving: true })).toEqual({
      ...base,
      kind: "presence",
      leaving: true,
    })
    expect(
      decodePetCardRequest({
        ...base,
        kind: "timeline",
        conversationId: "c",
        cursor: "k",
        limit: 5,
      })
    ).toEqual({ ...base, kind: "timeline", conversationId: "c", cursor: "k", limit: 5 })
    const target = { ...base, kind: "takeMessageTarget", conversationId: "c" }
    expect(decodePetCardRequest(target)).toEqual(target)
    const locate = { ...base, kind: "locateMessage", conversationId: "c", messageId: "m" }
    expect(decodePetCardRequest(locate)).toEqual(locate)
    expect(decodePetCardRequest({ ...target, conversationId: "" })).toBeNull()
    expect(decodePetCardRequest({ ...locate, messageId: "" })).toBeNull()
    expect(
      decodePetCardRequest({
        ...base,
        kind: "turnMessages",
        conversationId: "c",
        request: { turnKey: "t", revision: 3, detailRevision: 2, sessionId: "other" },
      })
    ).toEqual({
      ...base,
      kind: "turnMessages",
      conversationId: "c",
      request: { turnKey: "t", revision: 3, detailRevision: 2 },
    })
    expect(
      decodePetCardRequest({
        ...base,
        kind: "media",
        conversationId: "c",
        hash: "ab",
        variant: "thumbnail",
      })
    ).toMatchObject({ kind: "media", hash: "ab", variant: "thumbnail" })
    expect(
      decodePetCardRequest({
        ...base,
        kind: "send",
        conversationId: "c",
        clientRequestId: "x",
        text: "hi",
      })
    ).toMatchObject({ kind: "send", clientRequestId: "x", text: "hi" })
    expect(decodePetCardRequest({ ...base, kind: "abort", conversationId: "c" })).toMatchObject({
      kind: "abort",
    })
    expect(
      decodePetCardRequest({
        ...base,
        kind: "approve",
        conversationId: "c",
        approvalRequestId: "a",
        decision: "deny",
        message: "back it up first",
      })
    ).toMatchObject({ kind: "approve", decision: "deny", message: "back it up first" })
    expect(
      decodePetCardRequest({
        ...base,
        kind: "dismissApproval",
        conversationId: "c",
        approvalRequestId: "a",
      })
    ).toMatchObject({ kind: "dismissApproval", approvalRequestId: "a" })
    expect(
      decodePetCardRequest({ ...base, kind: "markRead", conversationId: "c", readThrough: 40 })
    ).toMatchObject({ kind: "markRead", readThrough: 40 })
    expect(
      decodePetCardRequest({ ...base, kind: "clear", conversationId: "c", confirm: true })
    ).toMatchObject({ kind: "clear", confirm: true })
    expect(
      decodePetCardRequest({ ...base, kind: "openInMain", target: "call-tasks" })
    ).not.toBeNull()
    expect(
      decodePetCardRequest({ ...base, kind: "openInMain", target: "call-window" })
    ).not.toBeNull()
    expect(
      decodePetCardRequest({ ...base, kind: "openInMain", target: "pet-settings" })
    ).toMatchObject({
      kind: "openInMain",
      target: "pet-settings",
    })
    expect(decodePetCardRequest({ ...base, kind: "pickerOptions" })).toMatchObject({
      kind: "pickerOptions",
    })
    expect(decodePetCardRequest({ ...base, kind: "answerShortcutOffer", take: false })).toEqual({
      ...base,
      kind: "answerShortcutOffer",
      take: false,
    })
    expect(
      decodePetCardRequest({ ...base, kind: "choosePet", choice: { characterId: "ch" } })
    ).toMatchObject({ choice: { characterId: "ch" } })
    expect(
      decodePetCardRequest({ ...base, kind: "choosePet", choice: { template: { name: "Pebble" } } })
    ).toMatchObject({ choice: { template: { name: "Pebble" } } })
  })

  it("rejects a request from another source, without an id, or of an unknown kind", () => {
    expect(decodePetCardRequest({ requestId: "r", source: "pet", kind: "snapshot" })).toBeNull()
    expect(decodePetCardRequest({ source: PET_CARD_SOURCE, kind: "snapshot" })).toBeNull()
    expect(
      decodePetCardRequest({ ...base, requestId: "x".repeat(513), kind: "snapshot" })
    ).toBeNull()
    expect(decodePetCardRequest({ ...base, kind: "delete" })).toBeNull()
    expect(decodePetCardRequest(null)).toBeNull()
  })

  it("rejects malformed bodies whole", () => {
    const bad = [
      { kind: "timeline" },
      { kind: "timeline", conversationId: "c", limit: 0 },
      { kind: "timeline", conversationId: "c", limit: 10_000 },
      { kind: "turnMessages", conversationId: "c", request: { turnKey: "t" } },
      { kind: "media", conversationId: "c", hash: "ab", variant: "original" },
      { kind: "send", conversationId: "c", clientRequestId: "x", text: "   " },
      { kind: "send", conversationId: "c", text: "hi" },
      { kind: "approve", conversationId: "c", approvalRequestId: "a", decision: "maybe" },
      {
        kind: "approve",
        conversationId: "c",
        approvalRequestId: "a",
        decision: "allow",
        updatedInput: [],
      },
      { kind: "markRead", conversationId: "c", readThrough: -1 },
      { kind: "markRead", conversationId: "c", readThrough: Number.NaN },
      { kind: "clear", conversationId: "c" },
      { kind: "openInMain", target: "files" },
      { kind: "choosePet", choice: { characterId: "a", template: { name: "b" } } },
      { kind: "choosePet", choice: { template: { name: "x".repeat(121) } } },
      { kind: "presence", leaving: "yes" },
      { kind: "answerShortcutOffer" },
      { kind: "answerShortcutOffer", take: "yes" },
    ]
    for (const body of bad) expect(decodePetCardRequest({ ...base, ...body })).toBeNull()
  })

  it("reads a request only from a request message", () => {
    expect(
      decodePetCardRequestMessage({ v: 1, t: "request", request: { ...base, kind: "snapshot" } })
    ).toMatchObject({ kind: "snapshot" })
    expect(
      decodePetCardRequestMessage({ v: 2, t: "request", request: { ...base, kind: "snapshot" } })
    ).toBeNull()
    expect(
      decodePetCardRequestMessage({ v: 1, t: "result", request: { ...base, kind: "snapshot" } })
    ).toBeNull()
  })
})

describe("decodePetCardReply", () => {
  const state = {
    conversationId: "c",
    status: "running",
    errorMessage: null,
    queued: [{ id: "q", text: "later" }],
    unread: { count: 2, readThrough: 40 },
    revision: 7,
  }

  it("reads results, with a transcript code on a refused read", () => {
    expect(decodePetCardReply({ v: 1, t: "result", requestId: "r", ok: true, value: 1 })).toEqual({
      v: 1,
      t: "result",
      requestId: "r",
      ok: true,
      value: 1,
    })
    expect(
      decodePetCardReply({
        v: 1,
        t: "result",
        requestId: "r",
        ok: false,
        error: "transcript",
        code: "TRANSCRIPT_STALE",
      })
    ).toMatchObject({ ok: false, error: "transcript", code: "TRANSCRIPT_STALE" })
    expect(
      decodePetCardReply({ v: 1, t: "result", requestId: "r", ok: false, error: "nope" })
    ).toBeNull()
  })

  it("reads events and drops malformed ones", () => {
    expect(decodePetCardReply({ v: 1, t: "event", event: "ready" })).toMatchObject({
      event: "ready",
    })
    expect(
      decodePetCardReply({ v: 1, t: "event", event: "conversation-changed", conversationId: null })
    ).toMatchObject({ conversationId: null })
    expect(decodePetCardReply({ v: 1, t: "event", event: "state", state })).toMatchObject({
      event: "state",
      state,
    })
    expect(
      decodePetCardReply({ v: 1, t: "event", event: "state", state: { ...state, status: "busy" } })
    ).toBeNull()
    expect(
      decodePetCardReply({
        v: 1,
        t: "event",
        event: "approvals",
        conversationId: "c",
        approvals: [{ requestId: "a", sessionId: "c" }],
      })
    ).toMatchObject({ event: "approvals" })
    expect(
      decodePetCardReply({
        v: 1,
        t: "event",
        event: "approvals",
        conversationId: "c",
        approvals: [{}],
      })
    ).toBeNull()
    expect(decodePetCardReply({ v: 1, t: "event", event: "other" })).toBeNull()
  })
})

describe("petCardRunStatus", () => {
  it("maps the chat statuses", () => {
    expect(petCardRunStatus("streaming")).toBe("running")
    expect(petCardRunStatus("awaiting_approval")).toBe("awaiting-approval")
    expect(petCardRunStatus("error")).toBe("error")
    expect(petCardRunStatus("idle")).toBe("idle")
    expect(petCardRunStatus(undefined)).toBe("idle")
  })
})

describe("isPetCardSnapshot", () => {
  it("accepts a snapshot with and without a pet", () => {
    expect(
      isPetCardSnapshot({
        pet: null,
        conversationId: null,
        dndUntil: null,
        state: null,
        approvals: [],
        liveTail: [],
        offerShortcut: false,
        call: "off",
        activity: { rows: [], counts: { "needs-you": 0, unread: 0, working: 0 } },
        dictation: { source: "browser", language: "en-US", ready: true, autoFormat: false },
      })
    ).toBe(true)
    expect(
      isPetCardSnapshot({
        pet: { id: "p", name: "Pebble" },
        conversationId: "c",
        dndUntil: 5,
        state: {
          conversationId: "c",
          status: "idle",
          errorMessage: null,
          queued: [],
          unread: { count: 0, readThrough: 0 },
          revision: 1,
        },
        approvals: [],
        liveTail: [],
        offerShortcut: false,
        call: "off",
        activity: { rows: [], counts: { "needs-you": 0, unread: 0, working: 0 } },
        dictation: { source: "browser", language: "en-US", ready: true, autoFormat: false },
      })
    ).toBe(true)
    expect(
      isPetCardSnapshot({
        pet: null,
        conversationId: 3,
        dndUntil: null,
        state: null,
        approvals: [],
        liveTail: [],
        offerShortcut: false,
        call: "off",
        activity: { rows: [], counts: { "needs-you": 0, unread: 0, working: 0 } },
        dictation: { source: "browser", language: "en-US", ready: true, autoFormat: false },
      })
    ).toBe(false)
    expect(isPetCardSnapshot(null)).toBe(false)
  })

  it("requires the shortcut offer flag and the dictation settings", () => {
    const base = {
      call: "ready",
      activity: { rows: [], counts: { "needs-you": 0, unread: 0, working: 0 } },
      dictation: { source: "browser", language: "en-US", ready: true, autoFormat: false },
      pet: null,
      conversationId: null,
      dndUntil: null,
      state: null,
      approvals: [],
      liveTail: [],
    }
    expect(isPetCardSnapshot(base)).toBe(false)
    expect(isPetCardSnapshot({ ...base, offerShortcut: "yes" })).toBe(false)
    expect(isPetCardSnapshot({ ...base, offerShortcut: true })).toBe(true)
    expect(isPetCardSnapshot({ ...base, offerShortcut: true, dictation: {} })).toBe(false)
    expect(isPetCardSnapshot({ ...base, offerShortcut: true, activity: {} })).toBe(false)
    expect(isPetCardSnapshot({ ...base, offerShortcut: true, call: "maybe" })).toBe(false)
  })
})

describe("attachments on the wire", () => {
  const CHUNK = PET_CARD_ATTACHMENT_CHUNK_BYTES
  const chunk = (overrides: object = {}) =>
    decodePetCardRequest({
      ...base,
      kind: "attachmentChunk",
      conversationId: "c",
      uploadId: "u",
      name: "a.txt",
      mediaType: "",
      size: CHUNK + 1,
      index: 1,
      bytes: new Uint8Array(1),
      ...overrides,
    })

  it("takes a chunk that fills its place in the file, and nothing else", () => {
    expect(petCardChunkCount(CHUNK)).toBe(1)
    expect(petCardChunkCount(CHUNK + 1)).toBe(2)
    expect(chunk()).toMatchObject({ kind: "attachmentChunk", uploadId: "u", index: 1 })
    expect(chunk({ index: 0, bytes: new Uint8Array(CHUNK) })).not.toBeNull()
    for (const bad of [
      { index: 0 },
      { index: 2 },
      { index: -1 },
      { bytes: new Uint8Array(2) },
      { bytes: [1] },
      { size: 0 },
      { size: COMPOSER_VIDEO_SOURCE_MAX_BYTES + 1 },
      { name: "" },
      { mediaType: "x".repeat(257) },
      { uploadId: "" },
      { conversationId: undefined },
    ]) {
      expect(chunk(bad)).toBeNull()
    }
    expect(decodePetCardRequest({ ...base, kind: "attachmentDiscard" })).toBeNull()
    expect(decodePetCardRequest({ ...base, kind: "attachmentDiscard", uploadId: "u" })).toEqual({
      ...base,
      kind: "attachmentDiscard",
      uploadId: "u",
    })
  })

  it("lets a send carry files with or without words", () => {
    const send = (extra: object) =>
      decodePetCardRequest({
        ...base,
        kind: "send",
        conversationId: "c",
        clientRequestId: "x",
        text: "",
        ...extra,
      })
    expect(send({ attachments: ["u1"], confirmedLarge: true })).toMatchObject({
      attachments: ["u1"],
      confirmedLarge: true,
    })
    expect(send({ attachments: [] })).toBeNull()
    expect(send({ attachments: ["u1", "u1"] })).toBeNull()
    expect(send({ attachments: ["1", "2", "3", "4", "5", "6", "7"] })).toBeNull()
    expect(send({ text: "hi", confirmedLarge: false })).toBeNull()
  })

  it("decodes where an upload stands", () => {
    const event = (state: unknown) =>
      decodePetCardReply({ v: 1, t: "event", event: "attachment", uploadId: "u", state })
    expect(event({ status: "receiving", received: 2 })).toMatchObject({
      state: { status: "receiving", received: 2 },
    })
    expect(event({ status: "preparing", progress: 1.5 })).toMatchObject({
      state: { status: "preparing", progress: 1 },
    })
    expect(event({ status: "preparing" })).toMatchObject({ state: { status: "preparing" } })
    expect(event({ status: "ready" })).toMatchObject({ uploadId: "u" })
    expect(event({ status: "rejected", reason: "empty" })).toMatchObject({
      state: { status: "rejected", reason: "empty" },
    })
    for (const bad of [
      null,
      { status: "gone" },
      { status: "receiving", received: -1 },
      { status: "receiving" },
      { status: "preparing", progress: "half" },
      { status: "rejected" },
    ]) {
      expect(event(bad)).toBeNull()
    }
  })
})

describe("dictation and the image notice on the wire", () => {
  const audio = (overrides: object = {}) =>
    decodePetCardRequest({
      ...base,
      kind: "dictationAudio",
      dictationId: "d",
      sampleRate: 16_000,
      samples: new Float32Array(1_600),
      ...overrides,
    })
  it("takes a stretch of a recording and refuses anything else", () => {
    expect(audio()).toMatchObject({ kind: "dictationAudio", sampleRate: 16_000 })
    for (const bad of [
      { sampleRate: 1 },
      { samples: [0] },
      { samples: new Float32Array(0) },
      { samples: new Float32Array(16_000 * 4 + 1) },
      { dictationId: "" },
    ]) {
      expect(audio(bad)).toBeNull()
    }
    for (const kind of ["dictationStop", "dictationCancel"]) {
      expect(decodePetCardRequest({ ...base, kind, dictationId: "d" })).toMatchObject({ kind })
      expect(decodePetCardRequest({ ...base, kind })).toBeNull()
    }
    const start = { ...base, kind: "dictationStart", conversationId: "c", dictationId: "d" }
    expect(decodePetCardRequest(start)).toEqual(start)
    expect(decodePetCardRequest({ ...start, dictationId: undefined })).toBeNull()
    const format = { ...base, kind: "dictationFormat", conversationId: "c", text: "hi" }
    expect(decodePetCardRequest(format)).toEqual(format)
    expect(decodePetCardRequest({ ...format, text: " " })).toBeNull()
  })

  it("decodes what a dictation says back", () => {
    const event = (update: unknown) =>
      decodePetCardReply({ v: 1, t: "event", event: "dictation", dictationId: "d", update })
    const record = { kind: "record", sampleRate: 16_000, frameSamples: 320, deviceId: "mic" }
    expect(event(record)).toMatchObject({ update: record })
    expect(event({ kind: "interim", text: "" })).toMatchObject({ update: { text: "" } })
    expect(event({ kind: "error", code: "generic" })).toMatchObject({ update: { code: "generic" } })
    for (const bad of [
      null,
      { kind: "record", sampleRate: 16_000 },
      { kind: "interim" },
      { kind: "error" },
      { kind: "done" },
    ]) {
      expect(event(bad)).toBeNull()
    }
  })

  it("carries the image notice with the state, dropping one it cannot read", () => {
    const state = (imageInput: unknown) =>
      decodePetCardReply({
        v: 1,
        t: "event",
        event: "state",
        state: {
          conversationId: "c",
          status: "idle",
          errorMessage: null,
          queued: [],
          unread: { count: 0, readThrough: 0 },
          revision: 1,
          imageInput,
        },
      }) as { state: { imageInput?: unknown } }
    const blind = {
      accepted: false,
      reason: "model-no-vision",
      modelName: "Blindfold",
      agentName: null,
    }
    expect(state(blind).state.imageInput).toEqual(blind)
    const outdated = { accepted: false, reason: "host-outdated", agentName: "Codex" }
    expect(state(outdated).state.imageInput).toEqual(outdated)
    for (const odd of [{ accepted: true }, { accepted: false, reason: "moon" }, "no"]) {
      expect(state(odd).state).not.toHaveProperty("imageInput")
    }
  })
})

describe("an offered topic on the wire", () => {
  it("asks where a topic stands, or answers it", () => {
    const ask = { ...base, kind: "watchTopic", topic: "curling" }
    expect(decodePetCardRequest(ask)).toEqual(ask)
    expect(decodePetCardRequest({ ...ask, watch: false })).toEqual({ ...ask, watch: false })
    expect(decodePetCardRequest({ ...ask, watch: "yes" })).toBeNull()
    expect(decodePetCardRequest({ ...ask, topic: "" })).toBeNull()
    const open = { ...base, kind: "openInMain", target: "pet-pushes" }
    expect(decodePetCardRequest(open)).toEqual(open)
  })
})

describe("a delivery's source on the wire", () => {
  const from = { kind: "workflow", id: "w", name: "W" }
  it("opens or stops a source, whole or not at all", () => {
    const ask = { ...base, kind: "deliverySource", from, action: "stop" }
    expect(decodePetCardRequest(ask)).toEqual(ask)
    for (const bad of [
      { ...ask, action: "delete" },
      { ...ask, from: { ...from, kind: "person" } },
      { ...ask, from: { kind: "workflow", id: "w" } },
      { ...ask, from: undefined },
    ]) {
      expect(decodePetCardRequest(bad)).toBeNull()
    }
  })
})

describe("the activity tray", () => {
  const activity = {
    rows: [
      { id: "run:1", section: "unread", kind: "run", title: "Report", state: "finished", at: 1 },
    ],
    counts: { "needs-you": 0, unread: 1, working: 0 },
  }
  const ask = (over: Record<string, unknown>) =>
    decodePetCardRequest({ requestId: "r", source: PET_CARD_SOURCE, ...over })

  it("carries what it lists, and drops a malformed list", () => {
    expect(decodePetCardReply({ v: 1, t: "event", event: "activity", activity })).toEqual({
      v: 1,
      t: "event",
      event: "activity",
      activity,
    })
    expect(decodePetCardReply({ v: 1, t: "event", event: "activity", activity: {} })).toBeNull()
  })

  it("opens one row and marks named rows as seen", () => {
    expect(ask({ kind: "openActivity", rowId: "run:1" })).toMatchObject({ rowId: "run:1" })
    expect(ask({ kind: "openActivity" })).toBeNull()
    expect(ask({ kind: "clearActivity", rowIds: ["a", "b"] })).toMatchObject({ rowIds: ["a", "b"] })
    for (const rowIds of [undefined, [], [""], [1], Array.from({ length: 31 }, () => "x")]) {
      expect(ask({ kind: "clearActivity", rowIds })).toBeNull()
    }
  })
})

describe("a voice call on the wire", () => {
  const ask = (over: Record<string, unknown>) =>
    decodePetCardRequest({ requestId: "r", source: PET_CARD_SOURCE, callId: "k", ...over })
  const turn = { id: "t1", role: "user", text: "Hi" }
  const tool = { callId: "c", name: "search", status: "completed", durationMs: 4 }

  it("takes each request whole, and refuses a malformed one", () => {
    expect(ask({ kind: "callPrepare", conversationId: "c1" })).toMatchObject({ callId: "k" })
    expect(ask({ kind: "callPrepare" })).toBeNull()
    const session = { deploymentId: "d", reconnect: true, resumptionHandle: "h".repeat(2_000) }
    expect(ask({ kind: "callSession", session })).toMatchObject({ session })
    expect(ask({ kind: "callSession", session: { deploymentId: "d" } })).toBeNull()
    const decide = { toolCallId: "t", toolName: "search", args: { q: 1 } }
    expect(ask({ kind: "callDecide", tool: decide })).toMatchObject({ tool: decide })
    expect(ask({ kind: "callDecide", tool: { ...decide, args: "x" } })).toBeNull()
    expect(ask({ kind: "callTool", toolCallId: "t" })).toMatchObject({ toolCallId: "t" })
    expect(ask({ kind: "callCancelTool" })).toBeNull()
  })

  it("takes a hand-over with what it has done so far, and refuses a malformed one", () => {
    const step = { call: { tool: "start_task", arguments: { title: "a" } }, output: "task 1" }
    const request = { conversation: "User: hi", done: [step] }
    expect(ask({ kind: "callHandOver", request })).toMatchObject({ callId: "k", request })
    expect(ask({ kind: "callHandOver", request: { ...request, done: [] } })).not.toBeNull()
    for (const bad of [
      undefined,
      { done: [] },
      { conversation: "User: hi" },
      { ...request, done: [{ ...step, output: 1 }] },
      { ...request, done: [{ ...step, call: { tool: "start_task" } }] },
    ]) {
      expect(ask({ kind: "callHandOver", request: bad })).toBeNull()
    }
  })

  it("loses no turn silently", () => {
    const transcript = { turns: [turn], tools: [tool] }
    expect(ask({ kind: "callSave", transcript })).toMatchObject({ transcript })
    expect(ask({ kind: "callEnd", transcript })).toMatchObject({ kind: "callEnd" })
    for (const bad of [
      undefined,
      { turns: [turn] },
      { turns: [turn, { ...turn, role: "system" }], tools: [] },
      { turns: [], tools: [{ ...tool, status: "odd" }] },
      { turns: [], tools: [{ ...tool, effect: { done: "yes", what: "started" } }] },
      { turns: [], tools: [{ ...tool, effect: { done: true, what: "started", task: "2" } }] },
    ]) {
      expect(ask({ kind: "callSave", transcript: bad })).toBeNull()
    }
  })

  it("reads what a call reports", () => {
    const read = (report: unknown) => ask({ kind: "callReport", report })
    expect(read({ kind: "phase", phase: "responding" })).not.toBeNull()
    expect(read({ kind: "usage", operationKey: "o", usage: { seconds: 1 } })).not.toBeNull()
    expect(
      read({ kind: "event", name: "voice.error", attributes: { code: "x", extra: undefined } })
    ).toMatchObject({ report: { attributes: { code: "x" } } })
    const heard = { text: "yes", command: "yes", answers: "approval:1", overVoice: false }
    expect(read({ kind: "heard", utterance: heard })).toMatchObject({
      report: { utterance: heard },
    })
    expect(read({ kind: "heard", utterance: { text: "hi", overVoice: true } })).not.toBeNull()
    for (const end of ["told", "interrupted", "unsaid", "unavailable"]) {
      const report = { kind: "said", line: 3, outcome: { end, said: "It is done" } }
      expect(read(report)).toMatchObject({ report })
    }
    expect(read({ kind: "stop" })).toMatchObject({ report: { kind: "stop" } })
    for (const bad of [
      { kind: "heard", utterance: { ...heard, command: "approve-everything" } },
      { kind: "heard", utterance: { text: "yes" } },
      { kind: "said", line: -1, outcome: { end: "told", said: "" } },
      { kind: "said", line: 3, outcome: { end: "toString", said: "" } },
      { kind: "said", line: 3, outcome: { end: "told" } },
      { kind: "said", line: 3, end: "told" },
      null,
      { kind: "phase", phase: "humming" },
      { kind: "usage", operationKey: "o" },
      { kind: "event", name: "voice.error", attributes: { nested: {} } },
      { kind: "other" },
    ]) {
      expect(read(bad)).toBeNull()
    }
  })

  it("carries what the main window says about the call", () => {
    const event = (update: unknown) =>
      decodePetCardReply({ v: 1, t: "event", event: "call", callId: "k", update })
    expect(event({ kind: "prompt", toolCallId: "t" })).toMatchObject({ callId: "k" })
    expect(event({ kind: "ended", code: "conversation-changed" })).not.toBeNull()
    expect(event({ kind: "ended", code: "because" })).toBeNull()
    expect(event({ kind: "prompt" })).toBeNull()
  })

  it("carries what the voice is to do, and how the tasks stand", () => {
    const event = (update: unknown) =>
      decodePetCardReply({ v: 1, t: "event", event: "call", callId: "k", update })
    for (const update of [
      { kind: "say", line: 1, id: "result:t1", text: "Done." },
      { kind: "withdraw", id: "result:t1" },
      { kind: "skip-reply" },
      { kind: "silence" },
      { kind: "tasks", tasks: { total: 2, asking: 1 } },
      { kind: "desktop", window: null },
      { kind: "desktop", window: "Notes" },
    ]) {
      expect(event(update)).toMatchObject({ update })
    }
    for (const bad of [
      { kind: "say", line: 1, id: "result:t1" },
      { kind: "say", id: "result:t1", text: "Done." },
      { kind: "withdraw" },
      { kind: "tasks", tasks: { total: "2", asking: 1 } },
      { kind: "tasks" },
      { kind: "desktop" },
      { kind: "desktop", window: 2 },
    ]) {
      expect(event(bad)).toBeNull()
    }
  })
})
