/** @jest-environment jsdom */
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { AppSettings } from "@cognia/agent-config-types"

const settingsState: { current: Partial<AppSettings> } = { current: {} }
jest.mock("@/lib/db/settings", () => ({
  getSettings: async () => settingsState.current,
  saveSettings: async (
    input: Partial<AppSettings> | ((current: AppSettings) => Partial<AppSettings>)
  ) => {
    const patch = typeof input === "function" ? input(settingsState.current as AppSettings) : input
    settingsState.current = { ...settingsState.current, ...patch }
    return settingsState.current
  },
}))
jest.mock("@cognia/logging", () => {
  const stub = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
  return {
    ...jest.requireActual("@cognia/logging"),
    loggers: { ...jest.requireActual("@cognia/logging").loggers, export: stub },
    createLogger: () => stub,
  }
})

import { ConnectionRevisionChanged } from "@/lib/plugin/auth/connection-manager"
import {
  ensureGoogleDriveFolder,
  uploadSnapshotToGoogleDrive,
  listGoogleDriveSnapshots,
  downloadGoogleDriveSnapshot,
} from "./google-drive"
import { getGoogleDriveCredentialLease } from "./google-oauth"
import type { BackupHttpFn, BackupHttpRequest } from "./http"

jest.mock("./google-oauth", () => ({ getGoogleDriveCredentialLease: jest.fn() }))
const assertCurrent = jest.fn(async () => undefined)

const OWNED = `-owner-${"a".repeat(64)}.enc.cbk`
const meta = {
  filename: `cognia-backup-2026-08-16T02-00-00-000Z${OWNED}`,
  exportedAt: "2026-08-16T02:00:00.000Z",
  sizeBytes: 3,
}
const config = { clientId: "cid", folderName: "Cognia Backups" }

interface DriveState {
  folderExists?: boolean
  folderIdValid?: boolean
  latestId?: string
  files?: Array<{ id: string; name: string }>
  failCreate?: boolean
}

/** Scripted Drive API answering by URL shape. */
function makeDrive(state: DriveState = {}) {
  const calls: BackupHttpRequest[] = []
  const http: BackupHttpFn = async (request) => {
    calls.push(request)
    const url = new URL(request.url)
    const q = url.searchParams.get("q") ?? ""
    if (request.method === "GET" && url.pathname === "/drive/v3/files/folder-remembered") {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ id: "folder-remembered", trashed: !state.folderIdValid }),
      }
    }
    if (request.method === "GET" && url.pathname === "/drive/v3/files") {
      if (q.includes("mimeType = 'application/vnd.google-apps.folder'")) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            files: state.folderExists ? [{ id: "folder-1", name: "Cognia Backups" }] : [],
          }),
        }
      }
      if (q.includes("name = 'latest.enc.cbk'")) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            files: state.latestId ? [{ id: state.latestId, name: "latest.enc.cbk" }] : [],
          }),
        }
      }
      if (q.includes("name contains 'cognia-backup-'")) {
        return { status: 200, headers: {}, body: JSON.stringify({ files: state.files ?? [] }) }
      }
    }
    if (request.method === "POST" && url.pathname === "/drive/v3/files") {
      return state.failCreate
        ? { status: 403, headers: {}, body: JSON.stringify({ error: { message: "quota" } }) }
        : { status: 200, headers: {}, body: JSON.stringify({ id: "folder-new" }) }
    }
    if (request.method === "POST" && url.pathname === "/upload/drive/v3/files") {
      return { status: 200, headers: {}, body: JSON.stringify({ id: `file-${calls.length}` }) }
    }
    if (request.method === "PATCH" && url.pathname.startsWith("/upload/drive/v3/files/")) {
      return { status: 200, headers: {}, body: JSON.stringify({ id: "latest" }) }
    }
    if (request.method === "DELETE") return { status: 204, headers: {}, body: "" }
    return { status: 500, headers: {}, body: JSON.stringify({ error: { message: "unexpected" } }) }
  }
  return { http, calls }
}

beforeEach(async () => {
  jest.mocked(getGoogleDriveCredentialLease).mockResolvedValue({ accessToken: "at", assertCurrent })
  assertCurrent.mockReset().mockResolvedValue(undefined)
  settingsState.current = {
    backupAutoSchedule: { enabled: false, intervalDays: 7, retainCount: 1 },
    backupDestinations: { googleDrive: { enabled: true, clientId: "cid" } },
  }
})

