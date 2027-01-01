// Coverage for the owner-side share service. Network is mocked; the Dexie
// mirror uses fake-indexeddb. An explicit endpoint is injected so the tests
// don't depend on settings/keyring resolution.

import {
  createShareLink,
  revokeShareLink,
  getShareStats,
  ShareFilesTooLargeError,
  ShareFilesUploadError,
  ShareLocalRecordError,
  ShareNotConfiguredError,
  SharePayloadTooLargeError,
  ShareRequestError,
  assertShareRequestSize,
  type CreateShareFile,
  type CreateShareProgress,
} from "./client"
import type { ShareEndpoint } from "./config"
import { decryptShareEnvelope, openShareEnvelope } from "./crypto"
import { downloadShareBlob } from "./blobs"
import { SHARE_MAX_BLOB_BYTES } from "./blob-crypto"
import { bytesShareSource } from "./file-sources"
import { decodeShareKey } from "./keys"
import {
  getSharedLinkByCode,
  listSharedLinkSummaries,
  listSharedLinks,
  recordSharedLink,
} from "@/lib/db/shared-links"
import {
  activateAccountDatabase,
  clearAccountDatabaseSelection,
  DatabaseScopeChangedError,
  getDb,
} from "@/lib/db/schema"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import type { SharePayload, ShareEnvelopeV1 } from "./types"
import { bindPersonalShareSnapshot } from "./personal-snapshot"

const ENDPOINT: ShareEndpoint = { baseUrl: "https://share.test", uploadSecret: "sekret" }

const CAPS = {
  drafts: true,
  claims: true,
  organizations: false,
  files: true,
  maxBodyBytes: 10485760,
  maxTtlSeconds: 2592000,
  maxBlobBytes: 536870912,
  maxShareBlobBytes: 2147483648,
  maxBlobsPerShare: 200,
  blobChunkBytes: 4194304,
}

const mockVaultSecrets = new Map<string, string>()
let mockVaultLocked = false
jest.mock("@/lib/runtime/browser-vault", () => ({
  ...jest.requireActual("@/lib/runtime/browser-vault"),
  getActiveBrowserVault: () =>
    mockVaultLocked
      ? null
      : {
          storeSecret: async (ref: string, value: string) => mockVaultSecrets.set(ref, value),
          loadSecret: async (ref: string) => mockVaultSecrets.get(ref) ?? null,
          deleteSecret: async (ref: string) => mockVaultSecrets.delete(ref),
        },
}))

async function seedLink(code: string, ownerToken?: string, baseUrl = ENDPOINT.baseUrl) {
  return recordSharedLink({
    code,
    ownerToken,
    kind: "chat-html",
    title: "Greeting",
    url: baseUrl + "/share/view?c=" + code + "#k=test",
    createdAt: Date.now(),
    hasPassphrase: false,
    burnAfterRead: false,
  })
}

const PAYLOAD: SharePayload = {
  kind: "chat-html",
  mime: "text/html",
  data: "<p>hi</p>",
  encoding: "utf8",
  title: "Greeting",
}

let fetchMock: jest.Mock

const dbFixture = createRecreatedDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  mockVaultLocked = false
  mockVaultSecrets.clear()
  await dbFixture.restore()
  await getDb().sharedLinks.clear()
  fetchMock = jest.fn()
  ;(globalThis as { fetch: unknown }).fetch = fetchMock
  bindPersonalShareSnapshot(PAYLOAD, async () => undefined)
  // Cold Dexie open walks every schema version and can exceed 5s.
}, 30_000)

function mockFetchOnce(status: number, json: unknown): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    statusText: `HTTP ${status}`,
    json: async () => json,
  } as Response)
}

function viewer() {
  return new Response('<meta name="cognia-share-api" content="https://share.test">', {
    headers: { "Content-Type": "text/html" },
  })
}

function draftServer(expiresAt = 999) {
  const state = { code: "", ownerToken: "", body: {} as Record<string, unknown> }
  fetchMock
    .mockResolvedValueOnce(Response.json(CAPS))
    .mockResolvedValueOnce(viewer())
    .mockImplementationOnce(async (url: string, init: RequestInit) => {
      state.code = new URL(url).pathname.split("/").at(-2)!
      state.ownerToken = new Headers(init.headers).get("X-Owner-Token")!
      state.body = JSON.parse(String(init.body))
      return Response.json({ code: state.code, draft: true, expiresAt }, { status: 201 })
    })
    .mockImplementationOnce(async () => Response.json({ code: state.code, expiresAt }))
  return state
}

afterAll(dbFixture.dispose)

