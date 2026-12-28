import fixture from "@/crates/cognia-remote-desktop/fixtures/frame-v1.json"
import {
  encodeNativeInput,
  decodeNativeFrameHeader,
  NativeFrameDecoder,
  NATIVE_FRAME_MAX_BYTES,
  typedTextBytes,
  type NativeFrame,
  type NativeInputResult,
} from "./frames"

/** Everything the decoder hands out, in the order it does. */
function decoding(receipts = false) {
  const events: (NativeFrame | NativeInputResult)[] = []
  const decoder = new NativeFrameDecoder(
    (frame) => events.push(frame),
    receipts ? (result) => events.push(result) : undefined
  )
  return { decoder, events }
}
function decodeOne(bytes: Uint8Array): NativeFrame {
  const { decoder, events } = decoding()
  decoder.push(bytes)
  decoder.finish()
  expect(events).toHaveLength(1)
  return events[0] as NativeFrame
}

test("native input uses a bounded length-prefixed local control message", () => {
  const input = {
    frameId: "00112233-4455-6677-8899-aabbccddeeff",
    point: { x: 1, y: 2 },
    action: { kind: "click" as const, button: "left" as const, count: 2 },
  }
  const bytes = encodeNativeInput(input)
  expect(new DataView(bytes.buffer).getUint32(0)).toBe(bytes.length - 4)
  expect(JSON.parse(new TextDecoder().decode(bytes.subarray(4)))).toEqual(input)
  expect(() => encodeNativeInput({ ...input, frameId: "invalid" })).toThrow()
  expect(() =>
    encodeNativeInput({ ...input, action: { kind: "typeText", text: "x".repeat(33000) } })
  ).toThrow()
})

test("typed text is measured in the bytes the Host counts", () => {
  expect(typedTextBytes("ab")).toBe(2)
  expect(typedTextBytes("界")).toBe(3)
})

const vector = () => Uint8Array.from(Buffer.from(fixture.hex, "hex"))
describe("native frame decoder", () => {
  it("decodes the shared Rust header and JPEG vector", () => {
    const frame = decodeOne(vector())
    expect(frame).toMatchObject({
      frameId: fixture.frameId,
      fence: fixture.fence,
      width: fixture.width,
      height: fixture.height,
      capturedAtMs: fixture.capturedAtMs,
    })
    expect(frame.jpeg.slice(0, 2)).toEqual(new Uint8Array([255, 216]))
    expect(frame.payloadBytes + 64).toBe(vector().length)
  })
  it("decodes the shared header-only proof refresh", () => {
    const bytes = Uint8Array.from(Buffer.from(fixture.unchanged.hex, "hex"))
    const frame = decodeOne(bytes)
    expect(frame).toMatchObject({
      encoding: "unchanged",
      frameId: fixture.unchanged.frameId,
      capturedAtMs: fixture.unchanged.capturedAtMs,
      fence: fixture.fence,
      payloadBytes: 0,
    })
    expect(frame.jpeg).toHaveLength(0)
    const mixed = decoding()
    mixed.decoder.push(new Uint8Array([...vector(), ...bytes]))
    expect(mixed.events).toEqual([
      expect.objectContaining({ encoding: "jpeg" }),
      expect.objectContaining({ encoding: "unchanged" }),
    ])
    bytes[5] = 1
    expect(() => decodeOne(bytes)).toThrow()
    const bad = vector()
    bad[5] = 2
    expect(() => decodeOne(bad)).toThrow()
  })
  it("hands out split receipts and frames in the order the Host wrote them", () => {
    const { decoder, events } = decoding(true)
    const ack = new Uint8Array(64)
    ack.set([67, 71, 73, 82, 0, 0, 0, 19, 2])
    decoder.push(ack.subarray(0, 12))
    expect(events).toEqual([])
    decoder.push(Uint8Array.from([...ack.subarray(12), ...vector(), ...ack]))
    expect(events).toEqual([
      { sequence: 19, status: "stale" },
      expect.objectContaining({ frameId: fixture.frameId }),
      { sequence: 19, status: "stale" },
    ])
    ack[8] = 99
    expect(() => decoder.push(ack)).toThrow()
    const observing = decoding()
    ack[8] = 2
    expect(() => observing.decoder.push(ack)).toThrow("remote_desktop_frame_invalid")
  })
  it("reassembles split headers, 16 KiB chunks and coalesced frames", () => {
    const bytes = vector()
    const { decoder, events } = decoding()
    decoder.push(bytes.slice(0, 17))
    expect(events).toHaveLength(0)
    decoder.push(bytes.slice(17))
    expect(events).toHaveLength(1)
    decoder.push(new Uint8Array([...bytes, ...bytes]))
    expect(events).toHaveLength(3)
    decoder.finish()
    const chunked = decoding()
    for (let offset = 0; offset < bytes.length; offset += 19)
      chunked.decoder.push(bytes.slice(offset, offset + 19))
    chunked.decoder.finish()
    expect(chunked.events).toEqual([events[0]])
  })
  it("copies a 1 MiB frame once, however many chunks carry it", () => {
    const frame = new Uint8Array(NATIVE_FRAME_MAX_BYTES)
    frame.set(vector().subarray(0, 64))
    new DataView(frame.buffer).setUint32(8, frame.length - 64)
    frame.set([0xff, 0xd8], 64)
    frame.set([0xff, 0xd9], frame.length - 2)
    const { decoder, events } = decoding()
    const set = jest.spyOn(Uint8Array.prototype, "set")
    let copied = 0
    try {
      for (let offset = 0; offset < frame.length; offset += 16 * 1024)
        decoder.push(frame.subarray(offset, offset + 16 * 1024))
      copied = set.mock.calls.reduce((sum, [part]) => sum + part.length, 0)
    } finally {
      set.mockRestore()
    }
    expect(Buffer.compare((events[0] as NativeFrame).jpeg, frame.subarray(64))).toBe(0)
    expect(copied).toBe(frame.length)
  })
  it.each([0, 4, 5, 6, 20, 56])("refuses invalid header byte %i", (offset) => {
    const bytes = vector()
    bytes[offset]! ^= 1
    expect(() => decodeOne(bytes)).toThrow("remote_desktop_frame_invalid")
  })
  it("bounds payload size, integer precision and rejects truncated or non-JPEG frames", () => {
    const bytes = vector()
    new DataView(bytes.buffer).setUint32(8, NATIVE_FRAME_MAX_BYTES)
    expect(() => decodeNativeFrameHeader(bytes)).toThrow()
    const unsafe = vector()
    new DataView(unsafe.buffer).setBigUint64(24, BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1))
    expect(() => decodeNativeFrameHeader(unsafe)).toThrow()
    expect(() => decodeOne(vector().slice(0, -1))).toThrow()
    const wrongJpeg = vector()
    wrongJpeg[64] = 0
    expect(() => decodeOne(wrongJpeg)).toThrow()
    const { decoder } = decoding()
    decoder.push(vector().slice(0, 30))
    expect(() => decoder.finish()).toThrow()
    expect(() => decoder.push(new Uint8Array(NATIVE_FRAME_MAX_BYTES + 1))).toThrow()
  })
})