describe("ensureGoogleDriveFolder", () => {
  it("reuses a valid remembered folder id, else finds by name, else creates", async () => {
    const remembered = makeDrive({ folderIdValid: true })
    expect(
      await ensureGoogleDriveFolder(
        { ...config, folderId: "folder-remembered" },
        "at",
        remembered.http
      )
    ).toBe("folder-remembered")
    const trashed = makeDrive({ folderIdValid: false, folderExists: true })
    expect(
      await ensureGoogleDriveFolder(
        { ...config, folderId: "folder-remembered" },
        "at",
        trashed.http
      )
    ).toBe("folder-1")
    const created = makeDrive({ folderExists: false })
    expect(await ensureGoogleDriveFolder(config, "at", created.http)).toBe("folder-new")
    expect(settingsState.current.backupDestinations?.googleDrive?.folderId).toBe("folder-new")
    await expect(
      ensureGoogleDriveFolder(config, "at", makeDrive({ failCreate: true }).http)
    ).rejects.toThrow("quota")
  })
})

describe("uploadSnapshotToGoogleDrive", () => {
  it("stops folder/snapshot mutations when ownership changes during an earlier request", async () => {
    let current = true
    const http = jest.fn(async () => {
      current = false
      return { status: 200, headers: {}, body: "{}" }
    })
    await expect(
      uploadSnapshotToGoogleDrive("encrypted", meta, {
        config,
        http,
        assertActive: () => {
          if (!current) throw new Error("owner changed")
        },
      })
    ).rejects.toThrow("owner changed")
    expect(http).toHaveBeenCalledTimes(1)
  })
  it("refuses when not configured / not connected", async () => {
    settingsState.current = { backupDestinations: {} }
    expect(
      await uploadSnapshotToGoogleDrive("b", meta, {
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
        http: makeDrive().http,
      })
    ).toMatchObject({
      code: "not-configured",
    })
    settingsState.current = {
      backupDestinations: { googleDrive: { enabled: true, clientId: "cid" } },
    }
    jest.mocked(getGoogleDriveCredentialLease).mockRejectedValueOnce(new Error("not bound"))
    expect(await uploadSnapshotToGoogleDrive("b", meta, { http: makeDrive().http })).toMatchObject({
      code: "not-connected",
    })
  })

  it("creates the snapshot, updates the latest pointer, prunes and stamps lastSyncAt", async () => {
    const drive = makeDrive({
      folderExists: true,
      latestId: "latest-1",
      files: [
        { id: "old", name: `cognia-backup-2026-08-01T00-00-00-000Z${OWNED}` },
        { id: "new", name: meta.filename },
        {
          id: "other-device",
          name: `cognia-backup-2026-07-01T00-00-00-000Z${OWNED.replace(/a{64}/, "b".repeat(64))}`,
        },
        { id: "kept", name: "cognia-backup-user-kept.enc.cbk" },
        { id: "latest-1", name: "latest.enc.cbk" },
      ],
    })
    const result = await uploadSnapshotToGoogleDrive("body", meta, {
      http: drive.http,
      config,
      now: () => Date.UTC(2026, 7, 16, 2, 0, 5),
      credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
    })
    expect(result).toMatchObject({
      ok: true,
      remotePath: `Cognia Backups/${meta.filename}`,
    })
    expect(getGoogleDriveCredentialLease).toHaveBeenLastCalledWith({
      localAuthorization: LOCAL_PERSON_RUN,
    })
    const upload = drive.calls.find((c) => c.method === "POST" && c.url.includes("/upload/"))!
    expect(upload.headers?.["Content-Type"]).toMatch(/multipart\/related/)
    expect(upload.body).toContain('"parents":["folder-1"]')
    expect(upload.body).toContain("body")
    expect(drive.calls.some((c) => c.method === "PATCH" && c.url.includes("/latest-1?"))).toBe(true)
    // retainCount 1 → the older snapshot of this device is deleted, nothing else.
    const deletes = drive.calls
      .filter((c) => c.method === "DELETE")
      .map((c) => new URL(c.url).pathname)
    expect(deletes).toEqual(["/drive/v3/files/old"])
    expect(settingsState.current.backupDestinations?.googleDrive?.lastSyncAt).toBe(
      "2026-08-16T02:00:05.000Z"
    )
  })

  it("creates the latest pointer when it does not exist yet", async () => {
    const drive = makeDrive({ folderExists: true })
    const result = await uploadSnapshotToGoogleDrive("body", meta, {
      http: drive.http,
      config,
    })
    expect(result.ok).toBe(true)
    expect(
      drive.calls.filter((c) => c.method === "POST" && c.url.includes("/upload/"))
    ).toHaveLength(2)
  })

  it("marks a Drive upload without acknowledgement as uncertain", async () => {
    const drive = makeDrive({ folderExists: true })
    const http: BackupHttpFn = async (request) => {
      if (request.url.includes("/upload/")) throw new Error("acknowledgement lost")
      return drive.http(request)
    }
    await expect(uploadSnapshotToGoogleDrive("b", meta, { http, config })).resolves.toMatchObject({
      ok: false,
      uploadUncertain: true,
      error: "acknowledgement lost",
    })
  })

  it("surfaces upload failures and refresh failures", async () => {
    const failing: BackupHttpFn = async (request) => {
      if (request.url.includes("/upload/"))
        return { status: 500, headers: {}, body: JSON.stringify({ error: { message: "boom" } }) }
      return makeDrive({ folderExists: true }).http(request)
    }
    expect(await uploadSnapshotToGoogleDrive("b", meta, { http: failing, config })).toEqual({
      ok: false,
      code: "http",
      error: "boom",
    })
    jest.mocked(getGoogleDriveCredentialLease).mockRejectedValueOnce(new Error("invalid_grant"))
    const refreshFails: BackupHttpFn = async () => ({
      status: 400,
      headers: {},
      body: JSON.stringify({ error: "invalid_grant" }),
    })
    expect(
      await uploadSnapshotToGoogleDrive("b", meta, {
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
        http: refreshFails,
        config,
        now: () => 5,
      })
    ).toMatchObject({
      ok: false,
      code: "not-connected",
    })
  })
})