describe("createShareLink", () => {
  it("checks the snapshot policy before opening plugin file streams or contacting the service", async () => {
    const open = jest.fn(async () => bytesShareSource(new Uint8Array([1, 2, 3])))
    await expect(
      createShareLink(
        {
          ownerScope: "plugin:share-test",
          payload: { ...PAYLOAD, kind: "file-bundle" },
          files: [{ path: "report.txt", name: "report.txt", mime: "text/plain", open }],
        },
        ENDPOINT
      )
    ).rejects.toThrow("ttl-exceeds-policy")
    expect(open).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("rejects an unproven raw transcript snapshot before any external request", async () => {
    await expect(createShareLink({ payload: { ...PAYLOAD } }, ENDPOINT)).rejects.toThrow(
      "Host projection proof"
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("rechecks cached personal visibility after encryption immediately before publishing", async () => {
    const check = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Personal share snapshot changed"))
    const payload = bindPersonalShareSnapshot({ ...PAYLOAD }, check)
    await expect(createShareLink({ payload }, ENDPOINT)).rejects.toThrow("snapshot changed")
    expect(check).toHaveBeenCalledTimes(2)
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it("rejects an encrypted request body that exceeds the upload limit", () => {
    expect(() => assertShareRequestSize("12345678901", 10)).toThrow(SharePayloadTooLargeError)
    expect(() => assertShareRequestSize("1234567890", 10)).not.toThrow()
  })

  it("encrypts, posts the envelope, and returns a url whose #fragment key decrypts it", async () => {
    const server = draftServer()
    const created = await createShareLink({ payload: PAYLOAD, ttlSeconds: 3600 }, ENDPOINT)
    const posted = server.body.envelope as ShareEnvelopeV1
    expect(created.expiresAt).toBe(999)
    expect(created.code).toMatch(/^[a-zA-Z0-9]{12}$/)
    expect(created.code).toBe(server.code)
    expect(created.url).toMatch(/^https:\/\/share\.test\/share\/view\?c=[a-zA-Z0-9]{12}#k=/)

    // The posted envelope must be opaque — no kind/mime/title leaked.
    expect(posted).toBeDefined()
    expect(JSON.stringify(posted)).not.toContain("chat-html")
    expect(JSON.stringify(posted)).not.toContain("Greeting")

    // The url fragment key round-trips the original payload.
    const keyB64 = created.url.split("#k=")[1]
    const recovered = await decryptShareEnvelope(posted!, decodeShareKey(keyB64))
    expect(recovered).toEqual(PAYLOAD)

    // Mirror row persisted.
    const row = await getSharedLinkByCode(created.code)
    expect(row).toMatchObject({ kind: "chat-html", title: "Greeting", revoked: false })
  })

  it("maps burnAfterRead to maxViews: 1", async () => {
    const server = draftServer()
    await createShareLink({ payload: PAYLOAD, burnAfterRead: true }, ENDPOINT)
    expect(server.body.maxViews).toBe(1)
    expect(server.body.burnAfterRead).toBe(true)
  })

  it("persists the independent owner token used for both draft and publication", async () => {
    const server = draftServer()
    const { code } = await createShareLink({ payload: PAYLOAD }, ENDPOINT)
    const row = await getSharedLinkByCode(code)
    expect(row?.ownerToken).toMatch(/^[a-f0-9]{64}$/)
    expect(row?.ownerToken).toBe(server.ownerToken)
    expect(row?.url).not.toContain(server.ownerToken)
    expect(new Headers(fetchMock.mock.calls[3][1].headers).get("X-Owner-Token")).toBe(
      server.ownerToken
    )
  })

  it("throws ShareNotConfiguredError when no upload secret", async () => {
    await expect(
      createShareLink({ payload: PAYLOAD }, { baseUrl: "https://share.test", uploadSecret: "" })
    ).rejects.toBeInstanceOf(ShareNotConfiguredError)
  })

  it("throws ShareRequestError on a non-2xx response", async () => {
    fetchMock.mockResolvedValueOnce(Response.json(CAPS)).mockResolvedValueOnce(viewer())
    mockFetchOnce(413, { error: "payload too large" })
    await expect(createShareLink({ payload: PAYLOAD }, ENDPOINT)).rejects.toBeInstanceOf(
      ShareRequestError
    )
  })
})

describe("revokeShareLink", () => {
  it("revokes on the original server after settings change without forwarding the new secret", async () => {
    await seedLink("ORIGINAL", "original-owner", "https://share.test/team")
    mockFetchOnce(204, {})
    await revokeShareLink("ORIGINAL", { baseUrl: "https://new.test", uploadSecret: "new-secret" })
    expect(fetchMock.mock.calls[0][0]).toBe("https://share.test/team/v1/share/ORIGINAL")
    expect(fetchMock.mock.calls[0][1].headers).toEqual({
      "Content-Type": "application/json",
      "X-Owner-Token": "original-owner",
    })
    expect((await getSharedLinkByCode("ORIGINAL"))?.revoked).toBe(true)
  })

  it("does not falsely revoke a legacy link using another server's upload secret", async () => {
    await seedLink("LEGACY")
    mockFetchOnce(404, {})
    await expect(
      revokeShareLink("LEGACY", {
        baseUrl: "https://new.test",
        uploadSecret: "new-secret",
      })
    ).rejects.toBeInstanceOf(ShareNotConfiguredError)
    expect(fetchMock).not.toHaveBeenCalled()
    expect((await getSharedLinkByCode("LEGACY"))?.revoked).toBe(false)
  })

  it("deletes on the worker and flags the local mirror", async () => {
    await seedLink("REV")

    mockFetchOnce(204, {})
    await revokeShareLink("REV", ENDPOINT)
    expect((await getSharedLinkByCode("REV"))?.revoked).toBe(true)
    expect(await listSharedLinks()).toHaveLength(0)
  })

  it("retains the owner row on an unidentifiable 404", async () => {
    await seedLink("G")
    mockFetchOnce(404, {})
    await expect(revokeShareLink("G", ENDPOINT)).rejects.toMatchObject({ status: 404 })
    expect((await getSharedLinkByCode("G"))?.revoked).toBe(false)
  })

  it("sends the X-Owner-Token header for an owned share", async () => {
    await seedLink("OWN", "tok-own-1")

    let sentHeaders: Record<string, string> | undefined
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      sentHeaders = init.headers as Record<string, string>
      return { ok: true, status: 204, statusText: "No Content", json: async () => ({}) } as Response
    })
    await revokeShareLink("OWN", ENDPOINT)
    expect(sentHeaders?.["X-Owner-Token"]).toBe("tok-own-1")
  })
})

describe("getShareStats", () => {
  it("reads old-link stats on the original server with its owner credential", async () => {
    await seedLink("OLD", "old-owner")
    mockFetchOnce(200, { viewCount: 4, revoked: false })
    expect(
      await getShareStats("OLD", { baseUrl: "https://new.test", uploadSecret: "new-secret" })
    ).toEqual({ viewCount: 4, revoked: false })
    expect(fetchMock.mock.calls[0][0]).toBe("https://share.test/v1/share/OLD/stats?lifecycle=1")
    expect(fetchMock.mock.calls[0][1].headers).not.toHaveProperty("Authorization")
  })

  it("supports legacy viewer paths without sending the fragment", async () => {
    await seedLink("LEGACY", "owner")
    await getDb()
      .sharedLinks.where("code")
      .equals("LEGACY")
      .modify({ url: "https://share.test/team/v/LEGACY" })
    mockFetchOnce(200, { viewCount: 0 })
    await getShareStats("LEGACY", ENDPOINT)
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://share.test/team/v1/share/LEGACY/stats?lifecycle=1"
    )
  })

  it.each([
    "invalid-url",
    "file:///share/view",
    "https://user:password@share.test/share/view",
    "https://share.test/unrelated",
  ])("rejects malformed persisted share locations before sending credentials: %s", async (url) => {
    await seedLink("BAD", "owner")
    await getDb().sharedLinks.where("code").equals("BAD").modify({ url })
    await expect(getShareStats("BAD", ENDPOINT)).rejects.toMatchObject({ status: 400 })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("returns stats on success", async () => {
    mockFetchOnce(200, { viewCount: 3, expiresAt: 5, revoked: false, maxViews: 10 })
    expect(await getShareStats("X", ENDPOINT)).toEqual({
      viewCount: 3,
      expiresAt: 5,
      revoked: false,
      maxViews: 10,
    })
  })

  it("returns null on the service not-found receipt", async () => {
    mockFetchOnce(404, { error: "not found" })
    expect(await getShareStats("X", ENDPOINT)).toBeNull()
  })

  it("sends the X-Owner-Token header when the local row has one", async () => {
    await seedLink("STAT", "tok-stat-1")

    let sentHeaders: Record<string, string> | undefined
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      sentHeaders = init.headers as Record<string, string>
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ viewCount: 0, revoked: false }),
      } as Response
    })
    await getShareStats("STAT", ENDPOINT)
    expect(sentHeaders?.["X-Owner-Token"]).toBe("tok-stat-1")
  })
})

describe("plugin share hooks", () => {
  it("fires onShareLinkCreate with a fragment-stripped url (never the #k= key)", async () => {
    const spy = jest.spyOn(getPluginEventHooks(), "dispatchShareLinkCreate")
    const server = draftServer(42)
    await createShareLink({ payload: PAYLOAD }, ENDPOINT)
    expect(spy).toHaveBeenCalledTimes(1)
    const arg = spy.mock.calls[0][0]
    expect(arg).toMatchObject({
      code: server.code,
      kind: "chat-html",
      title: "Greeting",
      expiresAt: 42,
    })
    expect(arg.url).toBe("https://share.test/share/view?c=" + server.code)
    expect(arg.url).not.toContain("#k=")
    spy.mockRestore()
  })

  it.each([true, false])(
    "emits once for a mirrored link on overlapping or repeated deletes (parallel: %s)",
    async (parallel) => {
      await seedLink("retry")
      const spy = jest.spyOn(getPluginEventHooks(), "dispatchShareLinkRevoke")
      try {
        mockFetchOnce(204, {})
        mockFetchOnce(204, {})
        const revoke = () => revokeShareLink("retry", ENDPOINT)
        if (parallel) await Promise.all([revoke(), revoke()])
        else {
          await revoke()
          await revoke()
        }
        expect(spy.mock.calls).toEqual([["retry"]])
        expect((await getSharedLinkByCode("retry"))?.revoked).toBe(true)
      } finally {
        spy.mockRestore()
      }
    }
  )

  it.each([true, false])(
    "emits one direct revoke per endpoint on repeated 204 responses (parallel: %s)",
    async (parallel) => {
      const spy = jest.spyOn(getPluginEventHooks(), "dispatchShareLinkRevoke")
      try {
        const revoke = () => revokeShareLink("direct", ENDPOINT)
        mockFetchOnce(204, {})
        mockFetchOnce(204, {})
        if (parallel) await Promise.all([revoke(), revoke()])
        else {
          await revoke()
          await revoke()
        }
        expect(spy.mock.calls).toEqual([["direct"]])
        expect(await getSharedLinkByCode("direct")).toBeUndefined()
        mockFetchOnce(204, {})
        await revokeShareLink("direct", { ...ENDPOINT, baseUrl: "https://other.test" })
        expect(spy.mock.calls).toEqual([["direct"], ["direct"]])
      } finally {
        spy.mockRestore()
      }
    }
  )

  it("keeps a concurrent share with the same code on another service live", async () => {
    fetchMock.mockImplementationOnce(async () => {
      await recordSharedLink({
        code: "LATE",
        kind: "chat-html",
        url: "https://other.test/share/view?c=LATE",
        createdAt: Date.now(),
        burnAfterRead: false,
        hasPassphrase: false,
      })
      return { ok: true, status: 204 }
    })
    await revokeShareLink("LATE", ENDPOINT)
    expect((await getSharedLinkByCode("LATE"))?.revoked).toBe(false)
  })

  it("fires onShareLinkRevoke with the code", async () => {
    const spy = jest.spyOn(getPluginEventHooks(), "dispatchShareLinkRevoke")
    mockFetchOnce(204, {})
    await revokeShareLink("RevHook", ENDPOINT)
    expect(spy).toHaveBeenCalledWith("RevHook")
    spy.mockRestore()
  })
})

it("posts only the non-secret passphrase flag alongside a protected burn envelope", async () => {
  draftServer()
  await createShareLink(
    { payload: PAYLOAD, passphrase: "private phrase", burnAfterRead: true },
    ENDPOINT
  )
  const body = JSON.parse(fetchMock.mock.calls[2][1].body)
  expect(body.passphrase).toBe(true)
  expect(body.burnAfterRead).toBe(true)
  expect(body.envelope.pp).toBeDefined()
  expect(JSON.stringify(body)).not.toContain("private phrase")
})

describe("createShareLink with files (ADR-0222)", () => {
  /** A share server in memory: create, blob upload/commit, delete. */
  function fileServer(options: { failPut?: number; failDelete?: boolean; noFiles?: boolean } = {}) {
    const state = {
      envelope: undefined as ShareEnvelopeV1 | undefined,
      chunks: new Map<string, Uint8Array>(),
      committed: new Set<string>(),
      deleted: false,
      puts: 0,
    }
    fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET"
      const path = new URL(url).pathname
      if (path === "/share/view") return viewer()
      if (path === "/v1/share-capabilities")
        return Response.json({ ...CAPS, files: !options.noFiles })
      const code = path.split("/")[3]
      if (method === "PUT" && path.endsWith("/draft")) {
        state.envelope = JSON.parse(init.body as string).envelope
        return Response.json({ code, draft: true, expiresAt: 4500 })
      }
      if (method === "POST" && path.endsWith("/publish")) {
        expect(state.committed.size).toBe(1)
        return Response.json({ code, expiresAt: 4500 })
      }
      const blob = /^\/v1\/share\/[a-zA-Z0-9]{12}\/blobs\/([^/]+)\/([^/]+)$/.exec(path)
      if (blob && method === "PUT") {
        state.puts++
        if (options.failPut !== undefined && state.puts > options.failPut) {
          return Response.json({ error: "quota" }, { status: 413 })
        }
        state.chunks.set(`${blob[1]}/${blob[2]}`, new Uint8Array(init.body as ArrayBuffer))
        return new Response(null, { status: 204 })
      }
      if (blob && method === "POST" && blob[2] === "commit") {
        state.committed.add(blob[1])
        return Response.json({ ok: true })
      }
      if (blob && method === "GET") {
        return new Response(state.chunks.get(`${blob[1]}/${blob[2]}`)!.slice())
      }
      if (method === "DELETE" && path === "/v1/share/" + code) {
        if (options.failDelete) return Response.json({ error: "down" }, { status: 503 })
        state.deleted = true
        return new Response(null, { status: 204 })
      }
      return new Response(null, { status: 404 })
    })
    return state
  }

  const file = (path: string, bytes: Uint8Array): CreateShareFile => ({
    path,
    name: path.slice(path.lastIndexOf("/") + 1),
    mime: "application/octet-stream",
    open: async () => bytesShareSource(bytes),
  })

  it("seals the manifest into the envelope, uploads the blobs and records a summary", async () => {
    const state = fileServer()
    const report = new TextEncoder().encode("quarterly numbers")
    const progress: CreateShareProgress[] = []
    const created = await createShareLink(
      {
        payload: { kind: "file-bundle", mime: "application/json", data: "", encoding: "utf8" },
        files: [
          file("/workspace/report.txt", report),
          file("/uploads/empty.bin", new Uint8Array()),
        ],
        sessionId: "session-1",
        passphrase: "pw",
        onProgress: (event) => progress.push(event),
      },
      ENDPOINT
    )

    const key = decodeShareKey(created.url.split("#k=")[1])
    const { payload, material } = await openShareEnvelope(state.envelope!, key, "pw")
    expect(payload.files?.map((entry) => [entry.path, entry.size, entry.chunkCount])).toEqual([
      ["/workspace/report.txt", report.length, 1],
      ["/uploads/empty.bin", 0, 0],
    ])
    // Nothing about the files is visible outside the ciphertext.
    expect(JSON.stringify(state.envelope)).not.toContain("report")
    expect(state.committed.size).toBe(1)

    const downloaded = await downloadShareBlob({
      baseUrl: ENDPOINT.baseUrl,
      code: created.code,
      readTicket: "t",
      material,
      entry: payload.files![0],
      fetchImpl: (url, init) => fetchMock(url, init),
    })
    expect(new TextDecoder().decode(await downloaded.arrayBuffer())).toBe("quarterly numbers")

    expect(progress.map((event) => event.phase)).toContain("hashing")
    expect(progress.at(-1)).toMatchObject({
      phase: "uploading",
      done: report.length,
      total: report.length,
    })
    const row = await getSharedLinkByCode(created.code)
    expect(row).toMatchObject({
      kind: "file-bundle",
      sessionId: "session-1",
      files: [
        { path: "/workspace/report.txt", size: report.length, sha256: payload.files![0].sha256 },
        { path: "/uploads/empty.bin", size: 0 },
      ],
    })
  })

  it("withdraws the share and records nothing when an upload fails", async () => {
    const state = fileServer({ failPut: 0 })
    const error = await createShareLink(
      { payload: PAYLOAD, files: [file("/workspace/a.bin", new Uint8Array([1, 2, 3]))] },
      ENDPOINT
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ShareFilesUploadError)
    expect((error as ShareFilesUploadError).revoked).toBe(true)
    expect(state.deleted).toBe(true)
    expect(await listSharedLinks({ includeRevoked: true })).toEqual([])
  })

  it("keeps the link in My Shares when it could not be withdrawn", async () => {
    fileServer({ failPut: 0, failDelete: true })
    const error = await createShareLink(
      { payload: PAYLOAD, files: [file("/workspace/a.bin", new Uint8Array([1]))] },
      ENDPOINT
    ).catch((caught: unknown) => caught)
    expect((error as ShareFilesUploadError).revoked).toBe(false)
    expect(await listSharedLinks()).toMatchObject([
      { code: (error as ShareFilesUploadError).code, publication: "draft", revokePending: true },
    ])
  })

  it("refuses a service without file support before sending any content", async () => {
    const state = fileServer({ noFiles: true })
    const error = await createShareLink(
      { payload: PAYLOAD, files: [file("/workspace/a.bin", new Uint8Array([1]))] },
      ENDPOINT
    ).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ reason: "files" })
    expect(state.puts).toBe(0)
  })

  it("checks the server's limits before creating anything", async () => {
    fileServer()
    const huge: CreateShareFile = {
      path: "/workspace/huge.iso",
      name: "huge.iso",
      mime: "application/octet-stream",
      open: async () => ({ size: SHARE_MAX_BLOB_BYTES + 1, read: async () => new Uint8Array() }),
    }
    await expect(
      createShareLink({ payload: PAYLOAD, files: [huge] }, ENDPOINT)
    ).rejects.toBeInstanceOf(ShareFilesTooLargeError)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

it("S2 rechecks after a plugin file source admits private content", async () => {
  const producer: { personalEgressBlocked?: true } = {}
  const file: CreateShareFile = {
    path: "private.txt",
    name: "private.txt",
    mime: "text/plain",
    open: async () => {
      producer.personalEgressBlocked = true
      return bytesShareSource(new TextEncoder().encode("private"))
    },
  }
  await expect(
    createShareLink({ payload: PAYLOAD, files: [file] }, ENDPOINT, producer)
  ).rejects.toMatchObject({ code: "personal-egress-denied" })
  expect(fetchMock).not.toHaveBeenCalled()
})

it("withdraws a draft with its original owner token when the account changes mid-upload", async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(CAPS))
    .mockResolvedValueOnce(viewer())
    .mockImplementationOnce(async (url: string) => {
      activateAccountDatabase("acct-switched-during-share")
      return Response.json({
        code: new URL(url).pathname.split("/")[3],
        draft: true,
        expiresAt: 12345,
      })
    })
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  try {
    await expect(createShareLink({ payload: PAYLOAD }, ENDPOINT)).rejects.toBeInstanceOf(
      DatabaseScopeChangedError
    )
    expect(await listSharedLinks({ includeRevoked: true })).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(fetchMock.mock.calls[3][0]).toBe(fetchMock.mock.calls[2][0].replace("/draft", ""))
    expect(fetchMock.mock.calls[3][1].method).toBe("DELETE")
    expect(fetchMock.mock.calls[3][1].headers["X-Owner-Token"]).toBe(
      fetchMock.mock.calls[2][1].headers["X-Owner-Token"]
    )
  } finally {
    clearAccountDatabaseSelection()
  }
})

