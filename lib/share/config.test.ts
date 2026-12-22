// Endpoint/secret resolution. Settings + keyring are mocked so the test is
// independent of the runtime (Tauri vs web) and IndexedDB.

const getSettings = jest.fn()
const getSecret = jest.fn()
const setSecret = jest.fn()
const clearSecret = jest.fn()

jest.mock("@/lib/db/settings", () => ({ getSettings: (...a: unknown[]) => getSettings(...a) }))
jest.mock("@/lib/keyring", () => ({
  getSecret: (...a: unknown[]) => getSecret(...a),
  setSecret: (...a: unknown[]) => setSecret(...a),
  clearSecret: (...a: unknown[]) => clearSecret(...a),
}))

import {
  resolveShareEndpoint,
  setShareUploadSecret,
  hasShareUploadSecret,
  shareUploadSecretRef,
} from "./config"
import { DEFAULT_SHARE_URL } from "./default-endpoint"

/** A keyring that holds what was written, by namespace and key. */
const stored = new Map<string, string>()
const at = (ref: { namespace: string; key: string }) => `${ref.namespace}/${ref.key}`

beforeEach(() => {
  jest.clearAllMocks()
  stored.clear()
  getSettings.mockResolvedValue({})
  getSecret.mockImplementation(async (ref) => stored.get(at(ref)) ?? null)
  setSecret.mockImplementation(async (ref, value) => void stored.set(at(ref), value))
  clearSecret.mockImplementation(async (ref) => void stored.delete(at(ref)))
})

describe("resolveShareEndpoint", () => {
  it("falls back to DEFAULT_SHARE_URL with an empty secret when unconfigured", async () => {
    expect(await resolveShareEndpoint()).toEqual({ baseUrl: DEFAULT_SHARE_URL, uploadSecret: "" })
  })

  it("prefers the settings shareUrl and strips trailing slashes", async () => {
    getSettings.mockResolvedValue({ shareUrl: "https://my.share.host/" })
    await setShareUploadSecret("https://my.share.host/", "token")
    expect(await resolveShareEndpoint()).toEqual({
      baseUrl: "https://my.share.host",
      uploadSecret: "token",
    })
  })

  it("never pairs one service's address with another's secret (S02)", async () => {
    await setShareUploadSecret("https://a.test", "secret-a")
    getSettings.mockResolvedValue({ shareUrl: "https://b.test" })
    expect(await resolveShareEndpoint()).toEqual({ baseUrl: "https://b.test", uploadSecret: "" })
    // Nor the default service's, nor a sibling path's on the same host.
    getSettings.mockResolvedValue({})
    expect((await resolveShareEndpoint()).uploadSecret).toBe("")
    getSettings.mockResolvedValue({ shareUrl: "https://a.test/team" })
    expect((await resolveShareEndpoint()).uploadSecret).toBe("")
    // Going back to A finds A's own.
    getSettings.mockResolvedValue({ shareUrl: "https://a.test" })
    expect((await resolveShareEndpoint()).uploadSecret).toBe("secret-a")
  })

  it("does not read the secret that was once shared by every address (S02)", async () => {
    stored.set("share-links/upload-bearer-secret", "old-global")
    expect((await resolveShareEndpoint()).uploadSecret).toBe("")
  })
})

describe("shareUploadSecretRef", () => {
  it("is one entry for every spelling of one service", () => {
    const ref = shareUploadSecretRef("https://share.test/Team")
    expect(shareUploadSecretRef(" HTTPS://Share.Test:443/Team/ ")).toEqual(ref)
    expect(shareUploadSecretRef("https://share.test/team")).not.toEqual(ref)
    expect(shareUploadSecretRef("http://share.test/Team")).not.toEqual(ref)
    expect(shareUploadSecretRef("https://share.test:8443/Team")).not.toEqual(ref)
  })

  it("names the default service when the address is blank", () => {
    expect(shareUploadSecretRef("  ")).toEqual(shareUploadSecretRef(DEFAULT_SHARE_URL))
    expect(shareUploadSecretRef(undefined)).toEqual(shareUploadSecretRef(DEFAULT_SHARE_URL))
  })

  it("still keeps an address that is not a URL apart", () => {
    expect(shareUploadSecretRef("not a url")).not.toEqual(shareUploadSecretRef(undefined))
  })
})

describe("setShareUploadSecret / hasShareUploadSecret", () => {
  it("stores and forgets one service's secret, leaving the others", async () => {
    await setShareUploadSecret("https://a.test", "secret-a")
    await setShareUploadSecret("https://b.test", "secret-b")
    expect(await hasShareUploadSecret("https://a.test/")).toBe(true)

    await setShareUploadSecret("https://a.test", "")
    expect(await hasShareUploadSecret("https://a.test")).toBe(false)
    expect(await hasShareUploadSecret("https://b.test")).toBe(true)
    expect(await hasShareUploadSecret(undefined)).toBe(false)
  })

  it("reports a secret that could not be removed", async () => {
    clearSecret.mockRejectedValue(new Error("locked"))
    await expect(setShareUploadSecret("https://a.test", "")).rejects.toThrow("locked")
    expect(clearSecret).toHaveBeenCalledWith(expect.anything(), { strict: true })
  })
})
