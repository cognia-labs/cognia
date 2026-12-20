import { base64ToArrayBuffer, base64ToBytes } from "./_base64"

describe("TTS provider base64 decoding", () => {
  it("decodes base64 strings into exact byte arrays", () => {
    expect(Array.from(base64ToBytes("SGVsbG8="))).toEqual([72, 101, 108, 108, 111])
    expect(base64ToBytes("").length).toBe(0)
  })

  it("decodes base64 strings into an ArrayBuffer of matching bytes", () => {
    const buf = base64ToArrayBuffer("AQID")
    expect(buf.byteLength).toBe(3)
    expect(Array.from(new Uint8Array(buf))).toEqual([1, 2, 3])
  })
})