it("does not contact the server when the vault cannot survive a restart (S06)", async () => {
  mockVaultLocked = true
  await expect(createShareLink({ payload: PAYLOAD }, ENDPOINT)).rejects.toMatchObject({
    reason: "storage",
  })
  expect(fetchMock).not.toHaveBeenCalled()
})

it("refuses to create a draft if the recovery record cannot be saved (S06)", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(CAPS)).mockResolvedValueOnce(viewer())
  const failure = jest
    .spyOn(getDb().sharedLinks, "put")
    .mockRejectedValueOnce(new Error("QuotaExceededError"))
  try {
    await expect(createShareLink({ payload: PAYLOAD }, ENDPOINT)).rejects.toMatchObject({
      reason: "storage",
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(mockVaultSecrets.size).toBe(0)
  } finally {
    failure.mockRestore()
  }
})

it.each([204, 503, 404])(
  "preserves management on failed local confirmation plus rollback %s (S05,S06,S07)",
  async (status) => {
    const server = draftServer()
    mockFetchOnce(status, {})
    const table = getDb().sharedLinks
    const put = table.put.bind(table)
    const failure = jest.spyOn(table, "put").mockImplementation((value) => {
      if (!value.publication) throw new Error("QuotaExceededError")
      return put(value)
    })
    try {
      const error = await createShareLink({ payload: PAYLOAD }, ENDPOINT).catch((e) => e)
      expect(error).toBeInstanceOf(ShareLocalRecordError)
      expect(error).toMatchObject({ code: server.code, revoked: status === 204 })
      expect(fetchMock.mock.calls[4][0]).toBe("https://share.test/v1/share/" + server.code)
      expect(fetchMock.mock.calls[4][1].method).toBe("DELETE")
      if (status === 204) expect(await getSharedLinkByCode(server.code)).toBeUndefined()
      else {
        expect(await getSharedLinkByCode(server.code)).toMatchObject({
          publication: "publishing",
          revokePending: true,
          ownerToken: server.ownerToken,
        })
        mockFetchOnce(204, {})
        await revokeShareLink(server.code, ENDPOINT)
        expect((await getSharedLinkByCode(server.code))?.revoked).toBe(true)
      }
    } finally {
      failure.mockRestore()
    }
  }
)

