const resolveShareEndpointMock = jest.fn(async () => ({
  baseUrl: "https://s.test",
  uploadSecret: "up",
}))
jest.mock("./config", () => ({
  resolveShareEndpoint: () => resolveShareEndpointMock(),
}))

const limits: { maxTtlSeconds: number; serverTime?: number } = { maxTtlSeconds: 86400 }
jest.mock("./capabilities", () => ({ discoverShareService: async () => limits }))
const record: {
  id: string
  expiresAt?: number
  renewal?: { expiresAt: number; ttlSeconds: number }
} = { id: "local" }
const getSharedLinkByCodeMock = jest.fn()
const updateSharedLinkExpiryMock = jest.fn<Promise<void>, unknown[]>(async () => undefined)
jest.mock("@/lib/db/shared-links", () => ({
  editSharedLink: async (
    _code: string,
    _id: string,
    _scope: unknown,
    edit: (row: typeof record) => void
  ) => {
    edit(record)
    return record
  },
  getSharedLinkByCode: (...a: unknown[]) => getSharedLinkByCodeMock(...a),
  updateSharedLinkExpiry: (...a: unknown[]) => updateSharedLinkExpiryMock(...a),
}))

const assertFileShareRenewalAllowedMock = jest.fn<Promise<void>, unknown[]>(async () => undefined)
jest.mock("@/lib/filespace/share-files", () => ({
  sharedLinkCarriesFiles: (row: { kind: string }) => row.kind === "file-bundle",
  assertFileShareRenewalAllowed: (...a: unknown[]) => assertFileShareRenewalAllowedMock(...a),
}))

import { extendShareLink, loadShareRenewalOptions } from "./renew"
import { ShareNotConfiguredError, ShareRequestError } from "./client"

const fetchMock = jest.fn()

beforeEach(() => {
  jest.clearAllMocks()
  jest.spyOn(Date, "now").mockReturnValue(1_000_000)
  delete limits.serverTime
  limits.maxTtlSeconds = 86400
  delete record.renewal
  record.expiresAt = 1_020_000
  global.fetch = fetchMock as unknown as typeof fetch
  resolveShareEndpointMock.mockResolvedValue({ baseUrl: "https://s.test", uploadSecret: "up" })
  getSharedLinkByCodeMock.mockResolvedValue({
    ...record,
    ownerToken: "tok",
    url: "https://s.test/share/view?c=abc#k=key",
  })
})

afterEach(() => jest.restoreAllMocks())

describe("extendShareLink", () => {
  it("renews at the original endpoint after settings change using only its owner token", async () => {
    resolveShareEndpointMock.mockResolvedValue({
      baseUrl: "https://new.test",
      uploadSecret: "new-secret",
    })
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ expiresAt: 4_600_000 }) })
    await extendShareLink("abc", 3600)
    expect(fetchMock.mock.calls[0][0]).toBe("https://s.test/v1/share/abc")
    expect(fetchMock.mock.calls[0][1].headers).toEqual({
      "Content-Type": "application/json",
      "X-Owner-Token": "tok",
    })
  })
  it("PATCHes the worker with the owner token and mirrors the new expiry", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ expiresAt: 4_600_000 }) })
    const expiresAt = await extendShareLink("abc", 3600)
    expect(expiresAt).toBe(4_600_000)

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("https://s.test/v1/share/abc")
    expect(init.method).toBe("PATCH")
    expect((init.headers as Record<string, string>)["X-Owner-Token"]).toBe("tok")
    expect(JSON.parse(init.body as string)).toEqual({ ttlSeconds: 3600, expiresAt: 4_600_000 })
    expect(updateSharedLinkExpiryMock).toHaveBeenCalledWith(
      "abc",
      4_600_000,
      expect.any(Object),
      "local",
      4_600_000
    )
  })

  it("falls back to the upload-secret bearer when the row has no owner token", async () => {
    getSharedLinkByCodeMock.mockResolvedValue(undefined)
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ expiresAt: 1 }) })
    await extendShareLink("abc", 60)
    const init = fetchMock.mock.calls[0][1]
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer up")
  })

  it("throws ShareRequestError on a non-ok response and skips the local mirror", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: "err",
      json: async () => ({ error: "boom" }),
    })
    await expect(extendShareLink("abc", 60)).rejects.toBeInstanceOf(ShareRequestError)
    expect(updateSharedLinkExpiryMock).not.toHaveBeenCalled()
  })

  it("falls back to the status text when the error body is not JSON", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 502,
      statusText: "Bad Gateway",
      json: async () => {
        throw new Error("not json")
      },
    })
    await expect(extendShareLink("abc", 60)).rejects.toMatchObject({
      status: 502,
      message: "Bad Gateway",
    })
  })

  it("throws ShareNotConfiguredError when there is neither an owner token nor an upload secret", async () => {
    getSharedLinkByCodeMock.mockResolvedValue(undefined)
    resolveShareEndpointMock.mockResolvedValue({ baseUrl: "https://s.test", uploadSecret: "" })
    await expect(extendShareLink("abc", 60)).rejects.toBeInstanceOf(ShareNotConfiguredError)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

it("preserves a legacy share without expiry when the server returns no expiry", async () => {
  getSharedLinkByCodeMock.mockResolvedValue({
    ownerToken: "tok",
    url: "https://s.test/share/view?c=abc",
  })
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) })
  await expect(extendShareLink("abc", 3600)).resolves.toBeUndefined()
  expect(updateSharedLinkExpiryMock).not.toHaveBeenCalled()
})

