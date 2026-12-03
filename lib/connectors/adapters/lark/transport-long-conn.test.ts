/**
 * Long-connection transport tests.
 *
 * The binary protobuf protocol now lives in Rust; this TS layer just opens the
 * Rust handle (`connectorsLarkWsOpen`) and consumes complete event envelopes
 * delivered on `connectors://lark-ws/<handleId>/event`.
 *
 * These drive the SEAM (`setConnectorListen`), not `@tauri-apps/api/event`.
 * That is deliberate: the transport used to import Tauri's `listen` directly,
 * which threw on the headless brain (no `__TAURI_INTERNALS__`) and left an open
 * Feishu socket behind. A test that mocks the Tauri module cannot see that —
 * it stubs out the exact boundary that breaks. Swapping the seam is what the
 * brain does at boot, so exercising the seam is what proves the transport works
 * there.
 *
 * Mocks: connectorsLarkWsOpen, connectorsLarkWsClose, the connectorListen seam.
 * Pattern: open → push /event envelopes → assert yield; abort → handle closed.
 */

import { setConnectorListen, type ConnectorListenFn } from "@/lib/connectors/events"
import {
  connectorsLarkCallbackRespond,
  connectorsLarkWsOpen,
  connectorsLarkWsClose,
} from "@/lib/connectors/tauri/commands"
import { startLarkLongConn, type LarkWsStatusEvent } from "./transport-long-conn"

const mockOpen = connectorsLarkWsOpen as jest.Mock
const mockClose = connectorsLarkWsClose as jest.Mock
const mockRespond = connectorsLarkCallbackRespond as jest.Mock

jest.mock("@/lib/connectors/tauri/commands", () => ({
  connectorsLarkCallbackRespond: jest.fn(),
  connectorsLarkWsOpen: jest.fn(),
  connectorsLarkWsClose: jest.fn(),
}))

function createFakeWsSession() {
  let eventHandler: ((event: { payload: string }) => void) | null = null
  let closeHandler: (() => void) | null = null
  let listenCallCount = 0
  let handlersResolve: () => void = () => {}
  const handlersReadyP = new Promise<void>((r) => {
    handlersResolve = r
  })

  const listenImpl = jest.fn().mockImplementation(async (eventName: string, handler: unknown) => {
    listenCallCount++
    if ((eventName as string).endsWith("/event")) {
      eventHandler = handler as (event: { payload: string }) => void
    } else if ((eventName as string).endsWith("/close")) {
      closeHandler = handler as () => void
    }
    if (listenCallCount >= 2) handlersResolve()
    return jest.fn()
  })

  return {
    listenImpl,
    waitForListeners: () => handlersReadyP,
    push(envelope: unknown) {
      eventHandler?.({ payload: JSON.stringify(envelope) })
    },
    triggerClose() {
      closeHandler?.()
    },
  }
}

function makeLarkEnvelope(msgId: string) {
  return {
    schema: "2.0",
    header: { event_id: `evt_${msgId}`, event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_id: { open_id: "ou_user_001" } },
      message: {
        message_id: msgId,
        chat_id: "oc_chat_001",
        chat_type: "p2p",
        message_type: "text",
        content: '{"text":"hello"}',
      },
    },
  }
}

/** Install a listener behind the seam and restore the default afterwards. */
function installSeam(fn: ConnectorListenFn) {
  const previous = setConnectorListen(fn)
  restoreSeam = () => setConnectorListen(previous)
}
let restoreSeam: (() => void) | null = null

beforeEach(() => {
  jest.clearAllMocks()
  mockOpen.mockResolvedValue("lark-handle-id")
  mockClose.mockResolvedValue(undefined)
  mockRespond.mockResolvedValue(true)
})

afterEach(() => {
  restoreSeam?.()
  restoreSeam = null
})

