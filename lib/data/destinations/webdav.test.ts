import type { WebDavEntry } from "@/lib/webdav/types"

interface FakeClient {
  ensureCollection: jest.Mock
  putFile: jest.Mock
  copyFile: jest.Mock
  stat: jest.Mock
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

const OWNERS: Record<string, string> = { here: "a".repeat(64), elsewhere: "b".repeat(64) }
jest.mock("@/lib/data/backup-owner", () => ({
  backupOwner: (deviceId: string) => OWNERS[deviceId],
}))

import type { BackupPackageV3 } from "@/lib/data/types"
import { WebDavConflictError } from "@/lib/webdav/errors"
import {
  encryptSnapshotBody,
  expiredSnapshots,
  uploadSnapshotToWebDav,
  webdavSnapshotName,
} from "./webdav"

function makeClient(entries: WebDavEntry[] = []): FakeClient {
  return {
    ensureCollection: jest.fn(async () => {}),
    putFile: jest.fn(async () => ({})),
    copyFile: jest.fn(async () => {}),
    stat: jest.fn(async () => null),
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
  it("names the export time and the writer, or no writer without a device id", () => {
    expect(webdavSnapshotName("2026-05-30T12:30:00.000Z", "here")).toBe(
      `cognia-backup-2026-05-30T12-30-00-000Z-owner-${OWNERS.here}.enc.cbk`
    )
    expect(webdavSnapshotName("2026-05-30T12:30:00.000Z")).toBe(
      "cognia-backup-2026-05-30T12-30-00-000Z.enc.cbk"
    )
  })
})

describe("expiredSnapshots", () => {
  const at = (day: number, device?: string) => ({
    name: webdavSnapshotName(`2026-05-${String(day).padStart(2, "0")}T00:00:00.000Z`, device),
  })

  it("picks only older snapshots with exactly the name their owner gives them", () => {
    const uploaded = at(20, "here")
    const kept = [
      { name: "latest.enc.cbk" },
      { name: "cognia-backup-user-kept.enc.cbk" },
      { name: at(2, "here").name.replace(".enc.cbk", " (keep).enc.cbk") },
      { name: `keep-${at(2, "here").name}` },
      at(1),
      at(1, "elsewhere"),
    ]
    expect(
      expiredSnapshots(
        [at(18, "here"), ...kept, at(3, "here"), uploaded, at(19, "here")],
        uploaded.name,
        2
      )
    ).toEqual([at(18, "here"), at(3, "here")])
  })

  it("never picks the snapshot just uploaded, even when the clock went back", () => {
    const uploaded = at(1, "here")
    expect(expiredSnapshots([at(18, "here"), uploaded], uploaded.name, 1)).toEqual([at(18, "here")])
  })

  it("picks nothing for an upload that names no owner", () => {
    expect(expiredSnapshots([at(1), at(2), at(3)], at(3).name, 1)).toEqual([])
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
  const exportedAt = "2026-05-30T12:30:00.000Z"
  const meta = { filename: webdavSnapshotName(exportedAt, "here"), exportedAt, sizeBytes: 4 }

  it.each(["stat", "snapshot", "copy"])(
    "rechecks the interval before WebDAV writes after %s",
    async (phase) => {
      const client = makeClient()
      fakeClient = client
      let active = true
      client.stat.mockImplementationOnce(async () => {
        active = phase !== "stat"
        return null
      })
      client.putFile.mockImplementationOnce(async () => {
        active = phase !== "snapshot"
        return {}
      })
      client.copyFile.mockImplementationOnce(async () => {
        active = false
        throw new Error("COPY unsupported")
      })
      const result = await uploadSnapshotToWebDav("encrypted", meta, undefined, {
        intervalPermit: () => active,
      })
      expect(client.putFile).toHaveBeenCalledTimes(phase === "stat" ? 0 : 1)
      expect(client.copyFile).toHaveBeenCalledTimes(phase === "copy" ? 1 : 0)
      expect(result.ok).toBe(false)
      if (phase !== "stat") expect(result).toMatchObject({ uploadUncertain: true })
      else expect(result).not.toHaveProperty("uploadUncertain")
    }
  )

  it("returns an error when not configured", async () => {
    const result = await uploadSnapshotToWebDav("body", meta)
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/not configured/i) })
  })

  it("ensures the collection and writes both the snapshot and the latest pointer", async () => {
    fakeClient = makeClient()
    const result = await uploadSnapshotToWebDav("body", meta)
    expect(result.ok).toBe(true)
    expect(fakeClient.ensureCollection).toHaveBeenCalledWith("/cognia-backups")
    const putPaths = fakeClient.putFile.mock.calls.map((c) => c[0])
    expect(putPaths).toEqual([snapshotPath])
    expect(fakeClient.copyFile).toHaveBeenCalledWith(
      snapshotPath,
      "/cognia-backups/latest.enc.cbk",
      { overwrite: false }
    )
  })

  it("prunes this device's snapshots beyond retainCount and nothing else", async () => {
    retainCount = 2
    const named = (day: string, device: string) =>
      snapshotEntry(webdavSnapshotName(`2026-05-${day}T00:00:00.000Z`, device), 1)
    fakeClient = makeClient([
      { href: "/cognia-backups/", name: "cognia-backups", isCollection: true },
      snapshotEntry("latest.enc.cbk", 100),
      snapshotEntry(meta.filename, 90),
      snapshotEntry("cognia-backup-user-kept.enc.cbk", 1),
      named("03", "here"),
      named("02", "here"),
      named("01", "elsewhere"),
    ])
    await uploadSnapshotToWebDav("body", meta)
    expect(fakeClient.deleteFile.mock.calls.map((call) => call[0])).toEqual([
      `/cognia-backups/${named("02", "here").name}`,
    ])
  })

  it.each(["list", "delete", "disabled"])("honors a retention edit at %s", async (phase) => {
    retainCount = 1
    let enabled = true
    const files = ["01", "02"].map((day) =>
      snapshotEntry(webdavSnapshotName(`2026-05-${day}T00:00:00.000Z`, "here"), 1)
    )
    fakeClient = makeClient(files)
    fakeClient.propfindList.mockImplementation(async () => {
      if (phase === "list") retainCount = 3
      if (phase === "disabled") enabled = false
      return files
    })
    fakeClient.deleteFile.mockImplementation(async () => {
      retainCount = 3
    })
    const result = await uploadSnapshotToWebDav("body", meta, undefined, {
      intervalPermit: () => enabled,
    })
    expect(result.ok).toBe(true)
    expect(fakeClient.deleteFile).toHaveBeenCalledTimes(phase === "delete" ? 1 : 0)
  })

  it("reports an error string when a PUT throws", async () => {
    fakeClient = makeClient()
    fakeClient.putFile.mockRejectedValueOnce(new Error("507 insufficient storage"))
    const result = await uploadSnapshotToWebDav("body", meta)
    expect(result).toEqual({ ok: false, error: "507 insufficient storage", uploadUncertain: true })
  })

  it("keeps pre-transfer failure distinct from a missing PUT acknowledgement", async () => {
    fakeClient = makeClient()
    fakeClient.ensureCollection.mockRejectedValueOnce(new Error("offline"))
    await expect(uploadSnapshotToWebDav("body", meta)).resolves.toEqual({
      ok: false,
      error: "offline",
    })
    expect(fakeClient.putFile).not.toHaveBeenCalled()
  })

  const latestEntry = (etag: string, size = "body".length): WebDavEntry => ({
    href: "/cognia-backups/latest.enc.cbk",
    name: "latest.enc.cbk",
    isCollection: false,
    size,
    etag,
  })
  const snapshotPath = `/cognia-backups/${meta.filename}`

  it("copies the first latest.enc.cbk server-side, never over one that appeared meanwhile", async () => {
    fakeClient = {
      ...makeClient(),
      stat: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(latestEntry('"etag-new"')),
      copyFile: jest.fn(async () => {}),
    }
    const result = await uploadSnapshotToWebDav("body", meta)
    expect(result).toEqual({ ok: true, remotePath: snapshotPath, etag: '"etag-new"' })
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
      stat: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(latestEntry('"etag-v1"')),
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
        .mockResolvedValueOnce(latestEntry('"etag-v1"'))
        .mockResolvedValueOnce(latestEntry('"etag-v2"')),
      copyFile: jest.fn(async () => {}),
    }
    lastRemoteEtag = '"etag-v1"'
    const result = await uploadSnapshotToWebDav("body", meta)
    expect(result).toEqual({ ok: true, remotePath: snapshotPath, etag: '"etag-v2"' })
    expect(fakeClient.copyFile).not.toHaveBeenCalled()
    expect(fakeClient.putFile).toHaveBeenCalledTimes(2)
    expect(fakeClient.putFile).toHaveBeenLastCalledWith("/cognia-backups/latest.enc.cbk", "body", {
      ifMatch: '"etag-v1"',
    })
  })