it("re-checks file-sharing policy before PATCHing and aborts without network when refused (#8)", async () => {
  const fileRow = {
    code: "abc",
    kind: "file-bundle",
    ownerToken: "tok",
    url: "https://s.test/share/view?c=abc#k=key",
    files: [{ path: "/workspace/a.pdf", size: 12, sha256: "aa" }],
  }
  getSharedLinkByCodeMock.mockResolvedValue(fileRow)
  assertFileShareRenewalAllowedMock.mockRejectedValueOnce(new Error("public-snapshots-disabled"))

  await expect(extendShareLink("abc", 7 * 86_400)).rejects.toThrow("public-snapshots-disabled")
  expect(assertFileShareRenewalAllowedMock).toHaveBeenCalledWith(fileRow, 7 * 86_400)
  expect(fetchMock).not.toHaveBeenCalled()
})

it("persists one target before PATCH and reuses it after the acknowledgement is lost (S08)", async () => {
  fetchMock
    .mockImplementationOnce(async () => {
      expect(record.renewal).toEqual({ expiresAt: 4_600_000, ttlSeconds: 3600 })
      throw new Error("offline")
    })
    .mockResolvedValueOnce(Response.json({ expiresAt: 4_600_000 }))
  await expect(extendShareLink("abc", 3600)).rejects.toThrow("offline")
  jest.spyOn(Date, "now").mockReturnValue(1_010_000)
  await expect(extendShareLink("abc", 3600)).resolves.toBe(4_600_000)
  expect(fetchMock.mock.calls[0][1].body).toEqual(fetchMock.mock.calls[1][1].body)
})

it("reports a remote renewal even when its local receipt cannot be saved", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ expiresAt: 4_600_000 }))
  updateSharedLinkExpiryMock.mockRejectedValueOnce(new Error("disk"))
  await expect(extendShareLink("abc", 3600)).rejects.toMatchObject({
    remote: "renewed",
    expiresAt: 4_600_000,
  })
  expect(record.renewal?.expiresAt).toBe(4_600_000)
})

it("offers only later targets including a service ceiling below seven days (S24)", async () => {
  limits.maxTtlSeconds = 7200
  expect(await loadShareRenewalOptions("abc")).toEqual([
    { ttlSeconds: 3600, expiresAt: 4_600_000 },
    { ttlSeconds: 7200, expiresAt: 8_200_000 },
  ])
  getSharedLinkByCodeMock.mockResolvedValue({
    id: "local",
    ownerToken: "tok",
    url: "https://s.test/share/view?c=abc",
    expiresAt: 8_200_000,
  })
  expect(await loadShareRenewalOptions("abc")).toEqual([])
  await expect(extendShareLink("abc", 3600)).resolves.toBeUndefined()
  expect(fetchMock).not.toHaveBeenCalled()
})

it("reports no change when the service does not extend the expiry", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ expiresAt: 1_020_000 }))
  await expect(extendShareLink("abc", 3600)).resolves.toBeUndefined()
})

it("uses the advertised service clock to avoid creeping expiry after a retried request", async () => {
  limits.serverTime = 950000
  limits.maxTtlSeconds = 3600
  fetchMock.mockResolvedValueOnce(Response.json({ expiresAt: 4550000 }))
  await extendShareLink("abc", 3600)
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
    ttlSeconds: 3600,
    expiresAt: 4550000,
  })
})

it("releases a rejected target so the owner can choose a shorter lifetime", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ error: "invalid expiresAt" }, { status: 400 }))
  await expect(extendShareLink("abc", 3600)).rejects.toMatchObject({ status: 400 })
  expect(record.renewal).toBeUndefined()
  limits.maxTtlSeconds = 1200
  expect(await loadShareRenewalOptions("abc")).toEqual([{ ttlSeconds: 1200, expiresAt: 2200000 }])
})

it("checks an ambiguous target against the owner receipt when the service ceiling falls", async () => {
  record.renewal = { expiresAt: 4_600_000, ttlSeconds: 3600 }
  limits.maxTtlSeconds = 1200
  getSharedLinkByCodeMock.mockResolvedValue({
    ...record,
    ownerToken: "tok",
    url: "https://s.test/share/view?c=abc",
  })
  fetchMock.mockResolvedValueOnce(
    Response.json({ state: "active", viewCount: 0, revoked: false, expiresAt: record.expiresAt })
  )
  expect(await loadShareRenewalOptions("abc")).toEqual([{ ttlSeconds: 1200, expiresAt: 2200000 }])
  expect(fetchMock.mock.calls[0][0]).toBe("https://s.test/v1/share/abc/stats?lifecycle=1")
  expect(record.renewal).toBeUndefined()
})
