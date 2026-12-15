import { PassThrough } from "node:stream"

import { RpcFrameSink } from "./duplex"
import { RpcError, RpcPeer } from "./peer"

describe("RpcPeer", () => {
  it("rejects timed-out and already-cancelled calls with stable codes", async () => {
    const readable = new PassThrough()
    const writable = new PassThrough()
    const peer = new RpcPeer({ readable, writable })

    await expect(peer.call("runtime/status", {}, { timeoutMs: 5 })).rejects.toMatchObject({
      code: "timeout",
      rpcCode: -32008,
    })
    const controller = new AbortController()
    controller.abort()
    await expect(
      peer.call("runtime/status", {}, { signal: controller.signal })
    ).rejects.toMatchObject({
      code: "cancelled",
      rpcCode: -32007,
    })

    peer.close()
    readable.end()
    writable.end()
  })

  it("rejects an oversized outgoing frame before writing it", async () => {
    const readable = new PassThrough()
    const writable = new PassThrough()
    const peer = new RpcPeer({ readable, writable, maxFrameBytes: 64 })

    await expect(peer.call("audit/query", { sessionId: "x".repeat(100) })).rejects.toBeInstanceOf(
      RpcError
    )
    expect(writable.readableLength).toBe(0)

    peer.close()
    readable.end()
    writable.end()
  })
})

it("settles writes after sync error or close", async () => {
  for (const sync of [true, false]) {
    const sink = sync
      ? new RpcFrameSink(() => {
          throw new Error("sink failed")
        })
      : new PassThrough()
    if (sink instanceof PassThrough) jest.spyOn(sink, "write").mockReturnValue(false)
    const peer = new RpcPeer({ readable: new PassThrough(), writable: sink })
    const sent = peer.notify("initialized", {})
    if (sink instanceof PassThrough) sink.destroy()
    await expect(
      Promise.race([sent, new Promise((resolve) => setTimeout(resolve, 100))])
    ).rejects.toThrow()
  }
})
it("releases a stalled drain on timeout", async () => {
  const sink = new PassThrough()
  jest.spyOn(sink, "write").mockReturnValue(false)
  const peer = new RpcPeer({ readable: new PassThrough(), writable: sink })
  await expect(peer.call("runtime/status", {}, { timeoutMs: 5 })).rejects.toMatchObject({
    code: "timeout",
  })
  expect(sink.listenerCount("drain")).toBe(0)
})
