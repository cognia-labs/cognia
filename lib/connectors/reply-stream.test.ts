import * as personalSinkHost from "@/lib/execution/personal-sink"
import {
  createFrameSender,
  createPreviewGate,
  createReplyStream,
  discloseReplyStreamText,
  discloseReplyStreamSegments,
} from "./reply-stream"
import type { PlatformAdapter } from "@cognia/plugin-contract/types/connectors/adapter"
import { personalDeliveryNotice } from "./personal-delivery"
jest.mock("./personal-delivery", () => ({
  ...jest.requireActual("./personal-delivery"),
  personalDeliveryNotice: jest.fn(async () => "Private content withheld"),
}))

const mockAdapterRow = jest.fn()
const mockOverrideRow = jest.fn()
jest.mock("@/lib/db/adapter-instances", () => ({
  getAdapterInstance: (id: string) => mockAdapterRow(id),
}))
jest.mock("@/lib/db/conversation-overrides", () => ({
  readForResolution: (key: string) => mockOverrideRow(key),
}))
beforeEach(() => {
  mockAdapterRow.mockReset().mockResolvedValue({ id: "qq" })
  mockOverrideRow.mockReset().mockResolvedValue(undefined)
})
const gate = () => createPreviewGate("qq", "qq-official:qq:user")

function setup(enabled = true) {
  const checkPersonal = jest.fn(async () => ({ outcome: "allow" as const }))
  const streamReply = jest.fn(async (_req: { text: string }) => undefined)
  const cancelStreamReply = jest.fn(async () => undefined)
  const adapter = {
    meta: { type: "qq-official" },
    streamReply,
    cancelStreamReply,
  } as unknown as PlatformAdapter
  const conversationRef = {
    platform: "qq-official" as const,
    adapterId: "qq",
    scene: "c2c",
    sceneId: "user",
    msgId: "source",
    receivedAt: 1,
  }
  const abort = new AbortController()
  const stream = createReplyStream({
    gate: gate(),
    personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
    adapter,
    conversationRef,
    streamKey: "turn",
    enabled,
    signal: abort.signal,
    checkPersonal,
  })
  return { streamReply, cancelStreamReply, adapter, conversationRef, abort, stream, checkPersonal }
}

it("shares capture identity, gates PII and rejects callbacks after capture settles", async () => {
  const h = setup()
  await h.stream!.onPartial("Hello")
  await h.stream!.onPartial("private@example.com")
  await h.stream!.captured()
  await h.stream!.onPartial("Hello late")
  expect(h.streamReply).toHaveBeenCalledTimes(1)
  expect(h.streamReply).toHaveBeenCalledWith({
    conversationRef: h.conversationRef,
    streamKey: "turn",
    text: "Hello",
  })
})
it("snapshots common delivery intent for partials and cancellation", async () => {
  const h = setup()
  const sendOptions = { mode: "reengagement" as "reengagement" | "reply" }
  const stream = createReplyStream({
    gate: gate(),
    personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
    adapter: h.adapter,
    conversationRef: h.conversationRef,
    conversationKey: "qq-official:qq:user",
    streamKey: "recall",
    enabled: true,
    sendOptions,
    checkPersonal: h.checkPersonal,
  })!
  sendOptions.mode = "reply"
  await stream.onPartial("Hello")
  await stream.cancel()
  expect(h.streamReply).toHaveBeenCalledWith(
    expect.objectContaining({
      sendOptions: { mode: "reengagement" },
      conversationKey: "qq-official:qq:user",
    })
  )
  expect(h.cancelStreamReply).toHaveBeenCalledWith(
    expect.objectContaining({ sendOptions: { mode: "reengagement" } })
  )
})

it("cancels once on abort and preserves a handed-off final", async () => {
  const h = setup()
  await h.stream!.onPartial("Hello")
  h.abort.abort()
  await h.stream!.cancel()
  expect(h.cancelStreamReply).toHaveBeenCalledTimes(1)
  const next = setup()
  await next.stream!.onPartial("Hello")
  next.stream!.handoff()
  next.abort.abort()
  await next.stream!.cancel()
  expect(next.cancelStreamReply).not.toHaveBeenCalled()
})

