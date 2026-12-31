import type { Experimental_RealtimeModelV4ClientEvent as RealtimeClientEvent } from "@ai-sdk/provider"

const requestRealtimeToolApproval = jest.fn()
const realtimeToolWillPrompt = jest.fn(() => false)
const cancelRealtimeToolApproval = jest.fn()

jest.mock("./approval", () => ({
  requestRealtimeToolApproval: (...args: Parameters<typeof requestRealtimeToolApproval>) =>
    requestRealtimeToolApproval(...args),
  realtimeToolWillPrompt: (...args: Parameters<typeof realtimeToolWillPrompt>) =>
    realtimeToolWillPrompt(...args),
  cancelRealtimeToolApproval: (...args: Parameters<typeof cancelRealtimeToolApproval>) =>
    cancelRealtimeToolApproval(...args),
}))

import { createLiveVoiceAudioGate } from "./audio-gate"
import {
  createRealtimeToolRuntime,
  parseToolArguments,
  REALTIME_TOOL_DENIED_ERROR,
  serializeToolOutput,
  type RealtimeToolExecutionResult,
} from "./tool-runtime"

function makeGate() {
  return createLiveVoiceAudioGate({
    onSuspensionChange: jest.fn(),
    cancelResponse: jest.fn(),
    interruptPlayback: jest.fn(),
  })
}

function makeRuntime(
  execute: jest.Mock = jest.fn(
    async () => ({ result: { ok: true } }) as RealtimeToolExecutionResult
  )
) {
  const sent: RealtimeClientEvent[] = []
  const gate = makeGate()
  const runtime = createRealtimeToolRuntime({
    sessionId: "s1",
    policy: {},
    gate,
    send: (event) => void sent.push(event),
    execute,
  })
  return { runtime, sent, gate, execute }
}

/** The output JSON string of the nth `conversation-item-create`. */
function outputs(sent: RealtimeClientEvent[]): unknown[] {
  return sent
    .filter((event) => event.type === "conversation-item-create")
    .map((event) => JSON.parse((event as unknown as { item: { output: string } }).item.output))
}

beforeEach(() => {
  jest.clearAllMocks()
  requestRealtimeToolApproval.mockResolvedValue({ approved: true, reason: "rule" })
  realtimeToolWillPrompt.mockReturnValue(false)
})

describe("parseToolArguments", () => {
  it("parses an object", () => {
    expect(parseToolArguments('{"q":"hi"}')).toEqual({ args: { q: "hi" } })
  })

  it("treats an empty string as no arguments", () => {
    // Providers spell "no arguments" as "", which JSON.parse rejects.
    expect(parseToolArguments("")).toEqual({ args: {} })
    expect(parseToolArguments("   ")).toEqual({ args: {} })
  })

  it("reports malformed JSON as a tool error rather than throwing", () => {
    // Throwing would skip the output the model is waiting on.
    expect(parseToolArguments("{oops")).toEqual({
      error: "tool arguments were not valid JSON",
    })
  })

  it("rejects a non-object payload", () => {
    expect(parseToolArguments("[1,2]")).toMatchObject({ error: expect.any(String) })
    expect(parseToolArguments("42")).toMatchObject({ error: expect.any(String) })
    expect(parseToolArguments("null")).toMatchObject({ error: expect.any(String) })
  })
})

