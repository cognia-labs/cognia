import type { WebDavEntry } from "@/lib/webdav/types"

interface FakeClient {
  ensureCollection: jest.Mock
  putFile: jest.Mock
  copyFile?: jest.Mock
  stat?: jest.Mock
  propfindList: jest.Mock
  deleteFile: jest.Mock
}

let fakeClient: FakeClient | null = null
let retainCount = 5
let lastRemoteEtag: string | undefined

jest.mock("@/lib/webdav/config", () => ({
  makeWebDavClient: async () =>
    fakeClient ? { client: fakeClient, config: { remoteDir: "/cognia-backups" } } : null,
}))

jest.mock("@/lib/db/settings", () => ({
  getSettings: async () => ({
    backupAutoSchedule: { retainCount },
    webdavSync: lastRemoteEtag ? { lastRemoteEtag } : {},
  }),
}))

jest.mock("@/lib/data/crypto", () => ({
  encryptBackupPackage: jest.fn(
    async (plaintext: string, passphrase: string, manifest: unknown) => ({
      plaintext,
      passphrase,
      manifest,
    })
  ),
}))

import type { BackupPackageV3 } from "@/lib/data/types"
import { WebDavConflictError } from "@/lib/webdav/errors"
import { encryptSnapshotBody, uploadSnapshotToWebDav, webdavSnapshotName } from "./webdav"

function makeClient(entries: WebDavEntry[] = []): FakeClient {
  return {
    ensureCollection: jest.fn(async () => {}),
    putFile: jest.fn(async () => {}),
    propfindList: jest.fn(async () => entries),
    deleteFile: jest.fn(async () => {}),
  }
}

function snapshotEntry(name: string, lastModified: number): WebDavEntry {
  return { href: `/cognia-backups/${name}`, name, isCollection: false, lastModified }
}

beforeEach(() => {
  fakeClient = null
  retainCount = 5
  lastRemoteEtag = undefined
})

describe("webdavSnapshotName", () => {
  it("stops before any upload when ownership changes during collection creation", async () => {
    fakeClient = makeClient()
    let current = true
    fakeClient.ensureCollection.mockImplementationOnce(async () => {
      current = false
    })
    await expect(
      uploadSnapshotToWebDav(
        "encrypted",
        { filename: "backup", exportedAt: "2026-10-21T00:00:00.000Z", sizeBytes: 9 },
        () => {
          if (!current) throw new Error("owner changed")
        }
      )
    ).rejects.toThrow("owner changed")
    expect(fakeClient.putFile).not.toHaveBeenCalled()
    expect(fakeClient.deleteFile).not.toHaveBeenCalled()
  })
  it("derives a filesystem-safe name from the ISO manifest time", () => {
    expect(webdavSnapshotName("2026-05-30T12:30:00.000Z")).toBe(
      "cognia-backup-2026-05-30T12-30-00-000Z.enc.cbk"
    )
  })
})

describe("encryptSnapshotBody", () => {
  const pkg = {
    manifest: {
      version: "3.0",
      schemaVersion: 1,
      traceId: "t",
      exportedAt: "2026-05-30T12:30:00.000Z",
      appVersion: "0.1.0",
      backend: "tauri-dexie",
    },
  } as unknown as BackupPackageV3

  it("encrypts under the passphrase and returns the JSON envelope with the manifest", async () => {
    const body = await encryptSnapshotBody("PLAIN", pkg, "secret")
    const parsed = JSON.parse(body)
    expect(parsed.plaintext).toBe("PLAIN")
    expect(parsed.passphrase).toBe("secret")
    expect(parsed.manifest).toMatchObject({
      version: "3.0",
      schemaVersion: 1,
      traceId: "t",
      backend: "tauri-dexie",
      encryption: { enabled: true, format: "encrypted-envelope-v1" },
    })
  })
})