it("drops an upload whose connection revision moved during the request", async () => {
  const stale = new ConnectionRevisionChanged("connection" as never, 1, 2)
  const drive = makeDrive({ folderExists: true })
  const http = jest.fn(async (request: BackupHttpRequest) => {
    const response = await drive.http(request)
    if (request.url.includes("/upload/")) assertCurrent.mockRejectedValue(stale)
    return response
  })
  await expect(uploadSnapshotToGoogleDrive("ciphertext", meta, { http, config })).rejects.toBe(
    stale
  )
  expect(http).toHaveBeenCalledTimes(2)
  expect(http.mock.calls[1][0].method).toBe("POST")
  expect(settingsState.current.backupDestinations?.googleDrive?.lastSyncAt).toBeUndefined()
})
it("lists and downloads ciphertext with the same Host credential lease", async () => {
  const cfg = { ...config, folderId: "folder" }
  const http = jest.fn<ReturnType<BackupHttpFn>, Parameters<BackupHttpFn>>(async (request) => {
    const url = new URL(request.url)
    if (url.searchParams.get("alt") === "media")
      return { status: 200, headers: {}, body: "ciphertext" }
    if (url.pathname.endsWith("/snapshot"))
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ name: "cognia-backup-one.enc.cbk", parents: ["folder"] }),
      }
    return {
      status: 200,
      headers: {},
      body: JSON.stringify({
        files: [{ id: "snapshot", name: "cognia-backup-one.enc.cbk", size: "10" }],
      }),
    }
  })
  expect(
    await listGoogleDriveSnapshots({
      http,
      config: cfg,
      credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
    })
  ).toEqual([{ remoteId: "snapshot", label: "cognia-backup-one.enc.cbk", bytes: 10 }])
  expect(
    new TextDecoder().decode(
      await downloadGoogleDriveSnapshot("snapshot", {
        http,
        config: cfg,
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
      })
    )
  ).toBe("ciphertext")
  expect(getGoogleDriveCredentialLease).toHaveBeenCalledTimes(2)
  expect(getGoogleDriveCredentialLease).toHaveBeenNthCalledWith(1, {
    localAuthorization: LOCAL_PERSON_RUN,
  })
  expect(getGoogleDriveCredentialLease).toHaveBeenNthCalledWith(2, {
    localAuthorization: LOCAL_PERSON_RUN,
  })
  for (const [request] of http.mock.calls) expect(request.headers?.Authorization).toBe("Bearer at")
})
it.each(["list", "download"])("drops a stale %s result", async (operation) => {
  const stale = new ConnectionRevisionChanged("connection" as never, 1, 2)
  const http: BackupHttpFn = async (request) => {
    if (operation === "download" && !request.url.includes("alt=media"))
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ name: "cognia-backup-one.enc.cbk", parents: ["folder"] }),
      }
    assertCurrent.mockRejectedValue(stale)
    return { status: 200, headers: {}, body: "{}" }
  }
  await expect(
    operation === "list"
      ? listGoogleDriveSnapshots({ http, config: { ...config, folderId: "folder" } })
      : downloadGoogleDriveSnapshot("snapshot", { http, config: { ...config, folderId: "folder" } })
  ).rejects.toBe(stale)
})

