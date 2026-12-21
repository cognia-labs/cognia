import { attachWorkflowRenderer, workflowRenderer, type WorkflowPort } from "./workflow-channel"

it("refuses a different session's ready state and closes outstanding sends on disconnect", async () => {
  const send = jest.fn()
  let receive!: (value: unknown) => void
  let disconnect!: () => void
  const port: WorkflowPort = {
    send,
    listen(onMessage, onClose) {
      receive = onMessage
      disconnect = onClose
      return jest.fn()
    },
  }
  const client = attachWorkflowRenderer(port, { sessionId: "one" })
  const ready = {
    kind: "state",
    sessionId: "one",
    state: "ready",
    ticket: "t",
    selected: "a",
    choices: [{ id: "a", label: "Demo", providerId: "ext", propose: false }],
  }
  receive({ ...ready, sessionId: "two" })
  expect(client.view.state).not.toBe("ready")
  receive(ready)
  expect(client.view.state).toBe("ready")
  const pending = client.turn("hello")
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "turn", text: "hello" }))
  disconnect()
  expect(await pending).toBe(false)
  expect(workflowRenderer("one")?.view.state).toBe("unavailable")
  expect(await client.turn("never")).toBe(false)
})

it("applies ordered transcript edits to the bound pane and releases its stream on disconnect", async () => {
  const { useChatStore } = await import("@/stores/chat")
  const send = jest.fn()
  let receive!: (value: unknown) => void
  let disconnect!: () => void
  const sessionId = "projected"
  const client = attachWorkflowRenderer(
    {
      send,
      listen(f, d) {
        receive = f
        disconnect = d
        return jest.fn()
      },
    },
    { sessionId }
  )
  receive({ kind: "state", sessionId, state: "ready", ticket: "t", choices: [] })
  const user = { id: "u1", role: "user", parts: [{ type: "text", text: "query" }] }
  const assistant = {
    id: "a1",
    role: "assistant",
    parts: [{ type: "text", text: "partial", state: "streaming" }],
  }
  const first = {
    kind: "transcript",
    sessionId,
    seq: 1,
    from: 0,
    messages: [user],
    status: "streaming",
    errorMessage: null,
    turnId: "u1",
  }
  receive({ ...first, sessionId: "other" })
  expect(client.transcript).toBeUndefined()
  receive(first)
  receive({ ...first, seq: 2, from: 1, messages: [assistant] })
  receive(first)
  expect(client.transcript?.messages).toEqual([user, assistant])
  expect(useChatStore.getState().sessions[sessionId].messages).toEqual([user, assistant])
  const stopping = client.stopChat()
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ kind: "stop-chat", turnId: "u1", ticket: "t" })
  )
  receive({
    kind: "accepted",
    sessionId,
    requestId: send.mock.calls.at(-1)?.[0].requestId,
    accepted: true,
  })
  expect(await stopping).toBe(true)
  receive({
    ...first,
    seq: 3,
    from: 2,
    messages: [],
    status: "error",
    errorMessage: "message rejected",
  })
  expect(useChatStore.getState().sessions[sessionId]).toMatchObject({
    status: "error",
    errorMessage: "message rejected",
  })
  receive({ ...first, seq: 4 })
  disconnect()
  expect(useChatStore.getState().sessions[sessionId].status).not.toBe("streaming")
  expect(await client.stopChat()).toBe(false)
})

it("never applies a missing suffix or accepts an unrelated run", async () => {
  const sessionId = "sequenced",
    squadId = "team"
  let receive!: (x: unknown) => void
  const send = jest.fn()
  const client = attachWorkflowRenderer(
    {
      send,
      listen(f) {
        receive = f
        return jest.fn()
      },
    },
    { sessionId, squadId }
  )
  receive({ kind: "state", sessionId, squadId, state: "ready", ticket: "t", choices: [] })
  receive({
    kind: "squad",
    sessionId,
    squadId,
    runId: "foreign",
    status: "running",
    allowedActions: ["stop"],
    steps: [],
  })
  expect(await client.control("foreign", "stop")).toBe(false)
  receive({
    kind: "transcript",
    sessionId,
    squadId,
    seq: 2,
    from: 1,
    messages: [],
    status: "idle",
    errorMessage: null,
  })
  expect(client.view.state).toBe("unavailable")
})

it("returns the native refusal for a control only on the matching run request", async () => {
  const scope = { sessionId: "controller", squadId: "sq" }
  const runId = "execution:team:own"
  let receive!: (frame: unknown) => void
  const send = jest.fn()
  const client = attachWorkflowRenderer(
    {
      send,
      listen(fn) {
        receive = fn
        return jest.fn()
      },
    },
    scope
  )
  receive({ ...scope, kind: "state", state: "ready", ticket: "t", choices: [] })
  receive({
    ...scope,
    kind: "transcript",
    seq: 1,
    from: 0,
    status: "idle",
    errorMessage: null,
    messages: [
      { id: "m", role: "assistant", parts: [{ type: "squad-run", squadId: "sq", runId }] },
    ],
  })
  receive({
    ...scope,
    kind: "squad",
    runId,
    status: "running",
    steps: [],
    allowedActions: ["pause", "stop"],
  })
  const paused = client.control(runId, "pause")
  const requestId = send.mock.calls.at(-1)?.[0].requestId
  receive({ ...scope, kind: "accepted", requestId: "other", accepted: false, reason: "forbidden" })
  expect(client.controlReason).toBeUndefined()
  receive({ ...scope, kind: "accepted", requestId, accepted: false, reason: "source_rejected" })
  expect(client.controlReason).toBe("source_rejected")
  expect(await paused).toBe(false)
  const stopped = client.stopChat()
  receive({
    ...scope,
    kind: "accepted",
    requestId: send.mock.calls.at(-1)?.[0].requestId,
    accepted: true,
  })
  expect(await stopped).toBe(true)
  expect(client.controlReason).toBeUndefined()
})