it.each([false, true])(
  "retains the draft after post-upload cancellation and failed rollback, switched=%s (F06)",
  async (switched) => {
    const controller = new AbortController()
    let code = "",
      ownerToken = ""
    fetchMock
      .mockResolvedValueOnce(Response.json(CAPS))
      .mockResolvedValueOnce(viewer())
      .mockImplementationOnce(async (url: string, init: RequestInit) => {
        code = new URL(url).pathname.split("/")[3]
        ownerToken = new Headers(init.headers).get("X-Owner-Token")!
        controller.abort()
        if (switched) activateAccountDatabase("acct-switched-post-abort")
        return Response.json({ code, draft: true, expiresAt: 12345 })
      })
      .mockResolvedValueOnce(Response.json({ error: "down" }, { status: 500 }))
    try {
      const error = await createShareLink(
        { payload: PAYLOAD, signal: controller.signal },
        ENDPOINT
      ).catch((e) => e)
      expect(error).toBeInstanceOf(switched ? ShareLocalRecordError : ShareFilesUploadError)
      expect(error.revoked).toBe(false)
      if (switched) expect(await listSharedLinks({ includeRevoked: true })).toEqual([])
    } finally {
      if (switched) clearAccountDatabaseSelection()
    }
    expect(await getSharedLinkByCode(code)).toMatchObject({
      ownerToken,
      revoked: false,
      publication: "draft",
    })
  }
)