it("S2 rechecks the exact producer after acquiring a Drive lease", async () => {
  const api = makeDrive()
  const result = await uploadSnapshotToGoogleDrive("ciphertext", meta, {
    config,
    http: api.http,
    credentialContext: { personalEgressBlocked: true },
  })
  expect(result.ok).toBe(false)
  expect(api.calls).toHaveLength(0)
})

it("keeps Drive snapshots when the interval is withdrawn while listing", async () => {
  const drive = makeDrive({
    folderExists: true,
    files: [{ id: "old", name: `cognia-backup-2026-08-01T00-00-00-000Z${OWNED}` }],
  })
  let enabled = true
  const result = await uploadSnapshotToGoogleDrive("body", meta, {
    config,
    http: async (request) => {
      if (new URL(request.url).searchParams.get("q")?.includes("name contains 'cognia-backup-'"))
        enabled = false
      return drive.http(request)
    },
    intervalPermit: () => enabled,
  })
  expect(result.ok).toBe(true)
  expect(enabled).toBe(false)
  expect(drive.calls.some((call) => call.method === "DELETE")).toBe(false)
})

it.each(["folder", "snapshot", "pointer", "receipt", "unchanged"])(
  "binds the Drive interval target through %s",
  async (phase) => {
    const drive = makeDrive({ folderExists: phase !== "folder" })
    const replacement = { enabled: true, clientId: "cid", folderName: "replacement" }
    const result = await uploadSnapshotToGoogleDrive("body", meta, {
      http: async (request) => {
        const q = new URL(request.url).searchParams.get("q") ?? ""
        if (
          (["folder", "snapshot"].includes(phase) && q.includes("mimeType")) ||
          (phase === "pointer" && q.includes("latest.enc.cbk")) ||
          (phase === "receipt" && q.includes("name contains"))
        )
          settingsState.current.backupDestinations = { googleDrive: replacement }
        return drive.http(request)
      },
      intervalPermit: (settings) => {
        const destination = settings.backupDestinations?.googleDrive
        return !!destination?.enabled && !destination.folderName && !destination.folderId
      },
    })
    expect(drive.calls.filter((call) => call.method !== "GET")).toHaveLength(
      ["folder", "snapshot"].includes(phase) ? 0 : phase === "pointer" ? 1 : 2
    )
    if (phase === "unchanged")
      expect(settingsState.current.backupDestinations?.googleDrive).toMatchObject({
        folderId: "folder-1",
        lastSyncAt: expect.any(String),
      })
    else expect(settingsState.current.backupDestinations?.googleDrive).toEqual(replacement)
    expect(result.ok).toBe(["receipt", "unchanged"].includes(phase))
    if (phase === "pointer") expect(result).toMatchObject({ uploadUncertain: true })
    else expect(result).not.toHaveProperty("uploadUncertain")
  }
)

it("T038 preserves Drive snapshots if retention increases while admitting the deletion", async () => {
  const drive = makeDrive({
    folderExists: true,
    files: [{ id: "old", name: "cognia-backup-2026-08-01T00-00-00-000Z" + OWNED }],
  })
  let afterListing = 0
  const result = await uploadSnapshotToGoogleDrive("body", meta, {
    config,
    http: async (request) => {
      if (new URL(request.url).searchParams.get("q")?.includes("name contains 'cognia-backup-'")) {
        assertCurrent.mockImplementation(async () => {
          if (++afterListing === 2) settingsState.current.backupAutoSchedule!.retainCount = 10
        })
      }
      return drive.http(request)
    },
    intervalPermit: () => true,
  })
  expect(result.ok).toBe(true)
  expect(settingsState.current.backupAutoSchedule?.retainCount).toBe(10)
  expect(drive.calls.some((request) => request.method === "DELETE")).toBe(false)
})