it("rechecks every patch and finalizes with a fixed notice when the run becomes tainted", async () => {
  const h = setup()
  await h.stream!.onPartial("already delivered")
  h.checkPersonal.mockResolvedValueOnce({
    outcome: "withhold",
    persons: [],
    reason: "private",
  } as never)
  await h.stream!.onPartial("already delivered plus newly private content")
  await h.stream!.onPartial("later private text")
  expect(h.checkPersonal).toHaveBeenCalledTimes(2)
  expect(h.streamReply.mock.calls.map(([frame]) => frame.text)).toEqual([
    "already delivered",
    "already delivered\n\nPrivate content withheld",
  ])
  expect(personalDeliveryNotice).toHaveBeenCalledWith(false)
  expect(h.cancelStreamReply).toHaveBeenCalledTimes(1)
  expect(h.cancelStreamReply).toHaveBeenCalledWith(expect.objectContaining({ streamKey: "turn" }))
  expect(JSON.stringify(h.streamReply.mock.calls)).not.toContain("newly private")
  expect(JSON.stringify(h.streamReply.mock.calls)).not.toContain("later private")
})

it("does not create previews for held products or unsupported scenes", () => {
  const h = setup(false)
  expect(h.stream).toBeUndefined()
  expect(
    createReplyStream({
      gate: gate(),
      personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
      adapter: h.adapter,
      conversationRef: { ...h.conversationRef, scene: "group" },
      streamKey: "turn",
      enabled: true,
    })
  ).toBeUndefined()
  expect(h.streamReply).not.toHaveBeenCalled()
})

it("keeps twin disclosure visible without changing the delivered prefix as text grows", () => {
  const partial = discloseReplyStreamText("Hello", "twin")
  const next = discloseReplyStreamText("Hello world", "twin")
  expect(next.startsWith(partial)).toBe(true)
  expect(discloseReplyStreamSegments([{ type: "markdown", md: "Hello world" }], "twin")).toEqual({
    segments: [{ type: "markdown", md: next }],
    provenance: [expect.objectContaining({ source: "digital-twin", sourceId: "twin" })],
  })
  expect(discloseReplyStreamText("Hello")).toBe("Hello")
})

it("coalesces pending frames and freshly checks the final frame", async () => {
  const h = setup()
  let release!: () => void
  h.streamReply.mockImplementationOnce(
    () =>
      new Promise<undefined>((resolve) => {
        release = () => resolve(undefined)
      })
  )
  const first = h.stream!.onPartial("A")
  while (!h.streamReply.mock.calls.length) await Promise.resolve()
  void h.stream!.onPartial("B")
  void h.stream!.onPartial("C")
  void h.stream!.onPartial("D")
  const final = h.stream!.captured()
  release()
  await Promise.all([first, final])
  expect(h.streamReply.mock.calls.map(([request]) => request.text)).toEqual(["A", "D"])
  expect(h.checkPersonal).toHaveBeenCalledTimes(2)
})

it("does not lose the final taint check while a completed drain is settling", async () => {
  const h = setup()
  let final: Promise<void> | undefined
  h.streamReply.mockImplementationOnce(async () => {
    queueMicrotask(() =>
      queueMicrotask(() => {
        final = h.stream!.captured()
      })
    )
    return undefined
  })
  await h.stream!.onPartial("last preview")
  await final
  expect(h.checkPersonal).toHaveBeenCalledTimes(2)
  expect(h.streamReply).toHaveBeenCalledTimes(1)
})

it("does not emit frame 0 when cancelled while personal check is still pending (QQ-A06)", async () => {
  const h = setup()
  let resolveCheck!: (v: { outcome: "allow" }) => void
  h.checkPersonal.mockImplementationOnce(
    () =>
      new Promise<{ outcome: "allow" }>((resolve) => {
        resolveCheck = resolve
      })
  )
  const partial = h.stream!.onPartial("Hello before cancel")
  await Promise.resolve()
  const cancelling = h.stream!.cancel()
  resolveCheck({ outcome: "allow" })
  await Promise.all([partial, cancelling])
  expect(h.streamReply).not.toHaveBeenCalled()
  expect(h.cancelStreamReply).not.toHaveBeenCalled()
})

it.each([
  ["the conversation is taken over", () => mockOverrideRow.mockResolvedValue({ mode: "manual" })],
  ["the bot becomes a draft one", () => mockAdapterRow.mockResolvedValue(bot("draft"))],
  ["nobody can tell", () => mockOverrideRow.mockRejectedValue(new Error("unreadable"))],
])("shows no further frame once %s", async (_when, change) => {
  mockAdapterRow.mockResolvedValue(bot("auto"))
  const h = setup()
  await h.stream!.onPartial("One")
  change()
  await h.stream!.onPartial("One two")
  expect(h.streamReply.mock.calls.map(([frame]) => frame.text)).toEqual(["One"])
})
const bot = (defaultMode: string) => ({ id: "qq", defaultMode })

