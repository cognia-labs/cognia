import type { CatalogCogpack } from "@/lib/plugin/package/github-marketplace"

import {
  CatalogCogpackDownloadError,
  CatalogCogpackRefusedError,
  catalogCogpackFileName,
  catalogCogpackRequest,
  downloadCatalogCogpack,
  fetchVerifiedCatalogCogpack,
  verifyCatalogCogpack,
  type CatalogCogpackDeps,
} from "./catalog-cogpack"
import type { InspectedCogpack } from "./package"

const KEY = Buffer.alloc(32, 1).toString("base64")
const OTHER_KEY = Buffer.alloc(32, 2).toString("base64")
const SHA = "ab".repeat(32)
const BYTES = new Uint8Array([1, 2, 3])

const REPO_PACK: CatalogCogpack = {
  id: "acme/store:Starter",
  name: "Starter",
  location: {
    kind: "repository",
    path: "packs/my starter.cogpack",
    github: { owner: "acme", repo: "store", ref: "v1" },
  },
  sha256: SHA,
  publisherKey: KEY,
  catalogId: "acme/store@v1",
}

const HTTPS_PACK: CatalogCogpack = {
  ...REPO_PACK,
  id: "acme/store:Remote",
  name: "Remote",
  location: { kind: "https", url: "https://example.com/files/remote.cogpack" },
}

function inspected(signature?: { publicKey: string }): InspectedCogpack {
  return {
    bytes: BYTES,
    fingerprint: SHA,
    manifest: {
      ...(signature
        ? {
            signature: {
              algorithm: "ed25519",
              publisher: "Acme",
              publicKey: signature.publicKey,
              signature: "sig",
            },
          }
        : {}),
    },
    embedded: new Map(),
    signed: !!signature,
  } as unknown as InspectedCogpack
}

function deps(overrides: Partial<CatalogCogpackDeps> = {}): CatalogCogpackDeps {
  return {
    fetch: jest.fn(async () => new Response(BYTES, { status: 200 })),
    inspect: jest.fn(async () => inspected({ publicKey: KEY })),
    sha256: jest.fn(async () => SHA),
    ...overrides,
  }
}

describe("catalogCogpackRequest", () => {
  it("reads a repository file raw through the contents API at the catalog's ref", () => {
    expect(catalogCogpackRequest(REPO_PACK)).toEqual({
      url: "https://api.github.com/repos/acme/store/contents/packs/my%20starter.cogpack?ref=v1",
      accept: "application/vnd.github.raw",
    })
  })

  it("leaves the ref off for the default branch", () => {
    const pack = {
      location: {
        kind: "repository" as const,
        path: "a.cogpack",
        github: { owner: "acme", repo: "store" },
      },
    }
    expect(catalogCogpackRequest(pack).url).toBe(
      "https://api.github.com/repos/acme/store/contents/a.cogpack"
    )
  })

  it("fetches an HTTPS URL as is", () => {
    expect(catalogCogpackRequest(HTTPS_PACK)).toEqual({
      url: "https://example.com/files/remote.cogpack",
      accept: "application/octet-stream",
    })
  })
})

describe("catalogCogpackFileName", () => {
  it("uses the file's own name", () => {
    expect(catalogCogpackFileName(REPO_PACK)).toBe("my starter.cogpack")
    expect(catalogCogpackFileName(HTTPS_PACK)).toBe("remote.cogpack")
  })

  it("falls back to the entry name when the URL has no file name", () => {
    expect(
      catalogCogpackFileName({
        name: "Root",
        location: { kind: "https", url: "https://example.com/" },
      })
    ).toBe("Root.cogpack")
  })
})

describe("downloadCatalogCogpack", () => {
  it("bounds the download by the cogpack archive limit and blocks private hosts", async () => {
    const d = deps()
    await expect(downloadCatalogCogpack(HTTPS_PACK, d)).resolves.toEqual(BYTES)
    expect(d.fetch).toHaveBeenCalledWith(
      "https://example.com/files/remote.cogpack",
      expect.objectContaining({
        blockPrivateHosts: true,
        maxResponseBytes: 100 * 1024 * 1024,
        headers: { Accept: "application/octet-stream" },
      })
    )
  })

  it("reports the HTTP status of a failed download", async () => {
    const d = deps({ fetch: jest.fn(async () => new Response("missing", { status: 404 })) })
    const error = await downloadCatalogCogpack(REPO_PACK, d).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CatalogCogpackDownloadError)
    expect((error as CatalogCogpackDownloadError).status).toBe(404)
  })
})

describe("verifyCatalogCogpack", () => {
  it("returns the inspected pack when bytes and publisher match", async () => {
    const d = deps({ sha256: jest.fn(async () => SHA.toUpperCase()) })
    await expect(verifyCatalogCogpack(BYTES, REPO_PACK, d)).resolves.toMatchObject({
      signed: true,
    })
  })

  it("refuses bytes that do not match the pinned sha256, before parsing them", async () => {
    const d = deps({ sha256: jest.fn(async () => "cd".repeat(32)) })
    const error = await verifyCatalogCogpack(BYTES, REPO_PACK, d).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CatalogCogpackRefusedError)
    expect(error).toMatchObject({
      reason: "sha256-mismatch",
      expected: SHA,
      actual: "cd".repeat(32),
    })
    expect(d.inspect).not.toHaveBeenCalled()
  })

  it("refuses an unsigned pack", async () => {
    const d = deps({ inspect: jest.fn(async () => inspected()) })
    await expect(verifyCatalogCogpack(BYTES, REPO_PACK, d)).rejects.toMatchObject({
      reason: "unsigned",
      expected: KEY,
    })
  })

  it("refuses a pack signed by a key other than the pinned one", async () => {
    const d = deps({ inspect: jest.fn(async () => inspected({ publicKey: OTHER_KEY })) })
    await expect(verifyCatalogCogpack(BYTES, REPO_PACK, d)).rejects.toMatchObject({
      reason: "publisher-mismatch",
      expected: KEY,
      actual: OTHER_KEY,
    })
  })

  it("passes on a signature the inspector rejects", async () => {
    const d = deps({
      inspect: jest.fn(async () => {
        throw new Error("Cogpack signature does not verify")
      }),
    })
    await expect(verifyCatalogCogpack(BYTES, REPO_PACK, d)).rejects.toThrow(/does not verify/)
  })
})

describe("fetchVerifiedCatalogCogpack", () => {
  it("hands back the verified bytes under the file's name", async () => {
    const result = await fetchVerifiedCatalogCogpack(REPO_PACK, deps())
    expect(result.name).toBe("my starter.cogpack")
    expect(result.bytes).toEqual(BYTES)
  })
})
