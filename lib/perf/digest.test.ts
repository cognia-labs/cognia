/** @jest-environment node */
import { sha256Hex } from "./digest"

describe("sha256Hex", () => {
  it("hashes text and bytes to the same lowercase hex", async () => {
    const expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    expect(await sha256Hex("abc")).toBe(expected)
    expect(await sha256Hex(new TextEncoder().encode("abc"))).toBe(expected)
  })
})