describe("quiet hours and muting while a reply is previewed", () => {
  const nine = Date.UTC(2026, 0, 5, 21, 0)
  const ten = Date.UTC(2026, 0, 5, 22, 30)
  const quietHours = { from: "22:00", to: "07:00", tz: "UTC" }
  let clock: jest.SpyInstance
  beforeEach(() => {
    clock = jest.spyOn(Date, "now").mockReturnValue(nine)
    mockAdapterRow.mockResolvedValue({ id: "qq", quietHours })
  })
  afterEach(() => clock.mockRestore())

  it("shows no frame of a reply whose first one falls in quiet hours", async () => {
    const h = setup()
    clock.mockReturnValue(ten)
    await h.stream!.onPartial("Hello")
    await h.stream!.captured()
    expect(h.streamReply).not.toHaveBeenCalled()
    await h.stream!.cancel()
    expect(h.cancelStreamReply).not.toHaveBeenCalled()
  })

  it("goes on with a reply that began before them", async () => {
    const h = setup()
    await h.stream!.onPartial("Hello")
    clock.mockReturnValue(ten)
    await h.stream!.onPartial("Hello there")
    expect(h.streamReply.mock.calls.map(([frame]) => frame.text)).toEqual(["Hello", "Hello there"])
  })

  it("stops at once when the chat or the bot is muted, and resumes after", async () => {
    const h = setup()
    await h.stream!.onPartial("One")
    mockOverrideRow.mockResolvedValue({ muted: true })
    await h.stream!.onPartial("One two")
    mockOverrideRow.mockResolvedValue(undefined)
    mockAdapterRow.mockResolvedValue({ id: "qq", muted: true })
    await h.stream!.onPartial("One two three")
    expect(h.streamReply).toHaveBeenCalledTimes(1)
    mockAdapterRow.mockResolvedValue({ id: "qq" })
    await h.stream!.onPartial("One two three four")
    expect(h.streamReply).toHaveBeenCalledTimes(2)
  })

  it("reads the conversation's own hours, and says whether the preview began", async () => {
    mockOverrideRow.mockResolvedValue({ quietHours: { from: "20:00", to: "21:30", tz: "UTC" } })
    const own = gate()
    await expect(own.admit()).resolves.toBe(false)
    expect(own.begun()).toBe(false)
    clock.mockReturnValue(ten)
    await expect(own.admit()).resolves.toBe(true)
    expect(own.begun()).toBe(true)
  })

  it("shows nothing when the settings cannot be read", async () => {
    mockAdapterRow.mockRejectedValue(new Error("closed"))
    await expect(gate().admit()).resolves.toBe(false)
  })
})

describe("createFrameSender", () => {
  it("sends one frame at a time, the newest text next, in order", async () => {
    const releases: Array<() => void> = []
    const send = jest.fn((_text: string) => new Promise<void>((resolve) => releases.push(resolve)))
    const frames = createFrameSender(gate(), send)
    const done = frames.offer("a")
    await new Promise((resolve) => setImmediate(resolve))
    void frames.offer("ab")
    void frames.offer("abc")
    releases.shift()!()
    await new Promise((resolve) => setImmediate(resolve))
    releases.shift()!()
    await done
    expect(send.mock.calls).toEqual([["a"], ["abc"]])
  })

  it("sends nothing once closed, not even a frame still being checked", async () => {
    let answer: (row: unknown) => void = () => undefined
    mockAdapterRow.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const send = jest.fn(async () => undefined)
    const frames = createFrameSender(gate(), send)
    void frames.offer("late")
    const closed = frames.close()
    answer({ id: "qq" })
    await closed
    await frames.offer("later")
    expect(send).not.toHaveBeenCalled()
  })

  it("survives a frame the platform refused", async () => {
    const send = jest.fn(async () => undefined).mockRejectedValueOnce(new Error("429"))
    const frames = createFrameSender(gate(), send)
    await frames.offer("a")
    await frames.offer("ab")
    expect(send).toHaveBeenCalledTimes(2)
  })
})
