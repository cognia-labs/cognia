/**
 * @jest-environment jsdom
 */
import { argon2id } from "@noble/hashes/argon2.js"

const OPTIONS = { t: 2, m: 32, p: 1, version: 0x13, dkLen: 32 }

it("hands over the derived key and forgets the secret", async () => {
  const postMessage = jest.spyOn(self, "postMessage").mockImplementation(() => undefined)
  await import("./argon2id-worker")
  const secret = new TextEncoder().encode("correct horse")
  const salt = new Uint8Array(16).fill(7)
  const expected = Array.from(argon2id(secret, salt, OPTIONS))

  self.onmessage!({ data: { secret, salt, options: OPTIONS } } as MessageEvent)

  const [derived, options] = postMessage.mock.calls[0] as unknown as [
    Uint8Array,
    { transfer: unknown[] },
  ]
  expect(Array.from(derived)).toEqual(expected)
  expect(options.transfer).toEqual([derived.buffer])
  expect(secret.every((byte) => byte === 0)).toBe(true)
})

it("forgets the secret when the parameters are refused", async () => {
  jest.spyOn(self, "postMessage").mockImplementation(() => undefined)
  await import("./argon2id-worker")
  const secret = new TextEncoder().encode("correct horse")

  expect(() =>
    self.onmessage!({
      data: { secret, salt: new Uint8Array(1), options: { ...OPTIONS, t: 0 } },
    } as MessageEvent)
  ).toThrow()
  expect(secret.every((byte) => byte === 0)).toBe(true)
})