it("uses one stable operation after a lost creation and publication reply", async () => {
  const drafts = new Set<string>(),
    bodies = new Set<string>(),
    owners = new Set<string>()
  const publications = new Set<string>()
  fetchMock
    .mockResolvedValueOnce(Response.json(CAPS))
    .mockResolvedValueOnce(viewer())
    .mockImplementation(async (url: string, init: RequestInit) => {
      const code = new URL(url).pathname.split("/")[3]
      const isDraft = url.endsWith("/draft")
      const operations = isDraft ? drafts : publications
      owners.add(new Headers(init.headers).get("X-Owner-Token")!)
      if (isDraft) bodies.add(String(init.body))
      if (!operations.has(code)) {
        operations.add(code)
        throw new TypeError("reply interrupted")
      }
      return Response.json({ code, expiresAt: 12345, draft: isDraft })
    })
  const created = await createShareLink({ payload: PAYLOAD }, ENDPOINT)
  expect([...drafts]).toEqual([created.code])
  expect([...publications]).toEqual([created.code])
  expect(owners.size).toBe(1)
  expect(bodies.size).toBe(1)
  expect(await listSharedLinks()).toHaveLength(1)
})

it("does not mistake a proxy 404 for a successful withdrawal (S07)", async () => {
  await recordSharedLink({
    code: "owned",
    kind: "usage-card",
    url: "https://share.test/share/view?c=owned#k=abc",
    ownerToken: "own",
    createdAt: 2000,
    burnAfterRead: false,
    hasPassphrase: false,
  })
  fetchMock.mockResolvedValueOnce(new Response("route missing", { status: 404 }))
  await expect(revokeShareLink("owned", ENDPOINT)).rejects.toMatchObject({ status: 404 })
  expect(await getSharedLinkByCode("owned")).toMatchObject({
    revoked: false,
    revokePending: true,
    ownerToken: "own",
  })
})