describe("startLarkLongConn", () => {
  it("carries callback ids separately from the parsed platform envelope", async () => {
    const session = createFakeWsSession()
    installSeam(session.listenImpl)
    const ctrl = new AbortController()
    const gen = startLarkLongConn({ adapterId: "lark-1", signal: ctrl.signal })
    const next = gen.next()
    await session.waitForListeners()
    const envelope = makeLarkEnvelope("om_callback")
    session.push({ ...envelope, _cognia_callback_id: "reply-1" })
    expect(await next).toEqual({ done: false, value: { envelope, callbackId: "reply-1" } })
    ctrl.abort()
    await gen.return(undefined)
  })

  it("yields envelopes delivered on the /event channel", async () => {
    const session = createFakeWsSession()
    installSeam(session.listenImpl)

    const ctrl = new AbortController()
    const yielded: string[] = []

    const collectorDone = (async () => {
      for await (const envelope of startLarkLongConn({
        adapterId: "lark-1",
        signal: ctrl.signal,
        _backoffBaseMs: 1,
      })) {
        yielded.push(envelope.envelope.event.message!.message_id)
        if (yielded.length >= 2) break
      }
    })()

    await session.waitForListeners()

    session.push(makeLarkEnvelope("om_001"))
    await new Promise((r) => setTimeout(r, 10))
    session.push(makeLarkEnvelope("om_002"))
    await new Promise((r) => setTimeout(r, 10))

    ctrl.abort()
    await collectorDone

    expect(mockOpen).toHaveBeenCalledWith("lark-1", expect.any(String))
    expect(yielded).toEqual(["om_001", "om_002"])
  }, 10000)

  it("registers listeners before calling connectorsLarkWsOpen so early frames are never dropped (F01)", async () => {
    const order: string[] = []
    let eventHandler: ((event: { payload: string }) => void) | null = null
    installSeam(
      jest.fn().mockImplementation(async (topic: string, handler: unknown) => {
        order.push(`listen:${topic}`)
        if (topic.endsWith("/event")) {
          eventHandler = handler as (event: { payload: string }) => void
        }
        return jest.fn()
      })
    )
    mockOpen.mockImplementation(async (_adapterId: string, handleId: string) => {
      order.push(`open:${handleId}`)
      // Simulate a frame arriving synchronously during open before open resolves.
      eventHandler?.({ payload: JSON.stringify(makeLarkEnvelope("om_early")) })
      return handleId
    })

    const ctrl = new AbortController()
    const gen = startLarkLongConn({
      adapterId: "lark-1",
      signal: ctrl.signal,
      _generateHandleId: () => "11111111-1111-4111-8111-111111111111",
    })
    const first = await gen.next()
    expect(first.done).toBe(false)
    expect(first.value?.envelope.event.message?.message_id).toBe("om_early")
    expect(order).toEqual([
      "listen:connectors://lark-ws/11111111-1111-4111-8111-111111111111/event",
      "listen:connectors://lark-ws/11111111-1111-4111-8111-111111111111/close",
      "open:11111111-1111-4111-8111-111111111111",
    ])
    ctrl.abort()
    await gen.return(undefined)
  })

  it("dispatches card callbacks via onCardCallback without queuing behind ordinary messages (F07)", async () => {
    const session = createFakeWsSession()
    installSeam(session.listenImpl)
    mockOpen.mockImplementation(async (_adapterId: string, handleId: string) => handleId)

    const fastCallbacks: string[] = []
    const ctrl = new AbortController()
    const gen = startLarkLongConn({
      adapterId: "lark-1",
      signal: ctrl.signal,
      onCardCallback: (event) => {
        fastCallbacks.push(event.callbackId ?? "none")
      },
    })
    const firstNext = gen.next()
    await session.waitForListeners()

    // Push an ordinary message first (never consumed yet), then a card callback.
    session.push({ ...makeLarkEnvelope("om_slow"), _cognia_ingest_ack_id: "ack-1" })
    session.push({
      schema: "2.0",
      header: { event_id: "evt_card", event_type: "card.action.trigger" },
      event: {},
      _cognia_callback_id: "cb-fast",
    })

    // Card callback must fire immediately without calling gen.next() a second time.
    expect(fastCallbacks).toEqual(["cb-fast"])
    const yielded = await firstNext
    expect(yielded.value?.ingestAckId).toBe("ack-1")
    ctrl.abort()
    await gen.return(undefined)
  })

  it("subscribes through the swappable seam, not Tauri's listen", async () => {
    // The headless brain swaps this seam for a `/ws/events` listener. If the
    // transport ever imports `@tauri-apps/api/event` again, the swapped
    // listener sees nothing and Feishu silently stops delivering on cloud.
    const session = createFakeWsSession()
    installSeam(session.listenImpl)
    mockOpen.mockImplementation(async (_adapterId: string, handleId: string) => handleId)

    const ctrl = new AbortController()
    const collectorDone = (async () => {
      for await (const _ of startLarkLongConn({
        adapterId: "lark-1",
        signal: ctrl.signal,
        _backoffBaseMs: 1,
        _generateHandleId: () => "lark-handle-id",
      })) {
        // drain
      }
    })()

    await session.waitForListeners()
    ctrl.abort()
    await collectorDone

    const topics = session.listenImpl.mock.calls.map((c: unknown[]) => c[0] as string)
    expect(topics).toEqual([
      "connectors://lark-ws/lark-handle-id/event",
      "connectors://lark-ws/lark-handle-id/close",
    ])
  }, 10000)

  it("never opens a leaked Rust handle when subscribing rejects", async () => {
    installSeam(jest.fn().mockRejectedValue(new Error("no __TAURI_INTERNALS__")))

    const ctrl = new AbortController()
    await expect(
      (async () => {
        for await (const _ of startLarkLongConn({
          adapterId: "lark-1",
          signal: ctrl.signal,
          _backoffBaseMs: 1,
        })) {
          // unreachable
        }
      })()
    ).rejects.toThrow("no __TAURI_INTERNALS__")

    expect(mockOpen).not.toHaveBeenCalled()
    expect(mockClose).not.toHaveBeenCalled()
  }, 10000)

  it("cleans up the first listener and never opens Rust when the second subscribe rejects", async () => {
    let call = 0
    const unlistenFirst = jest.fn()
    installSeam(
      jest.fn().mockImplementation(async () => {
        call += 1
        if (call === 1) return unlistenFirst
        throw new Error("close-channel subscribe failed")
      })
    )

    const ctrl = new AbortController()
    await expect(
      (async () => {
        for await (const _ of startLarkLongConn({
          adapterId: "lark-1",
          signal: ctrl.signal,
          _backoffBaseMs: 1,
        })) {
          // unreachable
        }
      })()
    ).rejects.toThrow("close-channel subscribe failed")

    expect(unlistenFirst).toHaveBeenCalledTimes(1)
    expect(mockOpen).not.toHaveBeenCalled()
    expect(mockClose).not.toHaveBeenCalled()
  }, 10000)

  it("closes the Rust handle when the signal aborts", async () => {
    const session = createFakeWsSession()
    installSeam(session.listenImpl)

    const ctrl = new AbortController()

    const collectorDone = (async () => {
      for await (const _ of startLarkLongConn({
        adapterId: "lark-1",
        signal: ctrl.signal,
        _backoffBaseMs: 1,
      })) {
        // drain
      }
    })()

    await session.waitForListeners()
    await new Promise((r) => setTimeout(r, 10))
    ctrl.abort()
    await collectorDone

    expect(mockClose).toHaveBeenCalledWith("lark-handle-id")
  }, 10000)

  it("ignores malformed (non-JSON) event payloads", async () => {
    const session = createFakeWsSession()
    installSeam(session.listenImpl)

    const ctrl = new AbortController()
    const yielded: string[] = []

    const collectorDone = (async () => {
      for await (const envelope of startLarkLongConn({
        adapterId: "lark-1",
        signal: ctrl.signal,
        _backoffBaseMs: 1,
      })) {
        yielded.push(envelope.envelope.event.message!.message_id)
        if (yielded.length >= 1) break
      }
    })()

    await session.waitForListeners()

    // Malformed frame must not throw or yield.
    const handler = (session.listenImpl.mock.calls.find((c: unknown[]) =>
      (c[0] as string).endsWith("/event")
    )?.[1] ?? (() => {})) as (e: { payload: string }) => void
    handler({ payload: "<not json>" })
    await new Promise((r) => setTimeout(r, 10))
    session.push(makeLarkEnvelope("om_ok"))
    await new Promise((r) => setTimeout(r, 10))

    ctrl.abort()
    await collectorDone

    expect(yielded).toEqual(["om_ok"])
  }, 10000)

  it("stops immediately when the signal is pre-aborted", async () => {
    installSeam(jest.fn().mockResolvedValue(jest.fn()))

    const ctrl = new AbortController()
    ctrl.abort()

    const collected: unknown[] = []
    for await (const e of startLarkLongConn({
      adapterId: "lark-1",
      signal: ctrl.signal,
      _backoffBaseMs: 1,
    })) {
      collected.push(e)
    }

    expect(collected).toHaveLength(0)
    expect(mockOpen).not.toHaveBeenCalled()
  })

  it("caps pending queue depth and NACKs overflowed events for retry (A15)", async () => {
    const session = createFakeWsSession()
    installSeam(session.listenImpl)
    mockOpen.mockImplementation(async (_adapterId: string, handleId: string) => handleId)

    const ctrl = new AbortController()
    const gen = startLarkLongConn({
      adapterId: "lark-cap",
      signal: ctrl.signal,
      _maxQueueDepth: 2,
    })
    const firstP = gen.next()
    await session.waitForListeners()

    // Push 3 events before draining the queue: 2 buffered, 3rd NACKed immediately.
    session.push({ ...makeLarkEnvelope("om_1"), _cognia_ingest_ack_id: "ack-1" })
    session.push({ ...makeLarkEnvelope("om_2"), _cognia_ingest_ack_id: "ack-2" })
    session.push({ ...makeLarkEnvelope("om_3"), _cognia_ingest_ack_id: "ack-3" })

    expect(mockRespond).toHaveBeenCalledTimes(1)
    expect(mockRespond).toHaveBeenCalledWith("ack-3", { ack: false })

    expect((await firstP).value?.ingestAckId).toBe("ack-1")
    expect((await gen.next()).value?.ingestAckId).toBe("ack-2")
    ctrl.abort()
    await gen.return(undefined)
  })

  it("forwards Rust WS connected/reconnecting lifecycle status events (IM04, IM08)", async () => {
    const statusHandlers: Array<(event: { payload: LarkWsStatusEvent }) => void> = []
    installSeam(
      jest.fn().mockImplementation(async (topic: string, handler: unknown) => {
        if (topic.endsWith("/status")) {
          statusHandlers.push(handler as (event: { payload: LarkWsStatusEvent }) => void)
        }
        return jest.fn()
      })
    )
    mockOpen.mockImplementation(async (_adapterId: string, handleId: string) => handleId)

    const statuses: LarkWsStatusEvent[] = []
    const ctrl = new AbortController()
    const gen = startLarkLongConn({
      adapterId: "lark-status",
      signal: ctrl.signal,
      onStatus: (status) => statuses.push(status),
    })
    const pending = gen.next()
    await new Promise((r) => setTimeout(r, 10))

    statusHandlers[0]?.({ payload: { state: "connected", reconnected: false, attempt: 0 } })
    statusHandlers[0]?.({ payload: { state: "reconnecting", attempt: 1, reason: "ws closed" } })
    statusHandlers[0]?.({ payload: { state: "connected", reconnected: true, attempt: 1 } })

    expect(statuses).toEqual([
      { state: "connected", reconnected: false, attempt: 0 },
      { state: "reconnecting", attempt: 1, reason: "ws closed" },
      { state: "connected", reconnected: true, attempt: 1 },
    ])
    ctrl.abort()
    await pending
  })
})