describe("serializeToolOutput", () => {
  const sent = (outcome: Parameters<typeof serializeToolOutput>[0]) =>
    JSON.parse(serializeToolOutput(outcome)) as { result?: string; error?: string }

  it("sends a result as text that keeps the name of every value", () => {
    expect(sent({ result: { hits: 2, page: { next: null } } })).toEqual({
      result: "hits: 2\npage.next: null",
    })
  })

  it("says that there is nothing, rather than sending nothing", () => {
    expect(sent({})).toEqual({ result: "null" })
    expect(sent({ result: [] })).toEqual({ result: "[]" })
    expect(sent({ result: { query: "a", matches: [] } })).toEqual({
      result: "query: a\nmatches: []",
    })
  })

  it("wraps an error", () => {
    expect(sent({ error: "nope" })).toEqual({ error: "nope" })
  })

  it("reports an unserializable result instead of emitting a broken frame", () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(sent({ result: circular }).error).toContain("serialized")
  })

  it("redacts personal data in a value, in a field name and in an error", () => {
    const { result } = sent({
      result: { status: "running", detail: "mail to ann@example.com", "bob@example.com": 1 },
    })
    expect(result).toContain("status: running")
    expect(result).not.toMatch(/ann@|bob@/)

    expect(sent({ error: "no mailbox ann@example.com" }).error).not.toContain("ann@example.com")
  })

  it("redacts what only its field name gives away", () => {
    const { result } = sent({ result: { passport: "E12345678", card: "4111111111111111" } })
    expect(result).not.toMatch(/E12345678|4111111111111111/)
  })

  // Not a key: the letters are made up here.
  const keyLines = Array.from({ length: 6 }, (_, line) => `MIIEvQ${line}`.padEnd(64, "Ab3+/x"))
  const matches = (lines: string[]) => ({
    result: { matches: lines.map((text, index) => ({ line: index + 1, text })) },
  })

  it("redacts a private key that a search returns line by line", () => {
    const { result } = sent(
      matches(["-----BEGIN PRIVATE KEY-----", ...keyLines, "-----END PRIVATE KEY-----", "after"])
    )
    expect(result).not.toContain("MIIEvQ")
    expect(result).toContain("after")
  })

  it("withholds a private key whose end is missing", () => {
    const outcome = matches(["-----BEGIN PRIVATE KEY-----", ...keyLines])
    expect(sent(outcome)).toEqual({ error: expect.stringContaining("withheld") })
    expect(sent({ error: `-----BEGIN RSA PRIVATE KEY-----\n${keyLines.join("\n")}` })).toEqual({
      error: expect.stringContaining("withheld"),
    })
  })

  it("finds a secret beyond the length of a voice turn before it cuts", () => {
    const text = `${"a line\n".repeat(1_140)}token for ann@example.com ${"b".repeat(400)}`
    const { result } = sent({ result: { text } })
    expect(result).toContain("truncated")
    expect(result).not.toContain("ann@")
  })

  it("leaves out images and other bytes, wherever they sit", () => {
    const bytes = "iVBORw0KGgo".repeat(100)
    const { result } = sent({
      result: {
        page: "the login page",
        data: bytes,
        markdown: `before ![logo](data:image/png;base64,${bytes.slice(0, 88)}) after`,
        mail: `attached:\n${bytes.match(/.{1,76}/g)!.join("\n")}\nregards`,
        event: JSON.stringify({ lines: { bytes: "iVBORw0KGgo=" }, line_number: 4 }),
        bytes: 48_213,
      },
    })
    expect(result).not.toContain("iVBORw0KGgo")
    expect(result).toContain("the login page")
    expect(result).toMatch(/before !\[logo\]\(.*\) after/)
    expect(result).toContain("regards")
    expect(result).toContain('"line_number":4')
    expect(result).toContain("bytes: 48213")
  })

  it("cuts what is too long for a voice turn, and says so", () => {
    const { result } = sent({ result: { text: "a line\n".repeat(5_000) } })
    expect(result!.length).toBeLessThan(9_000)
    expect(result).toContain("truncated")
  })
})