it.each([0, -1, 0.5, 1.5, 2147483648, Number.NaN])(
  "rejects invalid view count %s before egress (S42)",
  async (maxViews) => {
    await expect(createShareLink({ payload: PAYLOAD, maxViews }, ENDPOINT)).rejects.toThrow(
      RangeError
    )
    expect(fetchMock).not.toHaveBeenCalled()
  }
)

it("saves protected management material before any draft, then explicitly publishes (S05, S06)", async () => {
  const calls: string[] = []
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    calls.push(init.method + " " + new URL(url).pathname)
    if (url.endsWith("/v1/share-capabilities")) return Response.json(CAPS)
    if (url.endsWith("/share/view")) return viewer()
    const code = new URL(url).pathname.split("/")[3]
    const stored = await getSharedLinkByCode(code)
    expect(stored?.ownerToken).toMatch(/^[a-f0-9]{64}$/)
    expect(stored?.ownerToken).toBe(new Headers(init.headers).get("X-Owner-Token"))
    expect(stored?.url).toContain("#k=")
    if (url.endsWith("/draft")) {
      expect(stored?.publication).toBe("draft")
      expect(JSON.parse(String(init.body))).toMatchObject({ blobBytes: 0, blobIds: [] })
      return Response.json({ code, draft: true, expiresAt: 8000 }, { status: 201 })
    }
    expect(stored?.publication).toBe("publishing")
    return Response.json({ code, expiresAt: 8000 })
  })
  const created = await createShareLink({ payload: PAYLOAD }, ENDPOINT)
  expect(calls).toEqual([
    "GET /v1/share-capabilities",
    "GET /share/view",
    "PUT /v1/share/" + created.code + "/draft",
    "POST /v1/share/" + created.code + "/publish",
  ])
  expect((await getSharedLinkByCode(created.code))?.publication).toBeUndefined()
})

