import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  decodeBase64Utf8,
  encodeBase64Utf8,
} from "./base64"

describe("lib/utils/base64", () => {
  it("round-trips binary payloads including multi-chunk buffers (>32 KiB)", () => {
    const large = new Uint8Array(70_000)
    for (let i = 0; i < large.length; i += 1) large[i] = i & 0xff
    const encoded = bytesToBase64(large)
    expect(base64ToBytes(encoded)).toEqual(large)
  })

  it("round-trips base64url without +, / or trailing =", () => {
    const bytes = new Uint8Array([0xfb, 0xff, 0xbf, 0x3f, 0x01])
    const urlSafe = bytesToBase64Url(bytes)
    expect(urlSafe).not.toMatch(/[+/=]/)
    expect(base64UrlToBytes(urlSafe)).toEqual(bytes)
  })

  it("round-trips UTF-8 text including CJK and emoji", () => {
    const sample = "Hello 飞书审计 🚀"
    expect(decodeBase64Utf8(encodeBase64Utf8(sample))).toBe(sample)
  })
})
