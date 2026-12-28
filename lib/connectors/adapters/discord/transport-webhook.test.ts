/**
 * Tests for the Discord Interactions Webhook transport. The Rust route has
 * already verified the signature and answered PING/ACK; this transport just
 * projects the emitted interaction into the ConnectorBus callback pipeline.
 */

import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { getBus } from "@/lib/connectors/bus"
import { startWebhookTransport } from "./transport-webhook"

jest.mock("@tauri-apps/api/event", () => ({ listen: jest.fn() }))
jest.mock("@/lib/connectors/bus", () => {
  const dispatchConnectorCallback = jest.fn(async () => "terminal")
  return { getBus: () => ({ dispatchConnectorCallback }) }
})

const mockListen = listen as jest.Mock
const busDispatch = (getBus() as unknown as { dispatchConnectorCallback: jest.Mock })
  .dispatchConnectorCallback

function makeListen() {
  let handler: (e: { payload: unknown }) => void = () => {}
  const unlisten = jest.fn()
  mockListen.mockImplementation(async (_name: string, h: (e: { payload: unknown }) => void) => {
    handler = h
    return unlisten
  })
  return { emit: (payload: unknown) => handler({ payload }), unlisten }
}

const componentInteraction = {
  type: 3,
  id: "i1",
  token: "tok",
  channel_id: "c1",
  member: { user: { id: "u1", username: "U" } },
  data: { custom_id: "a2ui:s:c:go", component_type: 2 },
}

const mockInvoke = invoke as jest.Mock
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  mockListen.mockReset()
  mockInvoke.mockReset().mockResolvedValue([])
  busDispatch.mockClear()
})

describe("startWebhookTransport", () => {
  it("subscribes to the adapter's webhook channel", async () => {
    makeListen()
    const ctrl = new AbortController()
    await startWebhookTransport({
      adapterId: "dc-1",
      selfId: "self",
      signal: ctrl.signal,
      emit: jest.fn(async () => {}),
    })
    expect(mockListen).toHaveBeenCalledWith("connectors://webhook/dc-1", expect.any(Function))
  })

  it("dispatches a component interaction as a connector callback", async () => {
    const bridge = makeListen()
    const ctrl = new AbortController()
    await startWebhookTransport({
      adapterId: "dc-1",
      selfId: "self",
      signal: ctrl.signal,
      emit: jest.fn(async () => {}),
    })
    bridge.emit(componentInteraction)
    await flush()
    expect(busDispatch).toHaveBeenCalledTimes(1)
  })

  it("forwards verified application commands to adapter ingress", async () => {
    const bridge = makeListen()
    const emit = jest.fn(async () => {})
    const ctrl = new AbortController()
    await startWebhookTransport({ adapterId: "dc-1", selfId: "self", signal: ctrl.signal, emit })
    bridge.emit({
      ...componentInteraction,
      type: 2,
      data: { type: 1, name: "ask", options: [{ name: "prompt", type: 3, value: "hello" }] },
    })
    await flush()
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        plainText: "/ask\nprompt: hello",
        mentions: { selfMentioned: true, users: [] },
      })
    )
    expect(busDispatch).not.toHaveBeenCalled()
  })

  it("ignores non-interaction and non-object payloads", async () => {
    const bridge = makeListen()
    const ctrl = new AbortController()
    await startWebhookTransport({
      adapterId: "dc-1",
      selfId: "self",
      signal: ctrl.signal,
      emit: jest.fn(async () => {}),
    })
    bridge.emit("not-an-object")
    bridge.emit({ type: 2, id: "i2", token: "t", channel_id: "c1", data: {} }) // command → parse returns null
    await flush()
    expect(busDispatch).not.toHaveBeenCalled()
  })

  describe("interactions Discord was told are received (C10)", () => {
    type Row = { id: string; payload: string; receivedAt: number; admitted: boolean }
    let journal: Row[]
    beforeEach(() => {
      journal = [
        {
          id: "row-1",
          payload: JSON.stringify(componentInteraction),
          receivedAt: 1,
          admitted: false,
        },
      ]
      mockInvoke.mockImplementation(async (command: string, args: { id?: string }) => {
        if (command === "connectors_webhook_inbound_list")
          return journal.map((entry) => ({ ...entry }))
        const row = journal.find((entry) => entry.id === args.id)
        if (command === "connectors_webhook_inbound_claim") {
          if (row) row.admitted = true
          return row !== undefined
        }
        if (command === "connectors_webhook_inbound_ack")
          journal = journal.filter((entry) => entry !== row)
        return undefined
      })
    })
    const start = (onWaiting?: (waiting: boolean) => void) =>
      startWebhookTransport({
        adapterId: "dc-1",
        selfId: "self",
        signal: new AbortController().signal,
        emit: jest.fn(async () => {}),
        onWaiting,
      })

    it("handles a click journaled before the app went away, once", async () => {
      makeListen()
      const handle = await start()
      await flush()
      expect(busDispatch).toHaveBeenCalledTimes(1)
      expect(busDispatch).toHaveBeenCalledWith(
        expect.objectContaining({ triggerId: "a2ui:s:c:go", originatingMessageId: undefined })
      )
      expect(journal).toEqual([])
      handle.stop()
      const again = await start()
      await flush()
      expect(busDispatch).toHaveBeenCalledTimes(1)
      again.stop()
    })

    it("keeps a click until the bus has recorded it", async () => {
      makeListen()
      busDispatch.mockResolvedValueOnce("retry")
      const onWaiting = jest.fn()
      const handle = await start(onWaiting)
      await flush()
      expect(journal).toHaveLength(1)
      expect(onWaiting.mock.calls).toEqual([[true]])
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(busDispatch).toHaveBeenCalledTimes(2)
      expect(journal).toEqual([])
      expect(onWaiting.mock.calls).toEqual([[true], [false]])
      handle.stop()
    })
  })

  it("unlistens on stop() and on abort", async () => {
    const bridge = makeListen()
    const ctrl = new AbortController()
    const handle = await startWebhookTransport({
      adapterId: "dc-1",
      selfId: "self",
      signal: ctrl.signal,
      emit: jest.fn(async () => {}),
    })
    handle.stop()
    expect(bridge.unlisten).toHaveBeenCalledTimes(1)
  })

  it("aborting the signal unlistens the subscription", async () => {
    const bridge = makeListen()
    const ctrl = new AbortController()
    await startWebhookTransport({
      adapterId: "dc-1",
      selfId: "self",
      signal: ctrl.signal,
      emit: jest.fn(async () => {}),
    })
    ctrl.abort()
    expect(bridge.unlisten).toHaveBeenCalledTimes(1)
  })

  it("disposes listener immediately if aborted during async listen registration (QQ-07 sibling)", async () => {
    let resolveListen!: (unlisten: () => void) => void
    const unlisten = jest.fn()
    mockListen.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveListen = resolve
        })
    )
    const ctrl = new AbortController()
    const pending = startWebhookTransport({
      adapterId: "dc-1",
      selfId: "self",
      signal: ctrl.signal,
      emit: jest.fn(async () => {}),
    })
    await Promise.resolve()
    ctrl.abort()
    resolveListen(unlisten)
    await pending
    expect(unlisten).toHaveBeenCalledTimes(1)
  })
})