it("refuses to read file bytes or send a draft when the deployment has no blob service", async () => {
  const read = jest.fn(async () => new Uint8Array([1]))
  fetchMock
    .mockResolvedValueOnce(Response.json({ ...CAPS, files: false }))
    .mockResolvedValueOnce(viewer())
  await expect(
    createShareLink(
      {
        payload: PAYLOAD,
        files: [
          { path: "a", name: "a", mime: "text/plain", open: async () => ({ size: 1, read }) },
        ],
      },
      ENDPOINT
    )
  ).rejects.toMatchObject({ reason: "files" })
  expect(read).not.toHaveBeenCalled()
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it("flags local sync failure separately after a confirmed DELETE (S12)", async () => {
  await seedLink("deleted")
  const failure = jest.spyOn(getDb().sharedLinks, "update").mockRejectedValueOnce(new Error("disk"))
  try {
    mockFetchOnce(204, {})
    await expect(revokeShareLink("deleted", ENDPOINT)).rejects.toMatchObject({ remote: "revoked" })
    expect((await getSharedLinkByCode("deleted"))?.revokePending).toBe(true)
  } finally {
    failure.mockRestore()
  }
})

it("publishes a supported plugin artifact through the real Host and keeps restart management scoped (S21, S22)", async () => {
  const { createShareAPI } = await import("@/lib/plugin/api/share-api")
  const config = await import("./config")
  const { getPermissionGuard } = await import("@/lib/plugin/security")
  const { withPluginExecutionContext, beginPluginEgressInstance } =
    await import("@/lib/plugin/core/invocation-identity")
  const authority = await import("@/lib/execution/acting-authority")
  const run = await authority.startToolExecutionRun("share-contract", {
    localAuthorization: authority.LOCAL_PERSON_RUN,
  })
  const pluginId = "share-contract"
  const guard = getPermissionGuard({ confirmDangerousByDefault: false })
  guard.registerPlugin(pluginId, ["share:create", "share:read"])
  beginPluginEgressInstance(pluginId)
  const { saveSettings } = await import("@/lib/db/settings")
  const { setWebKeyringPassphrase } = await import("@/lib/keyring")
  setWebKeyringPassphrase("share-contract-test")
  await saveSettings({ shareUrl: ENDPOINT.baseUrl })
  await config.setShareUploadSecret(ENDPOINT.baseUrl, ENDPOINT.uploadSecret)
  try {
    await withPluginExecutionContext(pluginId, { executionRunId: run.id }, async () => {
      const api = createShareAPI(pluginId)
      const server = draftServer(Date.now() + 60000)
      const { code } = await api.create({
        payload: { kind: "usage-card", mime: "text/plain", data: "test", encoding: "utf8" },
      })
      expect(server.code).toBe(code)
      const restored = createShareAPI(pluginId)
      const page = await restored.listSummaries({ limit: 5 })
      expect(page.links[0]).toMatchObject({ code, ownerScope: "plugin:share-contract" })
      expect(JSON.stringify(page)).not.toMatch(/#k=|ownerToken|secretRefs/)

      // What a plugin is told, hears about, and lists is what My Shares shows (X04).
      const renewed = jest.spyOn(getPluginEventHooks(), "dispatchShareLinkRenew")
      let asked = 0
      fetchMock
        .mockImplementationOnce(async () => Response.json(CAPS))
        .mockImplementationOnce(async (_url: string, init: RequestInit) => {
          asked = JSON.parse(String(init.body)).expiresAt
          return Response.json({ expiresAt: asked })
        })
      const expiresAt = await restored.renew(code, 3600)
      expect(expiresAt).toBe(asked)
      expect(renewed).toHaveBeenCalledWith(code, expiresAt)
      expect((await restored.listSummaries()).links[0]?.expiresAt).toBe(expiresAt)
      const [shown] = await listSharedLinkSummaries()
      expect(shown).toMatchObject({ code, expiresAt })
      renewed.mockRestore()

      await expect(restored.delete(code)).rejects.toThrow(/may still work/)
      expect(await restored.forgetLocal(code)).toEqual({ mayStillWork: true })
      expect(await getSharedLinkByCode(code)).toBeUndefined()
      expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual([
        "GET",
        "GET",
        "PUT",
        "POST",
        "GET",
        "PATCH",
      ])
    })
  } finally {
    await config.setShareUploadSecret(ENDPOINT.baseUrl, "")
    setWebKeyringPassphrase(null)
    guard.unregisterPlugin(pluginId)
  }
}, 30000)

it("publishes an organization draft with its grant and never falls back to the upload secret", async () => {
  const request = jest.fn(async (path: string, init: RequestInit) => {
    expect(new Headers(init.headers).has("Authorization")).toBe(false)
    const code = path.split("/").at(-2)
    return Response.json({ code, draft: true, expiresAt: 1200 }, { status: 201 })
  })
  fetchMock
    .mockResolvedValueOnce(Response.json({ ...CAPS, organizations: true }))
    .mockResolvedValueOnce(viewer())
    .mockImplementationOnce(async (url: string) =>
      Response.json({ code: new URL(url).pathname.split("/").at(-2), expiresAt: 1200 })
    )
  const { code } = await createShareLink(
    { payload: PAYLOAD },
    { ...ENDPOINT, uploadSecret: "", organization: { orgId: "acme", request } }
  )
  expect(request.mock.calls[0][0]).toBe("/v1/share/" + code + "/draft")
  expect((await getSharedLinkByCode(code))?.orgId).toBe("acme")
  expect(fetchMock.mock.calls).toHaveLength(3)
  expect(new Headers(fetchMock.mock.calls[2][1].headers).has("Authorization")).toBe(false)
})

it("rechecks an existing deployment before publishing to an API-only host (S10)", async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(CAPS))
    .mockResolvedValueOnce(new Response("no reader", { status: 404 }))
  await expect(createShareLink({ payload: PAYLOAD }, ENDPOINT)).rejects.toMatchObject({
    reason: "viewer",
  })
  expect(fetchMock.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    "/v1/share-capabilities",
    "/share/view",
  ])
  expect(await listSharedLinks()).toEqual([])
})