  it("reports a conflict when latest.enc.cbk changed between the ETag check and the PUT", async () => {
    fakeClient = {
      ...makeClient(),
      stat: jest.fn().mockResolvedValueOnce(latestEntry('"etag-v1"')),
      copyFile: jest.fn(async () => {}),
    }
    fakeClient.putFile
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new WebDavConflictError("WebDAV PUT conflict (412)", 412))
    lastRemoteEtag = '"etag-v1"'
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
        etag: '"etag-from-other-device"',
      })),
      copyFile: jest.fn(async () => {}),
    }
    lastRemoteEtag = '"etag-local"'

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

  it("records the tag the server gave its own write, not one another device set since", async () => {
    fakeClient = {
      ...makeClient(),
      stat: jest.fn(async () => latestEntry('"etag-v1"')),
    }
    fakeClient.putFile
      .mockResolvedValueOnce({ etag: '"snapshot"' })
      .mockImplementationOnce(async () => {
        // Another device replaces `latest` right after this write.
        fakeClient!.stat.mockResolvedValue(latestEntry('"etag-other"'))
        return { etag: '"etag-own"' }
      })
    lastRemoteEtag = '"etag-v1"'
    expect(await uploadSnapshotToWebDav("body", meta)).toMatchObject({
      ok: true,
      etag: '"etag-own"',
    })
  })

  it("records no tag when what is there by now is not what it wrote", async () => {
    fakeClient = {
      ...makeClient(),
      stat: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(latestEntry('"etag-other"', 999)),
    }
    const result = await uploadSnapshotToWebDav("body", meta)
    expect(result).toEqual({ ok: true, remotePath: snapshotPath })
  })

  describe("with a server that only offers weak tags", () => {
    it("writes without If-Match while latest is still the version it knows", async () => {
      fakeClient = { ...makeClient(), stat: jest.fn(async () => latestEntry('W/"etag-v1"')) }
      lastRemoteEtag = 'W/"etag-v1"'
      expect((await uploadSnapshotToWebDav("body", meta)).ok).toBe(true)
      expect(fakeClient.putFile).toHaveBeenLastCalledWith(
        "/cognia-backups/latest.enc.cbk",
        "body",
        undefined
      )
    })

    it("reports a conflict when latest changed while the snapshot was uploading", async () => {
      fakeClient = {
        ...makeClient(),
        stat: jest
          .fn()
          .mockResolvedValueOnce(latestEntry('W/"etag-v1"'))
          .mockResolvedValueOnce(latestEntry('W/"etag-other"')),
      }
      lastRemoteEtag = 'W/"etag-v1"'
      expect(await uploadSnapshotToWebDav("body", meta)).toMatchObject({
        ok: false,
        conflict: true,
      })
      expect(fakeClient.putFile).toHaveBeenCalledTimes(1)
    })
  })

  it("still guards the write with the version it last saw when latest cannot be looked up", async () => {
    fakeClient = {
      ...makeClient(),
      stat: jest.fn(async () => {
        throw new Error("WebDAV PROPFIND failed (500)")
      }),
    }
    lastRemoteEtag = '"etag-v1"'
    await uploadSnapshotToWebDav("body", meta)
    expect(fakeClient.putFile).toHaveBeenLastCalledWith("/cognia-backups/latest.enc.cbk", "body", {
      ifMatch: '"etag-v1"',
    })
  })
})
