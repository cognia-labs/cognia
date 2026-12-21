/**
 * @jest-environment jsdom
 */
import { blobUrlToDataUrlOrNull, readBlobAsDataUrl } from "./blob-data-url"

describe("blob-data-url", () => {
  const origFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = origFetch
  })

  it("reads a Blob as a data URL", async () => {
    const blob = new Blob(["hello"], { type: "text/plain" })
    const result = await readBlobAsDataUrl(blob)
    expect(result).toMatch(/^data:text\/plain;base64,/)
  })

  it("fetches a blob URL and returns a data URL or null on failure", async () => {
    const blob = new Blob(["ok"], { type: "text/plain" })
    globalThis.fetch = jest.fn().mockResolvedValue({ blob: async () => blob }) as typeof fetch
    await expect(blobUrlToDataUrlOrNull("blob:mock")).resolves.toMatch(/^data:text\/plain;base64,/)

    globalThis.fetch = jest.fn().mockRejectedValue(new Error("revoked")) as typeof fetch
    await expect(blobUrlToDataUrlOrNull("blob:gone")).resolves.toBeNull()
  })
})
