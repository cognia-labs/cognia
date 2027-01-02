import type { LiveVoiceCallUpdate } from "@/lib/voice/live/call"
import { PetCardBridgeError } from "./bridge"
import { createPetCardCallLink } from "./call-link"

const request = jest.fn()
let publish: (callId: string, update: LiveVoiceCallUpdate) => void = () => {}
const link = () =>
  createPetCardCallLink({
    request: request as never,
    subscribe: (listener) => {
      publish = listener
      return () => {
        publish = () => {}
      }
    },
    conversationId: "s1",
    callId: "c1",
  })

beforeEach(() => request.mockReset().mockResolvedValue({}))

it("names the call in every request, and waits as long as a person may take", async () => {
  const call = link()
  await call.prepare()
  expect(request).toHaveBeenLastCalledWith(
    "callPrepare",
    { conversationId: "s1", callId: "c1" },
    expect.any(Object)
  )
  await call.decideTool({ toolCallId: "t", toolName: "search", args: {} })
  const [, body, options] = request.mock.calls[1]
  expect(body).toMatchObject({ callId: "c1", tool: { toolCallId: "t" } })
  expect(options.timeoutMs).toBeGreaterThan(10 * 60_000)
  await call.end({ turns: [], tools: [] })
  expect(request.mock.calls[2][0]).toBe("callEnd")
  const handOver = { conversation: "User: hi", done: [] }
  await call.decideHandOver(handOver)
  expect(request.mock.calls[3]).toEqual([
    "callHandOver",
    { callId: "c1", request: handOver },
    { timeoutMs: expect.any(Number) },
  ])
})

it.each([
  ["call", "authentication", "authentication"],
  ["call", "not a code", "provider-error"],
  ["conversation-changed", undefined, "conversation-changed"],
  ["timeout", undefined, "connection-timeout"],
  ["failed", undefined, "provider-error"],
] as const)("reads a %s refusal (%s) as %s", async (code, detail, expected) => {
  request.mockRejectedValue(new PetCardBridgeError(code, detail))
  await expect(link().prepare()).rejects.toMatchObject({ code: expected })
})

it("turns a tool that could not run into an answer for the model", async () => {
  request.mockRejectedValue(new PetCardBridgeError("timeout"))
  await expect(link().runTool("t")).resolves.toHaveProperty("error")
})

it("lets a missed report or cancel go", async () => {
  request.mockRejectedValue(new PetCardBridgeError("disposed"))
  const call = link()
  call.report({ kind: "phase", phase: "listening" })
  call.cancelTool("t")
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(request).toHaveBeenCalledTimes(2)
})

it("hears only its own call", () => {
  const call = link()
  const prompted = jest.fn()
  const stop = call.onPrompt(prompted)
  publish("other", { kind: "prompt", toolCallId: "x" })
  publish("c1", { kind: "ended", code: "conversation-changed" })
  publish("c1", { kind: "prompt", toolCallId: "t" })
  expect(prompted.mock.calls).toEqual([["t"]])
  stop()
  const ended = jest.fn()
  call.onEnded(ended)
  publish("c1", { kind: "prompt", toolCallId: "t" })
  publish("c1", { kind: "ended", code: "conversation-changed" })
  expect(ended).toHaveBeenCalledWith(expect.objectContaining({ code: "conversation-changed" }))
})

it("passes on what the voice is to do, and how the tasks stand", () => {
  const call = link()
  const ordered = jest.fn()
  const stop = call.onOrder(ordered)
  const orders: LiveVoiceCallUpdate[] = [
    { kind: "say", line: 1, id: "a", text: "Done." },
    { kind: "withdraw", id: "a" },
    { kind: "skip-reply" },
    { kind: "silence" },
  ]
  publish("c1", { kind: "prompt", toolCallId: "t" })
  for (const order of orders) publish("c1", order)
  publish("other", { kind: "silence" })
  expect(ordered.mock.calls.map(([order]) => order)).toEqual(orders)
  stop()

  const counted = jest.fn()
  call.onTasks(counted)
  publish("c1", { kind: "silence" })
  publish("c1", { kind: "tasks", tasks: { total: 2, asking: 1 } })
  expect(counted.mock.calls).toEqual([[{ total: 2, asking: 1 }]])

  const placed = jest.fn()
  call.onDesktop(placed)
  publish("c1", { kind: "tasks", tasks: { total: 2, asking: 1 } })
  publish("c1", { kind: "desktop", window: null })
  publish("c1", { kind: "desktop", window: "Notes" })
  expect(placed.mock.calls).toEqual([[null], ["Notes"]])
})
