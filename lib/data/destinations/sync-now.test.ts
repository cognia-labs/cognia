/** @jest-environment jsdom */
jest.mock("@/lib/data/build-package", () => ({
  buildBackupPackage: async () => ({
    manifest: { exportedAt: "2026-08-16T02:00:00.000Z", device: { id: "d", label: "L" } },
  }),
  serializePackage: () => "plaintext",
}))
jest.mock("@/lib/data/retrieval-key-backup", () => ({
  attachPortableRetrievalKeys: async (pkg: unknown) => pkg,
}))
jest.mock("./webdav", () => ({
  ...jest.requireActual("./webdav"),
  encryptSnapshotBody: async () => "envelope",
}))
const appendMock = jest.fn(async (row: unknown) => row)
jest.mock("@/lib/db/backup-history", () => ({
  appendBackupHistory: (row: unknown) => appendMock(row),
}))
const cache = { pass: null as string | null }
const setPassMock = jest.fn((p: string) => {
  cache.pass = p
})
const persistMock = jest.fn(async () => undefined)
jest.mock("@/lib/webdav/passphrase-cache", () => ({
  getSyncPassphrase: () => cache.pass,
  setSyncPassphrase: (p: string) => setPassMock(p),
  persistSyncPassphrase: () => persistMock(),
}))

jest.mock("./index", () => ({
  dispatchBackupDestination: jest.fn(),
  readBackupDestinationReadiness: jest.fn(),
  getBackupDestination: jest.fn(),
}))

import { runRemoteBackupSyncNow } from "./sync-now"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { dispatchBackupDestination, readBackupDestinationReadiness } from "./index"

beforeEach(() => {
  cache.pass = null
  jest.clearAllMocks()
})

describe("runRemoteBackupSyncNow", () => {
  it("passes invocation admission through both readiness and the actual dispatch path", async () => {
    const credentialContext = { localAuthorization: LOCAL_PERSON_RUN } as const
    jest.mocked(readBackupDestinationReadiness).mockResolvedValueOnce({ state: "ready" })
    jest.mocked(dispatchBackupDestination).mockResolvedValueOnce({ ok: true, target: "remote" })
    await expect(runRemoteBackupSyncNow("github", "pw", { credentialContext })).resolves.toEqual({
      ok: true,
      target: "remote",
    })
    expect(readBackupDestinationReadiness).toHaveBeenCalledWith(
      "github",
      undefined,
      true,
      credentialContext
    )
    expect(dispatchBackupDestination).toHaveBeenCalledWith(
      "github",
      "envelope",
      expect.any(Object),
      expect.any(Function),
      undefined,
      credentialContext
    )
  })

  it("requires a passphrase (explicit or cached)", async () => {
    expect(await runRemoteBackupSyncNow("github", "", { dispatch: jest.fn() })).toEqual({
      ok: false,
      error: "A sync passphrase is required.",
    })
  })

  it("builds, encrypts, dispatches, records history and caches the passphrase", async () => {
    const dispatch = jest.fn(async () => ({ ok: true, target: "o/r:x" }))
    const phases: string[] = []
    const result = await runRemoteBackupSyncNow("github", "pw", {
      dispatch,
      onProgress: (p) => phases.push(p),
    })
    expect(result).toEqual({ ok: true, target: "o/r:x" })
    expect(dispatch).toHaveBeenCalledWith(
      "github",
      "envelope",
      {
        filename: expect.stringMatching(
          /^cognia-backup-2026-08-16T02-00-00-000Z-owner-[a-f0-9]{64}\.enc\.cbk$/
        ),
        exportedAt: "2026-08-16T02:00:00.000Z",
        sizeBytes: "envelope".length,
      },
      expect.any(Function),
      undefined,
      undefined
    )
    expect(phases).toEqual(["building", "encrypting", "uploading", "done"])
    expect(appendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "manual",
        success: true,
        encryption: "passphrase",
        destination: "github",
        deviceLabel: "L",
      })
    )
    expect(setPassMock).toHaveBeenCalledWith("pw")
    expect(persistMock).toHaveBeenCalled()
  })

  it("carries a missing upload acknowledgement into interval history", async () => {
    cache.pass = "cached"
    const dispatch = async () => ({
      ok: false,
      uploadUncertain: true as const,
      error: "acknowledgement lost",
    })
    await runRemoteBackupSyncNow("googledrive", "", { dispatch, producer: "interval" })
    expect(appendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        producer: "interval",
        result: { status: "upload-uncertain" },
      })
    )
  })

  it("uses the cached passphrase and reports failures without caching", async () => {
    cache.pass = "cached"
    const dispatch = jest.fn(async () => ({ ok: false, error: "quota" }))
    expect(
      await runRemoteBackupSyncNow("googledrive", "", { dispatch, historyType: "auto" })
    ).toEqual({
      ok: false,
      error: "quota",
    })
    expect(appendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "auto",
        success: false,
        errorMessage: "quota",
        destination: "googledrive",
      })
    )
    expect(setPassMock).not.toHaveBeenCalled()
    const noError = jest.fn(async () => ({ ok: false }))
    expect(await runRemoteBackupSyncNow("webdav", "", { dispatch: noError })).toEqual({
      ok: false,
      error: "Upload failed.",
    })
  })
})

it("reports a missing receipt separately after a successful upload", async () => {
  const dispatch = jest.fn(async () => ({ ok: true, target: "stored" }))
  appendMock.mockRejectedValueOnce(new Error("receipt unavailable"))
  await expect(runRemoteBackupSyncNow("github", "pw", { dispatch })).resolves.toEqual({
    ok: true,
    target: "stored",
    receiptUnknown: true,
  })
  expect(dispatch).toHaveBeenCalledTimes(1)
  expect(appendMock).toHaveBeenCalledTimes(1)
  expect(appendMock).toHaveBeenCalledWith(expect.objectContaining({ success: true }))
})

it("does not restore a cached passphrase cleared during an interval transfer", async () => {
  cache.pass = "cached"
  const dispatch = async () => {
    cache.pass = null
    return { ok: true }
  }
  await expect(
    runRemoteBackupSyncNow("github", "", { dispatch, producer: "interval" })
  ).resolves.toMatchObject({ ok: true })
  expect(setPassMock).not.toHaveBeenCalled()
  expect(persistMock).not.toHaveBeenCalled()
})
it("keeps one successful receipt if the completion observer throws", async () => {
  await expect(
    runRemoteBackupSyncNow("github", "test", {
      dispatch: async () => ({ ok: true }),
      onProgress: (phase) => {
        if (phase === "done") throw new Error("observer already detached")
      },
    })
  ).resolves.toMatchObject({ ok: true })
  expect(appendMock).toHaveBeenCalledTimes(1)
  expect(appendMock).toHaveBeenCalledWith(expect.objectContaining({ success: true }))
})
