/** @jest-environment node */
import { decodeRovoEvent, readRovoStream } from "./events"

describe("Rovo Dev native event contract", () => {
  it("decodes Atlassian part wrappers without dropping fragmented JSON", () => {
    expect(
      decodeRovoEvent("part_delta", {
        delta: { part_delta_kind: "tool_call", tool_call_id: "t", args_delta: '{"a":' },
      })
    ).toEqual({
      kind: "tool-call",
      data: { part_delta_kind: "tool_call", tool_call_id: "t", args_delta: '{"a":' },
    })
  })
  it("preserves named SSE events, comments and split frames", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const t of [
          ": keepalive\n\nevent: te",
          'xt\ndata: {"content_delta":"ok"}\n\nevent: close\ndata: {}\n\n',
        ])
          c.enqueue(new TextEncoder().encode(t))
        c.close()
      },
    })
    const events = []
    for await (const e of readRovoStream(body)) events.push(e)
    expect(events).toEqual([
      { kind: "text", data: { content_delta: "ok" } },
      { kind: "close", data: {} },
    ])
  })
  describe("frame limit", () => {
    const frame = (length: number) =>
      new TextEncoder().encode(
        `event: text\ndata: ${JSON.stringify({ content: "x".repeat(length) })}\n\n`
      )
    const read = async (chunks: Uint8Array[]) => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          for (const chunk of chunks) c.enqueue(chunk)
          c.close()
        },
      })
      const events = []
      for await (const event of readRovoStream(body)) events.push(event)
      return events
    }

    it("applies to each frame, not to what one network read brings", async () => {
      const one = frame(1_100_000)
      const both = Buffer.concat([one, one])
      expect(await read([one, one])).toHaveLength(2)
      expect(await read([both])).toHaveLength(2)
      // The first frame's end and most of the second in one read.
      expect(await read([both.subarray(0, 10), both.subarray(10)])).toHaveLength(2)
    })

    it("refuses a frame over the limit, complete or still arriving", async () => {
      const large = frame(2_200_000)
      await expect(read([large])).rejects.toThrow(/2 MiB/)
      await expect(read([large.subarray(0, 2_150_000)])).rejects.toThrow(/2 MiB/)
    })
  })
  it("rejects unknown execution events and malformed known events", () => {
    expect(() => decodeRovoEvent("imagined-success", {})).toThrow(/Unsupported/)
    expect(() => decodeRovoEvent("part_start", {})).toThrow(/Malformed/)
  })
})
