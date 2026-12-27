const mockGet = jest.fn()
jest.mock("@/lib/credentials/http-credential-store", () => ({
  getHttpCredential: (id: string) => mockGet(id),
}))

import { storedKeyResolver } from "./stored-key-resolver"

const ID = "wfcred_0123456789abcdef"
const ORIGIN = "https://a.example"

beforeEach(() => mockGet.mockReset().mockResolvedValue({ value: "k-1", origin: ORIGIN }))

it("hands a key out for its own site", async () => {
  await expect(storedKeyResolver.resolve(ID, `${ORIGIN}/v1?x=1`)).resolves.toBe("k-1")
})

it.each([
  "https://evil.example/v1",
  "http://a.example/v1",
  "https://a.example:8443/v1",
  "https://a.example@evil.example/",
  "about:blank",
  "",
])("refuses to hand it out for %p", async (url) => {
  await expect(storedKeyResolver.resolve(ID, url)).rejects.toMatchObject({
    message: expect.stringContaining(`may only be sent to ${ORIGIN}`),
    retryable: false,
  })
})

it("refuses a caller that names no destination", async () => {
  const resolve = storedKeyResolver.resolve as (id: string, url?: string) => Promise<unknown>
  await expect(resolve(ID, undefined)).rejects.toThrow("may only be sent to")
})

it.each([
  "keyring:cognia-provider-secrets:main",
  "webdav-sync/password",
  "keyring:workflow-http-credentials:wfcred_0123456789abcdef",
  "wfcred_../../other",
  "",
])("never looks up %p, which was not entered for a workflow", async (ref) => {
  await expect(storedKeyResolver.resolve(ref, ORIGIN)).rejects.toMatchObject({
    message: expect.stringContaining("is not a key of a workflow"),
    retryable: false,
  })
  expect(mockGet).not.toHaveBeenCalled()
})

it("answers undefined when this machine has no such key", async () => {
  mockGet.mockResolvedValue(undefined)
  await expect(storedKeyResolver.resolve(ID, ORIGIN)).resolves.toBeUndefined()
})