it("checks the organization's available bytes before hashing without authorizing the reader (S20, S38)", async () => {
  const read = jest.fn(async () => new Uint8Array([1]))
  const request = jest
    .fn()
    .mockResolvedValueOnce(Response.json({ ...CAPS, organizations: true, availableBlobBytes: 0 }))
  fetchMock.mockResolvedValueOnce(viewer())
  await expect(
    createShareLink(
      {
        payload: PAYLOAD,
        files: [
          {
            name: "a",
            path: "a",
            mime: "text/plain",
            open: async () => ({ size: 1, read }),
          },
        ],
      },
      { ...ENDPOINT, organization: { orgId: "acme", request } }
    )
  ).rejects.toBeInstanceOf(ShareFilesTooLargeError)
  expect(request).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledWith(
    "/v1/share-capabilities",
    expect.objectContaining({ method: "GET" })
  )
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(fetchMock.mock.calls[0][0]).toBe(ENDPOINT.baseUrl + "/share/view")
  expect(fetchMock.mock.calls[0][1].headers).toBeUndefined()
  expect(read).not.toHaveBeenCalled()
})

it("reports the service lifetime ceiling before hashing any files (S20)", async () => {
  const read = jest.fn(async () => new Uint8Array([1]))
  fetchMock
    .mockResolvedValueOnce(Response.json({ ...CAPS, maxTtlSeconds: 1800 }))
    .mockResolvedValueOnce(viewer())
  await expect(
    createShareLink(
      {
        payload: PAYLOAD,
        ttlSeconds: 86400,
        files: [
          { name: "a", path: "a", mime: "text/plain", open: async () => ({ size: 1, read }) },
        ],
      },
      ENDPOINT
    )
  ).rejects.toMatchObject({ reason: "ttl", maxTtlSeconds: 1800 })
  expect(read).not.toHaveBeenCalled()
  expect(await listSharedLinks()).toEqual([])
})

it("retains the draft when an ambiguous PUT is followed by rejection and an unconfirmed DELETE", async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(CAPS))
    .mockResolvedValueOnce(viewer())
    .mockRejectedValueOnce(new TypeError("reply lost"))
    .mockResolvedValueOnce(Response.json({ error: "forbidden" }, { status: 403 }))
    .mockResolvedValueOnce(new Response("route missing", { status: 404 }))
  await expect(createShareLink({ payload: PAYLOAD }, ENDPOINT)).rejects.toMatchObject({
    revoked: false,
  })
  expect(await listSharedLinks()).toMatchObject([
    { publication: "draft", revokePending: true, ownerToken: expect.any(String) },
  ])
})

it("does not treat a plain proxy 404 status label as the share service receipt (S07, S23)", async () => {
  await seedLink("known", "owner")
  fetchMock.mockResolvedValueOnce(
    new Response("<html>not found</html>", { status: 404, statusText: "not found" })
  )
  await expect(getShareStats("known", ENDPOINT)).rejects.toMatchObject({ status: 404 })
  expect((await getSharedLinkByCode("known"))?.remoteState).toBeUndefined()
})

it("announces a recovered renewal exactly once and keeps exhaustion after a late stats response (S08, S22, S23)", async () => {
  const row = await seedLink("renewed", "owner")
  await getDb().sharedLinks.update(row.id, {
    expiresAt: 5000,
    renewal: { expiresAt: 9000, ttlSeconds: 4 },
  })
  const hook = jest.spyOn(getPluginEventHooks(), "dispatchShareLinkRenew")
  try {
    for (const state of ["exhausted", "active"]) {
      mockFetchOnce(200, { expiresAt: 9000, viewCount: 1, state, revoked: false })
      await getShareStats(row.code, ENDPOINT)
    }
    expect(hook).toHaveBeenCalledTimes(1)
    expect(hook).toHaveBeenCalledWith(row.code, 9000)
    const current = await getSharedLinkByCode(row.code)
    expect(current?.remoteState).toBe("exhausted")
    expect(current?.renewal).toBeUndefined()
  } finally {
    hook.mockRestore()
  }
})
