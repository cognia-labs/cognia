/** @jest-environment jsdom */

import { createHash, webcrypto } from "node:crypto"

import { fetchAndVerifyBrowserBuiltinAsset } from "./browser-builtin-assets"

const code = "module.exports = { activate() {} }"
const sha256 = createHash("sha256").update(code).digest("hex")
const asset = {
  url: "/_cognia/builtin-plugins/demo/demo.cjs",
  sha256,
  sharedModules: [],
}

function mockResponse(
  body: string,
  status = 200
): Pick<Response, "ok" | "status" | "statusText" | "arrayBuffer"> {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Not Found",
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  }
}

describe("fetchAndVerifyBrowserBuiltinAsset", () => {
  it("returns code only after the content hash matches", async () => {
    const fetcher = jest.fn().mockResolvedValue(mockResponse(code))

    await expect(fetchAndVerifyBrowserBuiltinAsset(asset, fetcher, webcrypto.subtle)).resolves.toBe(
      code
    )
    expect(fetcher).toHaveBeenCalledWith(asset.url)
  })

  it("uses the staged mobile URL without changing the requesting plugin's integrity pin", async () => {
    const oldEnv = process.env
    const file = "a/resources/dist/chunks/zip.cjs"
    const logical = { ...asset, url: "/_cognia/builtin-plugins/" + file }
    const mapped = "b/resources/dist/chunks/zip.cjs"
    const aliases = JSON.stringify({ files: { [file]: mapped }, icons: [] })
    try {
      for (const platform of ["mobile", "web"]) {
        process.env = {
          ...oldEnv,
          NEXT_PUBLIC_PLATFORM: platform,
          NEXT_PUBLIC_BUILTIN_RESOURCE_ALIASES: aliases,
        }
        let verify!: typeof fetchAndVerifyBrowserBuiltinAsset
        jest.isolateModules(() => {
          verify = jest.requireActual<typeof import("./browser-builtin-assets")>(
            "./browser-builtin-assets"
          ).fetchAndVerifyBrowserBuiltinAsset
        })
        const fetcher = jest.fn().mockResolvedValue(mockResponse(code))
        expect(await verify(logical, fetcher, webcrypto.subtle)).toBe(code)
        expect(fetcher).toHaveBeenCalledWith(
          platform === "mobile" ? "/_cognia/builtin-plugins/" + mapped : logical.url
        )
        await expect(
          verify({ ...logical, sha256: "0".repeat(64) }, fetcher, webcrypto.subtle)
        ).rejects.toThrow("integrity mismatch")
      }
    } finally {
      process.env = oldEnv
    }
  })

  it("rejects modified code", async () => {
    const fetcher = jest.fn().mockResolvedValue(mockResponse(`${code}\nmodified`))

    await expect(
      fetchAndVerifyBrowserBuiltinAsset(asset, fetcher, webcrypto.subtle)
    ).rejects.toThrow("integrity mismatch")
  })

  it("rejects failed fetches before evaluation", async () => {
    const fetcher = jest.fn().mockResolvedValue(mockResponse("", 404))

    await expect(
      fetchAndVerifyBrowserBuiltinAsset(asset, fetcher, webcrypto.subtle)
    ).rejects.toThrow("404")
  })
})