describe("uploadSnapshotToWebDav", () => {
  const meta = { filename: "f.enc.cbk", exportedAt: "2026-05-30T12:30:00.000Z", sizeBytes: 4 }

  it("returns an error when not configured", async () => {
    const result = await uploadSnapshotToWebDav("body", meta)
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/not configured/i) })
  })

  it("ensures the collection and PUTs both the snapshot and the latest pointer", async () => {
    fakeClient = makeClient()
    const result = await uploadSnapshotToWebDav("body", meta)
    expect(result.ok).toBe(true)
    expect(fakeClient.ensureCollection).toHaveBeenCalledWith("/cognia-backups")
    const putPaths = fakeClient.putFile.mock.calls.map((c) => c[0])
    expect(putPaths).toContain("/cognia-backups/cognia-backup-2026-05-30T12-30-00-000Z.enc.cbk")
    expect(putPaths).toContain("/cognia-backups/latest.enc.cbk")
  })

  it("prunes timestamped snapshots beyond retainCount, never the latest pointer", async () => {
    retainCount = 2
    fakeClient = makeClient([
      { href: "/cognia-backups/", name: "cognia-backups", isCollection: true },
      snapshotEntry("latest.enc.cbk", 100),
      snapshotEntry("cognia-backup-2026-05-30T03.enc.cbk", 30),
      snapshotEntry("cognia-backup-2026-05-30T02.enc.cbk", 20),
      snapshotEntry("cognia-backup-2026-05-30T01.enc.cbk", 10),
    ])
    await uploadSnapshotToWebDav("body", meta)
    const deleted = fakeClient.deleteFile.mock.calls.map((c) => c[0])
    // Keeps the 2 newest timestamped; deletes only the oldest. latest untouched.
    expect(deleted).toEqual(["/cognia-backups/cognia-backup-2026-05-30T01.enc.cbk"])
    expect(deleted).not.toContain("/cognia-backups/latest.enc.cbk")
  })

  it("reports an error string when a PUT throws", async () => {
    fakeClient = makeClient()
    fakeClient.putFile.mockRejectedValueOnce(new Error("507 insufficient storage"))
    const result = await uploadSnapshotToWebDav("body", meta)
    expect(result).toEqual({ ok: false, error: "507 insufficient storage" })
  })

  const latestEntry = (etag: string): WebDavEntry => ({
    href: "/cognia-backups/latest.enc.cbk",
    name: "latest.enc.cbk",
    isCollection: false,
    etag,
  })
  const snapshotPath = "/cognia-backups/cognia-backup-2026-05-30T12-30-00-000Z.enc.cbk"

  it("copies the first latest.enc.cbk server-side, never over one that appeared meanwhile", async () => {
    fakeClient = {
      ...makeClient(),
      stat: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(latestEntry("etag-new")),
      copyFile: jest.fn(async () => {}),
    }
    const result = await uploadSnapshotToWebDav("body", meta)
    expect(result).toEqual({ ok: true, remotePath: snapshotPath, etag: "etag-new" })
    expect(fakeClient.putFile).toHaveBeenCalledTimes(1)
    expect(fakeClient.copyFile).toHaveBeenCalledWith(
      snapshotPath,
      "/cognia-backups/latest.enc.cbk",
      { overwrite: false }
    )
  })

  it("reports a conflict when another device created latest.enc.cbk before the COPY", async () => {
    fakeClient = {
      ...makeClient(),
      stat: jest.fn().mockResolvedValueOnce(null),
      copyFile: jest.fn(async () => {
        throw new WebDavConflictError("WebDAV COPY conflict (412)", 412)
      }),
    }
    const result = await uploadSnapshotToWebDav("body", meta)
    expect(result).toMatchObject({ ok: false, conflict: true })
    expect(fakeClient.putFile).toHaveBeenCalledTimes(1)
  })

  it("puts the first latest.enc.cbk with If-None-Match when COPY is rejected", async () => {
    fakeClient = {
      ...makeClient(),
      stat: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(latestEntry("etag-v1")),
      copyFile: jest.fn(async () => {
        throw new Error("WebDAV COPY failed (405)")
      }),
    }
    const result = await uploadSnapshotToWebDav("body", meta)
    expect(result.ok).toBe(true)
    expect(fakeClient.putFile).toHaveBeenCalledTimes(2)
    expect(fakeClient.putFile).toHaveBeenLastCalledWith("/cognia-backups/latest.enc.cbk", "body", {
      ifNoneMatch: "*",
    })
  })

  // COPY can only condition its destination through RFC 4918's tagged `If`
  // list, which partial WebDAV servers ignore: replacing a latest.enc.cbk
  // another device may update after the ETag check above used to COPY over
  // it unconditionally.
  it("replaces an existing latest.enc.cbk only through a PUT conditioned on its ETag", async () => {
    fakeClient = {
      ...makeClient(),
      stat: jest
        .fn()
        .mockResolvedValueOnce(latestEntry("etag-v1"))
        .mockResolvedValueOnce(latestEntry("etag-v2")),
      copyFile: jest.fn(async () => {}),
    }
    lastRemoteEtag = "etag-v1"
    const result = await uploadSnapshotToWebDav("body", meta)
    expect(result).toEqual({ ok: true, remotePath: snapshotPath, etag: "etag-v2" })
    expect(fakeClient.copyFile).not.toHaveBeenCalled()
    expect(fakeClient.putFile).toHaveBeenCalledTimes(2)
    expect(fakeClient.putFile).toHaveBeenLastCalledWith("/cognia-backups/latest.enc.cbk", "body", {
      ifMatch: '"etag-v1"',
    })
  })

  it("reports a conflict when latest.enc.cbk changed between the ETag check and the PUT", async () => {
    fakeClient = {
      ...makeClient(),
      stat: jest.fn().mockResolvedValueOnce(latestEntry("etag-v1")),
      copyFile: jest.fn(async () => {}),
    }
    fakeClient.putFile
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new WebDavConflictError("WebDAV PUT conflict (412)", 412))
    lastRemoteEtag = "etag-v1"
    const result = await uploadSnapshotToWebDav("body", meta)
    expect(result).toMatchObject({ ok: false, conflict: true })
  })

  it("refuses to overwrite latest.enc.cbk on ETag mismatch unless forceOverwrite is set", async () => {
    fakeClient = {
      ...makeClient(),
      stat: jest.fn(async () => ({
        href: "/cognia-backups/latest.enc.cbk",
        name: "latest.enc.cbk",
        isCollection: false,
        etag: "etag-from-other-device",
      })),
      copyFile: jest.fn(async () => {}),
    }
    lastRemoteEtag = "etag-local"

    const blocked = await uploadSnapshotToWebDav("body", meta)
    expect(blocked).toMatchObject({ ok: false, conflict: true })
    expect(fakeClient.putFile).not.toHaveBeenCalled()

    const forced = await uploadSnapshotToWebDav("body", meta, undefined, { forceOverwrite: true })
    expect(forced.ok).toBe(true)
    expect(fakeClient.putFile).toHaveBeenCalledTimes(1)
    expect(fakeClient.copyFile).toHaveBeenCalledWith(
      snapshotPath,
      "/cognia-backups/latest.enc.cbk",
      {
        overwrite: true,
      }
    )
  })
})