describe("RealtimeToolRuntime", () => {
  it("runs an approved call and returns its output", async () => {
    const { runtime, sent, execute } = makeRuntime()

    await runtime.handleToolCall({ callId: "c1", name: "search", arguments: '{"q":"hi"}' })

    expect(execute).toHaveBeenCalledWith({
      sessionId: "s1",
      callId: "c1",
      name: "search",
      args: { q: "hi" },
      signal: expect.any(AbortSignal),
    })
    expect(sent[0]).toEqual({
      type: "conversation-item-create",
      item: {
        type: "function-call-output",
        callId: "c1",
        name: "search",
        output: '{"result":"ok: true"}',
      },
    })
  })

  it("executes a duplicated call id only once", async () => {
    const { runtime, sent, execute } = makeRuntime()
    const call = { callId: "c1", name: "search", arguments: '{"q":"hi"}' }

    await Promise.all([runtime.handleToolCall(call), runtime.handleToolCall(call)])

    expect(execute).toHaveBeenCalledTimes(1)
    expect(sent.filter((event) => event.type === "conversation-item-create")).toHaveLength(1)
  })

  it("carries the tool name, which Google needs to route the response", async () => {
    const { runtime, sent } = makeRuntime()
    await runtime.handleToolCall({ callId: "c1", name: "search", arguments: "{}" })

    const item = (sent[0] as Extract<RealtimeClientEvent, { type: "conversation-item-create" }>)
      .item
    expect(item).toMatchObject({ name: "search" })
  })

  it("asks the model to continue once the output is in", async () => {
    const { runtime, sent } = makeRuntime()
    await runtime.handleToolCall({ callId: "c1", name: "search", arguments: "{}" })

    expect(sent.map((event) => event.type)).toEqual(["conversation-item-create", "response-create"])
  })

  it("returns an output when the user declines, so the model stops waiting", async () => {
    requestRealtimeToolApproval.mockResolvedValue({ approved: false, reason: "user" })
    const { runtime, sent, execute } = makeRuntime()

    await runtime.handleToolCall({ callId: "c1", name: "search", arguments: "{}" })

    expect(execute).not.toHaveBeenCalled()
    expect(outputs(sent)).toEqual([{ error: REALTIME_TOOL_DENIED_ERROR }])
    expect(sent.some((event) => event.type === "response-create")).toBe(true)
  })

  it("returns an output when the arguments do not parse", async () => {
    const { runtime, sent, execute } = makeRuntime()

    await runtime.handleToolCall({ callId: "c1", name: "search", arguments: "{oops" })

    expect(execute).not.toHaveBeenCalled()
    expect(requestRealtimeToolApproval).not.toHaveBeenCalled()
    expect(outputs(sent)[0]).toMatchObject({ error: expect.stringContaining("JSON") })
  })

  it("returns an output when the tool reports an error", async () => {
    const { runtime, sent } = makeRuntime(jest.fn(async () => ({ error: "plugin exploded" })))

    await runtime.handleToolCall({ callId: "c1", name: "search", arguments: "{}" })

    expect(outputs(sent)).toEqual([{ error: "plugin exploded" }])
  })

  it("returns an output even if execute breaks its no-throw contract", async () => {
    const onError = jest.fn()
    const gate = makeGate()
    const sent: RealtimeClientEvent[] = []
    const runtime = createRealtimeToolRuntime({
      sessionId: "s1",
      policy: {},
      gate,
      send: (event) => void sent.push(event),
      execute: jest.fn(async () => {
        throw new Error("boom")
      }),
      onError,
    })

    await runtime.handleToolCall({ callId: "c1", name: "search", arguments: "{}" })

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "boom" }))
    expect(outputs(sent)).toEqual([{ error: "boom" }])
  })

  it("leaves the microphone alone for a tool that auto-allows", async () => {
    // Muting around a silent auto-approved call would cut the user off for a
    // reason they cannot see.
    const { runtime, gate } = makeRuntime()
    realtimeToolWillPrompt.mockReturnValue(false)

    await runtime.handleToolCall({ callId: "c1", name: "search", arguments: "{}" })

    expect(gate.holds).toBe(0)
  })

  it("holds the microphone while a dialog is up, not while the approved tool runs", async () => {
    realtimeToolWillPrompt.mockReturnValue(true)
    let heldDuringRun = -1
    const { runtime, gate } = makeRuntime(
      jest.fn(async () => {
        heldDuringRun = gate.holds
        return { result: "done" }
      })
    )
    let heldDuringApproval = 0
    requestRealtimeToolApproval.mockImplementation(async () => {
      heldDuringApproval = gate.holds
      return { approved: true, reason: "user" }
    })

    await runtime.handleToolCall({ callId: "c1", name: "search", arguments: "{}" })

    expect(heldDuringApproval).toBe(1)
    expect(heldDuringRun).toBe(0)
  })

  it("holds the microphone until the last of several dialogs is answered", async () => {
    realtimeToolWillPrompt.mockReturnValue(true)
    const answers: Array<(answer: { approved: boolean }) => void> = []
    requestRealtimeToolApproval.mockImplementation(
      () => new Promise((resolve) => answers.push(resolve))
    )
    let finishFirst: (result: RealtimeToolExecutionResult) => void = () => undefined
    const { runtime, gate } = makeRuntime(
      jest.fn(() => new Promise<RealtimeToolExecutionResult>((resolve) => (finishFirst = resolve)))
    )
    const first = runtime.handleToolCall({ callId: "c1", name: "search", arguments: "{}" })
    const second = runtime.handleToolCall({ callId: "c2", name: "lookup", arguments: "{}" })

    answers[0]({ approved: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(gate.holds).toBe(1)

    answers[1]({ approved: false })
    await second
    expect(gate.holds).toBe(0)
    finishFirst({ result: null })
    await first
  })

  it("releases the microphone when asking itself fails", async () => {
    realtimeToolWillPrompt.mockReturnValue(true)
    requestRealtimeToolApproval.mockRejectedValue(new Error("the approval window is gone"))
    const { runtime, gate } = makeRuntime()

    await runtime.handleToolCall({ callId: "c1", name: "search", arguments: "{}" })

    expect(gate.holds).toBe(0)
  })

  it("sends exactly one response-create for a batch of concurrent calls", async () => {
    // Providers reject the extras with "conversation already has an active
    // response", which kills the turn.
    const { runtime, sent } = makeRuntime()

    await Promise.all([
      runtime.handleToolCall({ callId: "c1", name: "search", arguments: "{}" }),
      runtime.handleToolCall({ callId: "c2", name: "lookup", arguments: "{}" }),
      runtime.handleToolCall({ callId: "c3", name: "fetch", arguments: "{}" }),
    ])

    expect(sent.filter((event) => event.type === "conversation-item-create")).toHaveLength(3)
    expect(sent.filter((event) => event.type === "response-create")).toHaveLength(1)
  })

  it("puts the continuation request last", async () => {
    const { runtime, sent } = makeRuntime()

    await Promise.all([
      runtime.handleToolCall({ callId: "c1", name: "search", arguments: "{}" }),
      runtime.handleToolCall({ callId: "c2", name: "lookup", arguments: "{}" }),
    ])

    expect(sent.at(-1)?.type).toBe("response-create")
  })

  it("drops a result belonging to a session that already ended", async () => {
    // A callId the new session never issued makes most providers emit a fatal
    // error frame and kill it.
    let releaseExecute: (value: RealtimeToolExecutionResult) => void = () => {}
    const execute = jest.fn(
      () =>
        new Promise<RealtimeToolExecutionResult>((resolve) => {
          releaseExecute = resolve
        })
    )
    const { runtime, sent } = makeRuntime(execute as unknown as jest.Mock)

    const pending = runtime.handleToolCall({ callId: "c1", name: "search", arguments: "{}" })
    // Let the approval settle so the tool is actually running when the session
    // is torn down underneath it.
    await Promise.resolve()
    runtime.reset()
    releaseExecute({ result: "too late" })
    await pending

    expect(sent).toEqual([])
  })

  it("tracks calls in flight", async () => {
    let releaseExecute: (value: RealtimeToolExecutionResult) => void = () => {}
    const execute = jest.fn(
      () =>
        new Promise<RealtimeToolExecutionResult>((resolve) => {
          releaseExecute = resolve
        })
    )
    const { runtime } = makeRuntime(execute as unknown as jest.Mock)

    const pending = runtime.handleToolCall({ callId: "c1", name: "search", arguments: "{}" })
    await Promise.resolve()
    expect(runtime.pending).toBe(1)

    releaseExecute({ result: null })
    await pending
    expect(runtime.pending).toBe(0)
  })

  it("clears in-flight state on reset", async () => {
    const execute = jest.fn(() => new Promise<RealtimeToolExecutionResult>(() => {}))
    const { runtime } = makeRuntime(execute as unknown as jest.Mock)

    void runtime.handleToolCall({ callId: "c1", name: "search", arguments: "{}" })
    await Promise.resolve()
    runtime.reset()

    expect(runtime.pending).toBe(0)
    expect(cancelRealtimeToolApproval).toHaveBeenCalledWith("s1", "c1")
    expect(runtime.records).toEqual([
      expect.objectContaining({ callId: "c1", name: "search", status: "cancelled" }),
    ])
  })

  it("names a call apart from the same number on an earlier connection (N08)", async () => {
    const execute = jest.fn(async (_request: { callId: string }) => ({ result: "ok" }))
    const { runtime, sent } = makeRuntime(execute as unknown as jest.Mock)
    const call = { callId: "c1", name: "search", arguments: "{}" }

    await runtime.handleToolCall(call)
    runtime.reset()
    await runtime.handleToolCall(call)

    expect(execute.mock.calls.map(([{ callId }]) => callId)).toEqual(["c1", "c1@1"])
    expect(runtime.records.map(({ callId }) => callId)).toEqual(["c1", "c1@1"])
    // The provider only knows its own number.
    expect(
      sent.flatMap((event) =>
        event.type === "conversation-item-create" && event.item.type === "function-call-output"
          ? [event.item.callId]
          : []
      )
    ).toEqual(["c1", "c1"])
  })

  it("invalidates one provider-cancelled call and drops its late result", async () => {
    let releaseExecute: (value: RealtimeToolExecutionResult) => void = () => {}
    let observedSignal: AbortSignal | undefined
    const execute = jest.fn(
      (request: { signal: AbortSignal }) =>
        new Promise<RealtimeToolExecutionResult>((resolve) => {
          observedSignal = request.signal
          releaseExecute = resolve
        })
    )
    const { runtime, sent } = makeRuntime(execute as unknown as jest.Mock)
    const pending = runtime.handleToolCall({ callId: "c1", name: "search", arguments: "{}" })
    await Promise.resolve()

    runtime.cancel("c1")
    expect(observedSignal?.aborted).toBe(true)
    releaseExecute({ result: "too late" })
    await pending

    expect(cancelRealtimeToolApproval).toHaveBeenCalledWith("s1", "c1")
    expect(runtime.pending).toBe(0)
    expect(runtime.records).toEqual([
      expect.objectContaining({ callId: "c1", name: "search", status: "cancelled" }),
    ])
    expect(sent).toEqual([])
  })

  it("keeps what came of a tool, and does not send it", async () => {
    const effect = { done: false, what: "which-task" }
    const { runtime, sent } = makeRuntime(
      jest.fn(async () => ({ result: "Ask which one.", effect }))
    )
    await runtime.handleToolCall({ callId: "c", name: "stop_task", arguments: "{}" })
    expect(runtime.records[0]).toMatchObject({ status: "completed", effect })
    expect(JSON.stringify(sent)).not.toContain("which-task")
  })

  it("records completed, rejected and failed lifecycle outcomes", async () => {
    const { runtime } = makeRuntime()
    await runtime.handleToolCall({ callId: "ok", name: "search", arguments: "{}" })
    requestRealtimeToolApproval.mockResolvedValueOnce({ approved: false, reason: "user" })
    await runtime.handleToolCall({ callId: "no", name: "write", arguments: "{}" })
    await runtime.handleToolCall({ callId: "bad", name: "broken", arguments: "{" })

    expect(runtime.records.map(({ callId, status }) => [callId, status])).toEqual([
      ["ok", "completed"],
      ["no", "rejected"],
      ["bad", "failed"],
    ])
  })
})
