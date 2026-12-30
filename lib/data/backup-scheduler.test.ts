/** @jest-environment node */

import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  createNodeBackupFilesystem,
  getServeInstallationId,
} from "@/cli/src/serve/backup-filesystem"

let mockDatabase = { name: "account-a" }
jest.mock("@/lib/db/schema", () => ({
  getDb: () => mockDatabase,
  captureDatabaseScope: () => {
    const { name } = mockDatabase
    return {
      databaseName: name,
      databaseEpoch: 0,
      isActive: () => mockDatabase.name === name,
      assertActive() {
        if (mockDatabase.name !== name) throw new Error("database scope changed")
      },
    }
  },
}))
jest.mock("./crypto", () => ({ sha256Hex: async (value: string) => `hash:${value}` }))
const mockGetSettings = jest.fn()
const mockSaveSettings = jest.fn(async (_input?: unknown) => undefined)
const mockListHistory = jest.fn<Promise<unknown[]>, []>(async () => [])
const mockAppendHistory = jest.fn(async (_input?: unknown) => undefined)
const mockGetLatestSuccessful = jest.fn(async (): Promise<unknown> => undefined)
const mockBuildPackage = jest.fn()
const mockBuildStream = jest.fn()
// The host's per-install device id, injected as `deviceId` (the device module
// sits above this runtime, which never imports it).
const mockDeviceId = jest.fn<Promise<string | null>, []>(async () => null)
jest.mock("./build-stream", () => ({
  buildBackupStream: (...args: unknown[]) => mockBuildStream(...args),
}))
const mockGetAutoKey = jest.fn(async (): Promise<string | null> => "auto-key")
const mockShouldRun = jest.fn((_input?: unknown): boolean => true)
const mockPrune = jest.fn()
const mockUpload = jest.fn()
const mockSnapshotName = jest.fn((..._args: unknown[]) => "remote.enc.cbk")
const mockEncrypt = jest.fn(
  async (_plaintext?: unknown, _pkg?: unknown, _passphrase?: unknown) => "encrypted"
)
const mockHasSyncPassphrase = jest.fn(() => false)
const mockGetSyncPassphrase = jest.fn((): string | null => null)
const mockLoadPersistedSyncPassphrase = jest.fn(async () => false)
const mockNotifyRemoteNewer = jest.fn(async (_input?: unknown) => false)
const mockAttachPortableRetrievalKeys = jest.fn(
  async (value: unknown, _passphrase: string) => value
)

jest.mock("@/lib/db/settings", () => ({
  getSettings: () => mockGetSettings(),
  saveSettings: async (input: unknown) =>
    mockSaveSettings(typeof input === "function" ? input(await mockGetSettings()) : input),
}))
jest.mock("@/lib/db/backup-history", () => ({
  appendBackupHistory: (input: unknown) => mockAppendHistory(input),
  listBackupHistory: () => mockListHistory(),
  getLatestSuccessful: () => mockGetLatestSuccessful(),
}))
jest.mock("@/lib/data/build-package", () => ({
  buildBackupPackage: (options: unknown) => mockBuildPackage(options),
  serializePackage: () => "plain",
  defaultExportFileName: (...args: unknown[]) =>
    jest.requireActual("./build-package").defaultExportFileName(...args),
}))
jest.mock("@/lib/data/backup-key", () => ({
  getDefaultBackupPassphrase: () => mockGetAutoKey(),
}))
jest.mock("@/lib/data/retrieval-key-backup", () => ({
  attachPortableRetrievalKeys: (value: unknown, passphrase: string) =>
    mockAttachPortableRetrievalKeys(value, passphrase),
}))
jest.mock("@/lib/data/scheduler", () => ({
  shouldRunScheduledBackup: (input: unknown) => mockShouldRun(input),
  pruneScheduledBackups: (...args: unknown[]) => mockPrune(...args),
  scheduledBackupCompletedAt: (name: string) =>
    jest.requireActual("./scheduler").scheduledBackupCompletedAt(name),
}))
jest.mock("@/lib/data/destinations/webdav", () => ({
  encryptSnapshotBody: (plaintext: unknown, pkg: unknown, passphrase: unknown) =>
    mockEncrypt(plaintext, pkg, passphrase),
  uploadSnapshotToWebDav: (body: unknown, metadata: unknown) => mockUpload(body, metadata),
  webdavSnapshotName: (...args: unknown[]) => mockSnapshotName(...args),
}))
jest.mock("@/lib/webdav/passphrase-cache", () => ({
  getSyncPassphrase: () => mockGetSyncPassphrase(),
  setSyncPassphrase: jest.fn(),
  persistSyncPassphrase: jest.fn(async () => undefined),
  hasSyncPassphrase: () => mockHasSyncPassphrase(),
  loadPersistedSyncPassphrase: () => mockLoadPersistedSyncPassphrase(),
}))
jest.mock("@/lib/webdav/config", () => ({
  ...jest.requireActual("@/lib/webdav/config"),
  resolveWebDavConfig: async () => ({
    baseUrl: "https://dav.example.test",
    username: "test",
    password: "secret",
    remoteDir: "/cognia-backups",
  }),
}))
jest.mock("@/lib/webdav/remote-newer-notify", () => ({
  notifyIfRemoteNewer: (input: unknown) => mockNotifyRemoteNewer(input),
}))

import { defaultExportFileName } from "./build-package"

import {
  maybeUploadToWebDav,
  runScheduledBackupOnce,
  runScheduledBackupDetailed,
  startBackupScheduler,
  writeEncryptedLocalBackup,
  type ScheduledBackupMessages,
} from "./backup-scheduler"

const messages: ScheduledBackupMessages = {
  missingDestination: "missing destination",
  autoKeyUnavailable: "missing auto key",
  syncPassphraseLocked: "sync locked",
  newerTitle: "newer",
  newerBody: "newer body",
}

function intervalFileName(now: Date, installationId?: string): string {
  return defaultExportFileName(now, "encrypted", installationId).replace(
    "-owner-",
    `-interval-${now.toISOString().replace(/[-:.]/g, "")}-owner-`
  )
}

const pkg = {
  manifest: {
    exportedAt: "2026-07-19T00:00:00.000Z",
    device: { id: "device-a", label: "Server A" },
  },
}

beforeEach(() => {
  mockDatabase = { name: "account-a" }
  mockDeviceId.mockReset().mockResolvedValue(null)
  jest.clearAllMocks()
  mockGetSettings.mockResolvedValue({
    backupAutoSchedule: {
      enabled: true,
      intervalDays: 1,
      retainCount: 2,
      dirPath: "/srv/backups",
    },
    webdavSync: { enabled: false },
  })
  mockBuildPackage.mockResolvedValue(pkg)
  mockGetAutoKey.mockResolvedValue("auto-key")
  mockShouldRun.mockReturnValue(true)
  mockPrune.mockImplementation((candidates) => candidates.slice(2))
  mockEncrypt.mockResolvedValue("encrypted")
  mockHasSyncPassphrase.mockReturnValue(false)
  mockGetSyncPassphrase.mockReturnValue(null)
  mockLoadPersistedSyncPassphrase.mockResolvedValue(false)
  mockAttachPortableRetrievalKeys.mockClear()
})

it("prunes earlier processes' backups using the persisted headless installation identity", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "backup-restarts-"))
  const directory = path.join(home, "backups")
  mockGetSettings.mockResolvedValue({
    backupAutoSchedule: { enabled: true, dirPath: directory, retainCount: 1 },
  })
  mockPrune.mockImplementation((...args) =>
    jest.requireActual("./scheduler").pruneScheduledBackups(...args)
  )
  mockBuildStream.mockImplementation(async function* () {
    yield new TextEncoder().encode('{"manifest":{}}\n')
  })
  try {
    for (let restart = 1; restart <= 3; restart++) {
      // Neither the DB object nor the memory-backed device cache survives restart.
      mockDatabase = { name: "account-a" }
      mockDeviceId.mockResolvedValue(`process-${restart}`)
      const filesystem = createNodeBackupFilesystem(await getServeInstallationId(home))
      if (restart === 2) {
        const prejoin = defaultExportFileName(
          new Date(2026, 10, restart),
          "encrypted",
          filesystem.installationId
        ).replace("-owner-", "-prejoin-00000000-0000-4000-8000-000000000001-owner-")
        const foreign = defaultExportFileName(
          new Date(2026, 10, 1),
          "encrypted",
          "another-installation"
        ).replace("-owner-", "-prejoin-00000000-0000-4000-8000-000000000002-owner-")
        await fs.writeFile(path.join(directory, prejoin), "previous pre-join backup")
        await fs.writeFile(path.join(directory, foreign), "foreign backup")
      }
      await expect(
        runScheduledBackupOnce({
          filesystem,
          messages,
          now: () => new Date(2026, 10, restart),
          deviceId: mockDeviceId,
        })
      ).resolves.toBe(true)
      const expected = intervalFileName(new Date(2026, 10, restart), filesystem.installationId)
      const ownerSuffix = expected.match(/-owner-[a-f0-9]{64}\.enc\.cbk$/)![0]
      const owned = (await fs.readdir(directory)).filter((name) => name.endsWith(ownerSuffix))
      expect(owned).toEqual([expected])
      expect((await fs.readdir(directory)).length).toBe(restart === 1 ? 1 : 2)
    }
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

it("isolates two default-path Host volumes sharing a backup directory across restarts", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "backup-host-volumes-"))
  const directory = path.join(root, "shared-backups")
  const homes = ["host-a", "host-b"].map((volume) => path.join(root, volume, "data", "serve"))
  mockGetSettings.mockResolvedValue({
    backupAutoSchedule: { enabled: true, dirPath: directory, retainCount: 1 },
  })
  mockPrune.mockImplementation((...args) =>
    jest.requireActual("./scheduler").pruneScheduledBackups(...args)
  )
  mockBuildStream.mockImplementation(async function* () {
    yield new TextEncoder().encode('{"manifest":{}}\n')
  })
  try {
    const identities = await Promise.all(homes.map(getServeInstallationId))
    expect(identities[0]).not.toBe(identities[1])
    const expected = new Map<number, string>()
    for (const [host, day] of [
      [0, 1],
      [1, 2],
      [0, 3],
      [1, 4],
    ] as const) {
      // Each volume is mounted as /data/serve in its Host; account and DB names match.
      mockDatabase = { name: "cognia-encrypted-local_acct_a" }
      const identity = await getServeInstallationId(homes[host]!)
      expect(identity).toBe(identities[host])
      const filesystem = createNodeBackupFilesystem(identity)
      const now = new Date(2026, 10, day)
      expect(await runScheduledBackupOnce({ filesystem, messages, now: () => now })).toBe(true)
      expected.set(host, intervalFileName(now, identity))
      expect((await fs.readdir(directory)).sort()).toEqual([...expected.values()].sort())
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

it("retains the newer same-day pre-join point when UUIDs sort opposite to creation time", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "backup-prejoin-time-"))
  const identity = "installation-a"
  const now = new Date("2026-11-10T12:00:00.789Z")
  const current = intervalFileName(now, identity)
  const baseName = defaultExportFileName(now, "encrypted", identity)
  const older = baseName.replace(
    "-owner-",
    "-prejoin-20261110T090000123Z-ffffffff-ffff-4fff-bfff-ffffffffffff-owner-"
  )
  const newer = baseName.replace(
    "-owner-",
    "-prejoin-20261110T100000456Z-00000000-0000-4000-8000-000000000000-owner-"
  )
  const legacy = defaultExportFileName(new Date("2026-11-09T00:00:00Z"), "encrypted", identity)
  mockGetSettings.mockResolvedValue({
    backupAutoSchedule: { enabled: true, dirPath: directory, retainCount: 2 },
  })
  mockPrune.mockImplementation((...args) =>
    jest.requireActual("./scheduler").pruneScheduledBackups(...args)
  )
  mockBuildStream.mockImplementation(async function* () {
    yield new TextEncoder().encode('{"manifest":{}}\n')
  })
  try {
    for (const file of [older, newer, legacy])
      await fs.writeFile(path.join(directory, file), "recovery point")
    const filesystem = createNodeBackupFilesystem(identity)
    expect(await runScheduledBackupOnce({ filesystem, messages, now: () => now })).toBe(true)
    expect((await fs.readdir(directory)).sort()).toEqual([current, newer].sort())
    expect(mockPrune).toHaveBeenCalledWith(
      expect.arrayContaining([
        { name: path.join(directory, older), completedAt: Date.parse("2026-11-10T09:00:00.123Z") },
        { name: path.join(directory, newer), completedAt: Date.parse("2026-11-10T10:00:00.456Z") },
      ]),
      2,
      path.join(directory, current)
    )
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

it("retains the 01:00 pre-join over the 00:30 interval when the next day's interval runs", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "backup-local-day-"))
  const filesystem = createNodeBackupFilesystem("installation-a")
  const interval = new Date(2026, 10, 11, 0, 30)
  const prejoin = new Date(2026, 10, 11, 1)
  const nextDay = new Date(2026, 10, 12, 0, 30)
  const prejoinName = defaultExportFileName(
    prejoin,
    "encrypted",
    filesystem.installationId
  ).replace(
    "-owner-",
    `-prejoin-${prejoin.toISOString().replace(/[-:.]/g, "")}-ffffffff-ffff-4fff-bfff-ffffffffffff-owner-`
  )
  mockGetSettings.mockResolvedValue({
    backupAutoSchedule: { enabled: true, dirPath: directory, retainCount: 2 },
  })
  mockPrune.mockImplementation((...args) =>
    jest.requireActual("./scheduler").pruneScheduledBackups(...args)
  )
  mockBuildStream.mockImplementation(async function* () {
    yield new TextEncoder().encode('{"manifest":{}}\n')
  })
  try {
    expect(await runScheduledBackupOnce({ filesystem, messages, now: () => interval })).toBe(true)
    expect(await fs.readdir(directory)).toEqual([
      intervalFileName(interval, filesystem.installationId),
    ])
    await fs.writeFile(path.join(directory, prejoinName), "pre-join recovery point")
    expect(await runScheduledBackupOnce({ filesystem, messages, now: () => nextDay })).toBe(true)
    expect((await fs.readdir(directory)).sort()).toEqual(
      [prejoinName, intervalFileName(nextDay, filesystem.installationId)].sort()
    )
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

it("streams encrypted scheduled backups without constructing a legacy package", async () => {
  const chunks = [
    new TextEncoder().encode(JSON.stringify({ manifest: { device: { id: "device-a" } } }) + "\n"),
    new TextEncoder().encode("encrypted-chunk\n"),
  ]
  mockBuildStream.mockImplementation(async function* () {
    yield* chunks
  })
  const filesystem = {
    writeTextFile: jest.fn(),
    readDirNames: jest.fn(async () => []),
    remove: jest.fn(),
    writeStream: jest.fn(async (_target: string, source: AsyncIterable<Uint8Array>) => {
      let size = 0
      for await (const chunk of source) size += chunk.byteLength
      return size
    }),
  }
  await expect(runScheduledBackupOnce({ filesystem, messages })).resolves.toBe(true)
  expect(mockBuildPackage).not.toHaveBeenCalled()
  expect(filesystem.writeTextFile).not.toHaveBeenCalled()
  expect(mockBuildStream).toHaveBeenCalledWith(
    { includeSessions: true, includeApiKey: false },
    { encryption: { passphrase: "auto-key" } }
  )
  expect(mockAppendHistory).toHaveBeenCalledWith(
    expect.objectContaining({
      success: true,
      deviceId: "device-a",
      sizeBytes: chunks.reduce((sum, value) => sum + value.byteLength, 0),
    })
  )
})

it("stops generating stream chunks when a scheduled task is cancelled", async () => {
  const controller = new AbortController()
  mockBuildStream.mockImplementation(async function* () {
    yield new TextEncoder().encode('{"manifest":{}}\n')
    controller.abort()
    yield new Uint8Array([1])
  })
  const chunks: Uint8Array[] = []
  await expect(
    writeEncryptedLocalBackup(
      {
        writeTextFile: jest.fn(),
        readDirNames: jest.fn(),
        remove: jest.fn(),
        writeStream: async (_path, source) => {
          for await (const chunk of source) chunks.push(chunk)
          return 1
        },
      },
      "target",
      { includeSessions: true, includeApiKey: false },
      "pass",
      controller.signal
    )
  ).rejects.toThrow()
  expect(chunks).toHaveLength(1)
})

it("retains a completed local stream when the remote package exceeds its size limit", async () => {
  mockGetSyncPassphrase.mockReturnValue("sync-passphrase")
  mockHasSyncPassphrase.mockReturnValue(true)
  mockPrune.mockReturnValue([])
  mockGetSettings.mockResolvedValue({
    backupAutoSchedule: { enabled: true, dirPath: "/srv/backups", retainCount: 2 },
    webdavSync: { enabled: true },
  })
  mockBuildStream.mockImplementation(async function* () {
    yield new TextEncoder().encode('{"manifest":{}}\n')
  })
  mockBuildPackage.mockRejectedValueOnce(new Error("backup_requires_streaming_export"))
  const filesystem = {
    writeTextFile: jest.fn(),
    readDirNames: jest.fn(async () => []),
    remove: jest.fn(),
    writeStream: async (_path: string, source: AsyncIterable<Uint8Array>) => {
      let size = 0
      for await (const chunk of source) size += chunk.byteLength
      return size
    },
  }
  await expect(runScheduledBackupOnce({ filesystem, messages })).resolves.toBe(true)
  expect(mockAppendHistory).toHaveBeenCalledWith(
    expect.objectContaining({ success: true, encryption: "auto-key" })
  )
  expect(mockAppendHistory).toHaveBeenCalledWith(
    expect.objectContaining({ success: false, errorMessage: "backup_requires_streaming_export" })
  )
  expect(mockUpload).not.toHaveBeenCalled()
  expect(filesystem.remove).not.toHaveBeenCalled()
})

afterEach(() => {
  jest.useRealTimers()
})

it("uses stable, filesystem-safe names for each account and target", () => {
  const now = new Date(2026, 10, 10, 12)
  const names = [
    "cognia-account-acct_alpha-target-target_one-encrypted-v1",
    "cognia-account-acct_beta-target-target_one-encrypted-v1",
    "cognia-account-acct_alpha-target-target_two-encrypted-v1",
  ].map((name) => {
    mockDatabase = { name }
    const fileName = defaultExportFileName(now, "encrypted")
    expect(fileName).toBe(defaultExportFileName(now, "encrypted"))
    expect(fileName).toMatch(/^cognia-backup-2026-11-10-owner-[a-f0-9]{64}\.enc\.cbk$/)
    expect(fileName).not.toContain("acct_")
    expect(fileName).not.toContain("target_")
    return fileName
  })
  expect(new Set(names).size).toBe(3)
})

it("writes, prunes, records, and stamps one encrypted scheduled backup through the injected host filesystem", async () => {
  const filesystem = {
    writeTextFile: jest.fn(async () => undefined),
    readDirNames: jest.fn(async () => [
      intervalFileName(new Date("2026-07-19T00:00:00Z")),
      defaultExportFileName(new Date("2026-07-18T00:00:00Z"), "encrypted"),
      defaultExportFileName(new Date("2026-07-17T00:00:00Z"), "encrypted"),
      "cognia-backup-2026-07-16.enc.cbk",
      "notes.txt",
    ]),
    remove: jest.fn(async () => undefined),
  }

  await expect(
    runScheduledBackupOnce({
      filesystem,
      messages,
      now: () => new Date("2026-07-19T00:00:00.000Z"),
    })
  ).resolves.toBe(true)

  expect(filesystem.writeTextFile).toHaveBeenCalledWith(
    `/srv/backups/${intervalFileName(new Date("2026-07-19T00:00:00Z"))}`,
    "encrypted"
  )
  expect(filesystem.remove).toHaveBeenCalledWith(
    `/srv/backups/${defaultExportFileName(new Date("2026-07-17T00:00:00Z"), "encrypted")}`
  )
  expect(filesystem.remove).toHaveBeenCalledTimes(1)
  expect(mockAttachPortableRetrievalKeys).toHaveBeenCalledWith(pkg, "auto-key")
  expect(mockAppendHistory).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "scheduled",
      success: true,
      encryption: "auto-key",
      filename: intervalFileName(new Date("2026-07-19T00:00:00Z")),
      deviceId: "device-a",
    })
  )
  expect(mockSaveSettings).toHaveBeenCalledWith({
    backupAutoSchedule: expect.objectContaining({
      lastRunAt: expect.any(String),
      lastLocalRun: expect.objectContaining({
        directory: "/srv/backups",
        content: "interval-full-v1",
      }),
    }),
  })
})

it("records a translated failure when the host has no writable destination", async () => {
  await expect(runScheduledBackupOnce({ filesystem: null, messages })).resolves.toBe(false)
  expect(mockBuildPackage).not.toHaveBeenCalled()
  expect(mockAppendHistory).toHaveBeenCalledWith(
    expect.objectContaining({ success: false, errorMessage: "missing destination" })
  )
})

it("isolates scheduled files and retention for different installations of the same target", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cognia-backup-devices-"))
  const now = new Date(2026, 10, 10, 12)
  const old = new Date(2026, 10, 9, 12)
  const filesystem = createNodeBackupFilesystem()
  mockGetSettings.mockResolvedValue({
    backupAutoSchedule: {
      enabled: true,
      intervalDays: 1,
      dirPath: root,
      retainCount: 1,
    },
  })
  mockPrune.mockImplementation((...args) =>
    jest.requireActual("./scheduler").pruneScheduledBackups(...args)
  )
  mockBuildStream.mockImplementation(async function* () {
    yield new TextEncoder().encode('{"manifest":{}}')
  })
  try {
    mockDeviceId.mockResolvedValue("device-one")
    expect(
      await runScheduledBackupOnce({ filesystem, messages, now: () => now, deviceId: mockDeviceId })
    ).toBe(true)
    const first = intervalFileName(now, "device-one")
    const oldFirst = defaultExportFileName(old, "encrypted", "device-one")
    await fs.writeFile(path.join(root, oldFirst), "first device older backup")
    mockDeviceId.mockResolvedValue("device-two")
    const second = intervalFileName(now, "device-two")
    const oldSecond = defaultExportFileName(old, "encrypted", "device-two")
    await fs.writeFile(path.join(root, oldSecond), "second device older backup")
    expect(
      await runScheduledBackupOnce({ filesystem, messages, now: () => now, deviceId: mockDeviceId })
    ).toBe(true)
    expect(await filesystem.readDirNames(root)).toEqual(
      expect.arrayContaining([first, oldFirst, second])
    )
    await expect(fs.stat(path.join(root, oldSecond))).rejects.toMatchObject({ code: "ENOENT" })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

it("names no device in the owner when the host injects no usable device id", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cognia-backup-no-device-"))
  const now = new Date(2026, 10, 10, 12)
  const filesystem = createNodeBackupFilesystem()
  mockGetSettings.mockResolvedValue({
    backupAutoSchedule: { enabled: true, intervalDays: 1, dirPath: root, retainCount: 5 },
  })
  mockBuildStream.mockImplementation(async function* () {
    yield new TextEncoder().encode('{"manifest":{}}')
  })
  try {
    const hosts: Array<(() => Promise<string | null>) | undefined> = [
      undefined,
      async () => null,
      async () => "",
    ]
    for (const deviceId of hosts) {
      expect(await runScheduledBackupOnce({ filesystem, messages, now: () => now, deviceId })).toBe(
        true
      )
      expect(await filesystem.readDirNames(root)).toEqual([intervalFileName(now)])
      // The same owner writes the same name; start the next host from an empty directory.
      await filesystem.remove(path.join(root, intervalFileName(now)))
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

it("keeps other owners and legacy backups while pruning only this owner's files on disk", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cognia-backup-owners-"))
  const now = new Date(2026, 10, 10, 12)
  const old = new Date(2026, 10, 9, 12)
  const filesystem = createNodeBackupFilesystem()
  const legacy = path.join(root, "cognia-backup-2026-11-09.enc.cbk")
  const ownerA = { name: "cognia-account-acct_alpha-target-target_one-encrypted-v1" }
  const ownerB = { name: "cognia-account-acct_beta-target-target_two-encrypted-v1" }
  mockGetSettings.mockResolvedValue({
    backupAutoSchedule: {
      enabled: true,
      intervalDays: 1,
      dirPath: root,
      retainCount: 1,
    },
  })
  mockPrune.mockImplementation((...args) =>
    jest.requireActual("./scheduler").pruneScheduledBackups(...args)
  )
  mockBuildStream.mockImplementation(async function* () {
    yield new TextEncoder().encode(
      JSON.stringify({ manifest: { device: { id: mockDatabase.name } } })
    )
  })
  try {
    await fs.writeFile(legacy, "legacy backup")
    mockDatabase = ownerB
    const bName = intervalFileName(now)
    const bOld = defaultExportFileName(old, "encrypted")
    await fs.writeFile(path.join(root, bOld), "other owner's older backup")
    expect(await runScheduledBackupOnce({ filesystem, messages, now: () => now })).toBe(true)
    const bContents = await fs.readFile(path.join(root, bName), "utf8")
    // Recreate an older file to ensure A's retention cannot remove it.
    await fs.writeFile(path.join(root, bOld), "other owner's older backup")
    mockDatabase = ownerA
    const aName = intervalFileName(now)
    const aOld = defaultExportFileName(old, "encrypted")
    await fs.writeFile(path.join(root, aOld), "this owner's older backup")
    expect(await runScheduledBackupOnce({ filesystem, messages, now: () => now })).toBe(true)
    expect(aName).not.toBe(bName)
    expect(await fs.readFile(path.join(root, bName), "utf8")).toBe(bContents)
    expect(await fs.readFile(path.join(root, bOld), "utf8")).toBe("other owner's older backup")
    expect(await fs.readFile(legacy, "utf8")).toBe("legacy backup")
    await expect(fs.stat(path.join(root, aOld))).rejects.toMatchObject({ code: "ENOENT" })
    expect(await fs.readFile(path.join(root, aName), "utf8")).toContain(ownerA.name)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

it("does nothing while disabled or before the configured interval is due", async () => {
  mockGetSettings.mockResolvedValueOnce({ backupAutoSchedule: { enabled: false } })
  await expect(runScheduledBackupOnce({ filesystem: null, messages })).resolves.toBe(false)

  mockShouldRun.mockReturnValueOnce(false)
  await expect(runScheduledBackupOnce({ filesystem: null, messages })).resolves.toBe(false)
  expect(mockAppendHistory).not.toHaveBeenCalled()
})

it("ignores ambiguous legacy, manual, cron and remote history when determining interval cadence", async () => {
  mockShouldRun.mockReturnValue(false)
  mockGetLatestSuccessful.mockResolvedValue({
    type: "scheduled",
    destination: "webdav",
    completedAt: Date.now(),
  })
  await runScheduledBackupOnce({ filesystem: null, messages })
  expect(mockGetLatestSuccessful).not.toHaveBeenCalled()
  expect(mockShouldRun).toHaveBeenLastCalledWith(
    expect.objectContaining({ lastSuccessAt: undefined })
  )
})

it("uses durable scoped progress even without history, and reruns for a different directory/host", async () => {
  const completedAt = Date.now() - 60_000
  const config = {
    enabled: true,
    intervalDays: 1,
    dirPath: "/srv/backups",
    retainCount: 2,
    lastLocalRun: {
      scope: "hash:account-a:auto-key",
      directory: "/srv/backups",
      content: "interval-full-v1",
      completedAt,
    },
  }
  mockShouldRun.mockImplementation((input) =>
    jest.requireActual("./scheduler").shouldRunScheduledBackup(input)
  )
  mockGetSettings.mockResolvedValue({ backupAutoSchedule: config })
  await expect(runScheduledBackupOnce({ filesystem: null, messages })).resolves.toBe(false)
  expect(mockAppendHistory).not.toHaveBeenCalled()
  mockGetSettings.mockResolvedValue({ backupAutoSchedule: { ...config, dirPath: "/new" } })
  await runScheduledBackupOnce({ filesystem: null, messages })
  expect(mockAppendHistory).toHaveBeenCalledTimes(1)
  mockGetSettings.mockResolvedValue({
    backupAutoSchedule: {
      ...config,
      lastLocalRun: { ...config.lastLocalRun, scope: "other-host" },
    },
  })
  await runScheduledBackupOnce({ filesystem: null, messages })
  expect(mockAppendHistory).toHaveBeenCalledTimes(2)
})

it("serializes distinct local requests and checks cancellation after waiting", async () => {
  let release!: () => void
  const firstWrite = new Promise<void>((resolve) => {
    release = resolve
  })
  const filesystem = {
    writeTextFile: jest
      .fn()
      .mockImplementationOnce(() => firstWrite)
      .mockResolvedValue(undefined),
    readDirNames: jest.fn(),
    remove: jest.fn(),
  }
  const first = writeEncryptedLocalBackup(
    filesystem,
    "same",
    { includeSessions: true, includeApiKey: false },
    "pass"
  )
  await new Promise((resolve) => setTimeout(resolve, 0))
  const controller = new AbortController()
  const cancelled = writeEncryptedLocalBackup(
    filesystem,
    "same",
    { includeSessions: false, includeApiKey: false },
    "pass",
    controller.signal
  )
  const rejected = expect(cancelled).rejects.toThrow()
  const distinct = writeEncryptedLocalBackup(
    filesystem,
    "same",
    { includeSettings: true, includeSessions: true, includeApiKey: false },
    "pass"
  )
  controller.abort()
  expect(filesystem.writeTextFile).toHaveBeenCalledTimes(1)
  release()
  await first
  await rejected
  await distinct
  expect(filesystem.writeTextFile).toHaveBeenCalledTimes(2)
  expect(mockBuildPackage).toHaveBeenCalledWith({
    includeSettings: true,
    includeSessions: true,
    includeApiKey: false,
  })
})

it("does not record or upload another account's data after a switch during retention", async () => {
  mockGetSettings.mockResolvedValue({
    backupAutoSchedule: { enabled: true, dirPath: "/srv/backups", intervalDays: 1, retainCount: 2 },
    webdavSync: { enabled: true },
  })
  const filesystem = {
    writeTextFile: jest.fn(),
    remove: jest.fn(),
    readDirNames: jest.fn(async () => {
      mockDatabase = { name: "account-b" }
      return []
    }),
  }
  await expect(runScheduledBackupOnce({ filesystem, messages })).rejects.toThrow(
    "backup_owner_changed"
  )
  expect(mockAppendHistory).not.toHaveBeenCalled()
  expect(mockUpload).not.toHaveBeenCalled()
})

it("keeps a completed backup valid when retention cleanup and metadata stamping fail", async () => {
  const filesystem = {
    writeTextFile: jest.fn(async () => undefined),
    readDirNames: jest.fn(async () => ["old.enc.cbk"]),
    remove: jest.fn(async () => {
      throw new Error("retention denied")
    }),
  }
  mockSaveSettings.mockRejectedValueOnce(new Error("settings locked"))

  await expect(runScheduledBackupOnce({ filesystem, messages })).resolves.toBe(true)
  expect(mockAppendHistory).toHaveBeenCalledWith(expect.objectContaining({ success: true }))
})

it("treats directory enumeration as best-effort and records write/key failures", async () => {
  const filesystem = {
    writeTextFile: jest.fn(async () => undefined),
    readDirNames: jest.fn(async () => {
      throw new Error("cannot enumerate")
    }),
    remove: jest.fn(async () => undefined),
  }
  await expect(runScheduledBackupOnce({ filesystem, messages })).resolves.toBe(true)

  mockGetAutoKey.mockResolvedValueOnce(null)
  await expect(runScheduledBackupOnce({ filesystem, messages })).resolves.toBe(false)
  expect(mockAppendHistory).toHaveBeenCalledWith(
    expect.objectContaining({ success: false, errorMessage: "missing auto key" })
  )

  mockBuildPackage.mockRejectedValueOnce("package failed")
  await expect(runScheduledBackupOnce({ filesystem, messages })).resolves.toBe(false)
  expect(mockAppendHistory).toHaveBeenLastCalledWith(
    expect.objectContaining({ success: false, errorMessage: "package failed" })
  )
})

it("normalizes Windows destinations and sorts multiple retention candidates", async () => {
  const now = new Date("2026-11-11T00:00:00.123Z")
  mockGetSettings.mockResolvedValue({
    backupAutoSchedule: {
      enabled: true,
      intervalDays: 1,
      retainCount: 2,
      dirPath: "C:\\backups\\",
    },
    webdavSync: { enabled: false },
  })
  const filesystem = {
    writeTextFile: jest.fn(async () => undefined),
    readDirNames: jest.fn(async () => ["b.enc.cbk", "a.enc.cbk", "c.enc.cbk"]),
    remove: jest.fn(async () => undefined),
  }

  await runScheduledBackupOnce({ filesystem, messages, now: () => now })
  expect(filesystem.writeTextFile).toHaveBeenCalledWith(
    `C:\\backups\\${intervalFileName(now)}`,
    "encrypted"
  )
})

it("preserves every WebDAV outcome in backup history", async () => {
  await maybeUploadToWebDav(true, pkg as never, "plain", messages)
  expect(mockAppendHistory).toHaveBeenLastCalledWith(
    expect.objectContaining({ success: false, errorMessage: "sync locked" })
  )

  mockHasSyncPassphrase.mockReturnValue(true)
  mockGetSyncPassphrase.mockReturnValue("sync-passphrase")
  mockUpload.mockResolvedValueOnce({ ok: true, remotePath: "/cognia-backups/remote.enc.cbk" })
  mockGetSettings.mockResolvedValueOnce({ webdavSync: { enabled: true } })
  await maybeUploadToWebDav(true, pkg as never, "plain", messages)
  expect(mockSaveSettings).toHaveBeenLastCalledWith({
    webdavSync: expect.objectContaining({ enabled: true, lastSyncAt: expect.any(String) }),
  })
  expect(mockAttachPortableRetrievalKeys).toHaveBeenLastCalledWith(pkg, "sync-passphrase")
  // The name says which device wrote it, so retention leaves other devices' files alone.
  expect(mockSnapshotName).toHaveBeenLastCalledWith(pkg.manifest.exportedAt, "device-a")

  mockUpload.mockResolvedValueOnce({ ok: false, error: "remote unavailable" })
  await maybeUploadToWebDav(true, pkg as never, "plain", messages)
  expect(mockAppendHistory).toHaveBeenLastCalledWith(
    expect.objectContaining({ success: false, errorMessage: "remote unavailable" })
  )

  mockUpload.mockRejectedValueOnce(new Error("acknowledgement lost"))
  await maybeUploadToWebDav(true, pkg as never, "plain", messages)
  expect(mockAppendHistory).toHaveBeenLastCalledWith(
    expect.objectContaining({
      success: false,
      result: { status: "upload-uncertain" },
      errorMessage: "acknowledgement lost",
    })
  )

  mockEncrypt.mockRejectedValueOnce("encryption failed")
  await maybeUploadToWebDav(true, pkg as never, "plain", messages)
  expect(mockAppendHistory).toHaveBeenLastCalledWith(
    expect.objectContaining({ success: false, errorMessage: "encryption failed" })
  )

  mockEncrypt.mockRejectedValueOnce(new Error("cipher unavailable"))
  await maybeUploadToWebDav(true, pkg as never, "plain", messages)
  expect(mockAppendHistory).toHaveBeenLastCalledWith(
    expect.objectContaining({ success: false, errorMessage: "cipher unavailable" })
  )
})

it("runs immediately, repeats on the configured interval, and tears down cleanly", async () => {
  jest.useFakeTimers()
  mockGetSettings.mockResolvedValue({ backupAutoSchedule: { enabled: false } })
  const log = jest.fn()
  const stop = startBackupScheduler({ filesystem: null, messages, intervalMs: 50, log })

  await jest.advanceTimersByTimeAsync(0)
  expect(mockLoadPersistedSyncPassphrase).toHaveBeenCalledTimes(1)

  await jest.advanceTimersByTimeAsync(50)
  expect(mockLoadPersistedSyncPassphrase).toHaveBeenCalledTimes(2)
  expect(mockNotifyRemoteNewer).toHaveBeenCalled()

  stop()
  expect(jest.getTimerCount()).toBe(0)

  mockLoadPersistedSyncPassphrase.mockRejectedValueOnce(new Error("keyring unavailable"))
  const stopAfterError = startBackupScheduler({ filesystem: null, messages, intervalMs: 50, log })
  await jest.advanceTimersByTimeAsync(0)
  expect(log).toHaveBeenCalledWith("warn", "keyring unavailable")
  stopAfterError()

  mockLoadPersistedSyncPassphrase.mockRejectedValueOnce("keyring locked")
  const stopAfterStringError = startBackupScheduler({ filesystem: null, messages, log })
  await jest.advanceTimersByTimeAsync(0)
  expect(log).toHaveBeenCalledWith("warn", "keyring locked")
  stopAfterStringError()
})

it("fans interval backups through the registry, preserves producer/readiness, and keeps local success on remote failure", async () => {
  const { registerBackupDestination } = await import("./destinations/registry")
  mockGetSyncPassphrase.mockReturnValue("sync-passphrase")
  mockEncrypt.mockResolvedValue(
    JSON.stringify({ version: "enc-v1", kdf: {}, ciphertext: "ciphertext" })
  )
  const upload = jest.fn(async () => ({ remoteId: "one", bytes: 42 }))
  const unreadyUpload = jest.fn()
  const failedUpload = jest.fn(async () => {
    throw new Error("quota")
  })
  const disposers = [
    registerBackupDestination(
      { id: "ready", label: "Ready", readiness: async () => ({ state: "ready" }), upload },
      { pluginId: "interval", declarations: [{ id: "ready", label: "Ready" }] }
    ),
    registerBackupDestination(
      {
        id: "locked",
        label: "Locked",
        readiness: async () => ({ state: "needs-auth", reasonKey: "signIn" }),
        upload: unreadyUpload,
      },
      { pluginId: "interval", declarations: [{ id: "locked", label: "Locked" }] }
    ),
    registerBackupDestination(
      {
        id: "failed",
        label: "Failed",
        readiness: async () => ({ state: "ready" }),
        upload: failedUpload,
      },
      { pluginId: "interval", declarations: [{ id: "failed", label: "Failed" }] }
    ),
  ]
  try {
    expect(
      await runScheduledBackupOnce({
        filesystem: {
          writeTextFile: jest.fn(async () => undefined),
          readDirNames: async () => [],
          remove: async () => undefined,
        },
        messages,
      })
    ).toBe(true)
    expect(upload).toHaveBeenCalledTimes(1)
    expect(unreadyUpload).not.toHaveBeenCalled()
    expect(failedUpload).toHaveBeenCalledTimes(1)
    expect(mockUpload).not.toHaveBeenCalled() // disabled built-in interval destination
    expect(mockAppendHistory).toHaveBeenCalledWith(
      expect.objectContaining({ destination: "local", success: true, producer: "interval" })
    )
    const pluginRows = (destination: string) =>
      mockAppendHistory.mock.calls
        .map(([row]) => row as { destination?: string })
        .filter((row) => row.destination === destination)
    expect(pluginRows("plugin:interval/ready")).toEqual([
      expect.objectContaining({
        destination: "plugin:interval/ready",
        success: true,
        producer: "interval",
        result: expect.objectContaining({ status: "success" }),
      }),
    ])
    expect(pluginRows("plugin:interval/locked")).toEqual([
      expect.objectContaining({
        destination: "plugin:interval/locked",
        success: false,
        producer: "interval",
        result: { status: "skipped", reasonKey: "signIn" },
      }),
    ])
    expect(pluginRows("plugin:interval/failed")).toEqual([
      expect.objectContaining({
        destination: "plugin:interval/failed",
        success: false,
        producer: "interval",
        errorMessage: "quota",
        result: { status: "upload-uncertain" },
      }),
    ])
  } finally {
    for (const dispose of disposers) dispose()
  }
})

it("reuses a single built BackupPackageV3 across multiple enabled remote destinations on stream hosts", async () => {
  const { registerBackupDestination } = await import("./destinations/registry")
  mockGetSyncPassphrase.mockReturnValue("sync-passphrase")
  mockHasSyncPassphrase.mockReturnValue(true)
  mockPrune.mockReturnValue([])
  mockEncrypt.mockResolvedValue(
    JSON.stringify({ version: "enc-v1", kdf: {}, ciphertext: "ciphertext" })
  )
  mockBuildStream.mockImplementation(async function* () {
    yield new TextEncoder().encode('{"manifest":{"device":{"id":"dev-1"}}}\n')
  })
  const uploadA = jest.fn(async () => ({ remoteId: "a", bytes: 4 }))
  const uploadB = jest.fn(async () => ({ remoteId: "b", bytes: 4 }))
  const disposers = [
    registerBackupDestination(
      {
        id: "dest-a",
        label: "Dest A",
        readiness: async () => ({ state: "ready" }),
        upload: uploadA,
      },
      { pluginId: "reuse", declarations: [{ id: "dest-a", label: "Dest A" }] }
    ),
    registerBackupDestination(
      {
        id: "dest-b",
        label: "Dest B",
        readiness: async () => ({ state: "ready" }),
        upload: uploadB,
      },
      { pluginId: "reuse", declarations: [{ id: "dest-b", label: "Dest B" }] }
    ),
  ]
  try {
    expect(
      await runScheduledBackupOnce({
        filesystem: {
          writeTextFile: jest.fn(),
          readDirNames: async () => [],
          remove: async () => undefined,
          writeStream: async (_path, source) => {
            let size = 0
            for await (const chunk of source) size += chunk.byteLength
            return size
          },
        },
        messages,
      })
    ).toBe(true)
    expect(uploadA).toHaveBeenCalledTimes(1)
    expect(uploadB).toHaveBeenCalledTimes(1)
    // Built once for Dest A and reused for Dest B instead of scanning Dexie twice.
    expect(mockBuildPackage).toHaveBeenCalledTimes(1)
  } finally {
    for (const dispose of disposers) dispose()
  }
})

it("re-checks live retention settings after writing so stale pre-write schedule cannot prune files (F30)", async () => {
  const remove = jest.fn(async () => undefined)
  const readDirNames = jest.fn(async () => [
    "cognia-backup-2026-01-01-interval-20260101T000000000Z-owner-" + "a".repeat(64) + ".enc.cbk",
    "cognia-backup-2026-01-02-interval-20260102T000000000Z-owner-" + "a".repeat(64) + ".enc.cbk",
  ])
  mockGetSettings.mockResolvedValue({
    backupAutoSchedule: { enabled: true, intervalDays: 1, dirPath: "/old-dir", retainCount: 1 },
  })
  const ran = await runScheduledBackupOnce({
    filesystem: {
      writeTextFile: jest.fn(async () => {
        mockGetSettings.mockResolvedValue({
          backupAutoSchedule: {
            enabled: false,
            intervalDays: 1,
            dirPath: "/new-dir",
            retainCount: 5,
          },
        })
      }),
      readDirNames,
      remove,
    },
    messages,
  })
  expect(ran).toBe(true)
  expect(readDirNames).not.toHaveBeenCalled()
  expect(remove).not.toHaveBeenCalled()
})

it("prunes oldest backups when maxTotalMb is exceeded while always keeping the newest backup", async () => {
  const realPrune = jest.requireActual("./scheduler").pruneScheduledBackups
  mockPrune.mockImplementationOnce((...args: unknown[]) => realPrune(...args))
  let writtenName = ""
  const remove = jest.fn(async () => undefined)
  mockGetSettings.mockResolvedValue({
    backupAutoSchedule: {
      enabled: true,
      intervalDays: 1,
      dirPath: "/dir",
      retainCount: 10,
      maxTotalMb: 3, // written (~9B) + f2 (2MB) <= 3MB; adding f1 (2MB) -> 4MB > 3MB -> remove f1
    },
  })

  let f1 = ""
  let f2 = ""
  const statSize = jest.fn(async () => 2 * 1024 * 1024)
  const ran = await runScheduledBackupOnce({
    filesystem: {
      writeTextFile: jest.fn(async (targetPath: string) => {
        writtenName = targetPath.split("/").pop() ?? ""
      }),
      readDirNames: jest.fn(async () => {
        const ownerSuffix = writtenName.match(/-owner-[a-f0-9]{64}\.enc\.cbk$/)![0]
        f1 = `cognia-backup-2026-01-01-interval-20260101T000000000Z${ownerSuffix}`
        f2 = `cognia-backup-2026-01-02-interval-20260102T000000000Z${ownerSuffix}`
        return [f1, f2, writtenName]
      }),
      remove,
      statSize,
    },
    messages,
  })
  expect(ran).toBe(true)
  expect(statSize).toHaveBeenCalledWith(`/dir/${f1}`)
  expect(statSize).toHaveBeenCalledWith(`/dir/${f2}`)
  expect(mockPrune).toHaveBeenCalledWith(
    expect.arrayContaining([
      expect.objectContaining({ name: `/dir/${f1}`, sizeBytes: 2 * 1024 * 1024 }),
      expect.objectContaining({ name: `/dir/${f2}`, sizeBytes: 2 * 1024 * 1024 }),
    ]),
    10,
    `/dir/${writtenName}`,
    3 * 1024 * 1024
  )
  expect(remove).toHaveBeenCalledTimes(1)
  expect(remove).toHaveBeenCalledWith(`/dir/${f1}`)
  expect(remove).not.toHaveBeenCalledWith(`/dir/${f2}`)
  expect(remove).not.toHaveBeenCalledWith(`/dir/${writtenName}`)
})

it("distinguishes a disabled or not-yet-due interval from a failed write", async () => {
  mockGetSettings.mockResolvedValueOnce({ backupAutoSchedule: { enabled: false } })
  await expect(runScheduledBackupDetailed({ filesystem: null, messages })).resolves.toEqual({
    status: "skipped",
    reason: "disabled",
  })
  mockShouldRun.mockReturnValueOnce(false)
  await expect(runScheduledBackupDetailed({ filesystem: null, messages })).resolves.toEqual({
    status: "skipped",
    reason: "not-due",
  })
  await expect(runScheduledBackupDetailed({ filesystem: null, messages })).resolves.toEqual({
    status: "failed",
    reason: messages.missingDestination,
  })
})

it.each(["disabled", "quota", "directory", "size-limit", "stat", "between-removals", "read-error"])(
  "ends the retention pass after a policy change during %s",
  async (change) => {
    const schedule = {
      enabled: true,
      dirPath: "/old",
      intervalDays: 1,
      retainCount: 1,
      maxTotalMb: 2,
    }
    let current = schedule
    const revoke = () => {
      if (change === "read-error")
        mockGetSettings.mockRejectedValue(new Error("settings unavailable"))
      else if (change === "directory") current = { ...schedule, dirPath: "/new" }
      else if (change === "quota") current = { ...schedule, retainCount: 20 }
      else if (change === "size-limit") current = { ...schedule, maxTotalMb: 200 }
      else current = { ...schedule, enabled: false }
    }
    mockGetSettings.mockImplementation(async () => ({ backupAutoSchedule: current }))
    mockPrune.mockImplementation(jest.requireActual("./scheduler").pruneScheduledBackups)
    const remove = jest.fn(async () => {
      if (change === "between-removals") revoke()
    })
    const outcome = await runScheduledBackupDetailed({
      messages,
      filesystem: {
        writeTextFile: async () => {},
        readDirNames: async () => {
          if (change !== "stat" && change !== "between-removals") revoke()
          return [1, 2, 3].map((day) => intervalFileName(new Date(Date.UTC(2026, 0, day))))
        },
        statSize: async () => {
          if (change === "stat") revoke()
          return 1
        },
        remove,
      },
    })
    expect(outcome.status).toBe("completed")
    expect(remove).toHaveBeenCalledTimes(change === "between-removals" ? 1 : 0)
  }
)

it.each([
  "disabled-at-write",
  "disabled-at-readiness",
  "disabled-after-first",
  "local-receipt",
  "remote-receipt",
] as const)("isolates interval backup destinations on %s", async (mode) => {
  const { registerBackupDestination } = await import("./destinations/registry")
  let enabled = true
  mockGetSettings.mockImplementation(async () => ({
    backupAutoSchedule: { enabled, dirPath: "/old", intervalDays: 1, retainCount: 1 },
  }))
  mockGetSyncPassphrase.mockReturnValue("fixture")
  mockEncrypt.mockResolvedValue(
    JSON.stringify({ version: "enc-v1", kdf: {}, ciphertext: "sample" })
  )
  const missingReceipt =
    mode === "local-receipt"
      ? "local"
      : mode === "remote-receipt"
        ? "plugin:interval/alpha"
        : undefined
  mockAppendHistory.mockImplementation(async (row) => {
    if (missingReceipt && (row as { destination?: string }).destination === missingReceipt)
      throw new Error("storage")
  })
  const uploads: string[] = []
  const disposers = ["alpha", "beta"].map((id) =>
    registerBackupDestination(
      {
        id,
        label: id,
        readiness: async () => {
          if (mode === "disabled-at-readiness") enabled = false
          return { state: "ready" }
        },
        upload: async () => {
          uploads.push(id)
          if (mode === "disabled-after-first") enabled = false
          return { remoteId: id, bytes: 42 }
        },
      },
      { pluginId: "interval", declarations: [{ id, label: id }] }
    )
  )
  try {
    const result = await runScheduledBackupDetailed({
      messages,
      filesystem: {
        writeTextFile: async () => {
          if (mode === "disabled-at-write") enabled = false
        },
        readDirNames: async () => [],
        remove: async () => {},
      },
    })
    expect(uploads).toEqual(
      missingReceipt ? ["alpha", "beta"] : mode === "disabled-after-first" ? ["alpha"] : []
    )
    expect(result.status).toBe("completed")
    if (missingReceipt) {
      expect(result).toMatchObject({ unrecorded: [missingReceipt] })
      expect(mockAppendHistory).not.toHaveBeenCalledWith(
        expect.objectContaining({ success: false })
      )
      expect(mockAppendHistory).toHaveBeenCalledWith(
        expect.objectContaining({ destination: "plugin:interval/beta", success: true })
      )
    }
  } finally {
    mockAppendHistory.mockResolvedValue(undefined)
    for (const dispose of disposers) dispose()
  }
})

it("keeps a confirmed plugin upload when the interval is disabled during retention", async () => {
  const { registerBackupDestination } = await import("./destinations/registry")
  let enabled = true
  mockGetSettings.mockImplementation(async () => ({
    backupAutoSchedule: { enabled, dirPath: "/data", intervalDays: 1, retainCount: 1 },
  }))
  mockGetSyncPassphrase.mockReturnValue("fixture")
  mockEncrypt.mockResolvedValue(
    JSON.stringify({ version: "enc-v1", kdf: {}, ciphertext: "sample" })
  )
  const destination = "plugin:interval/library"
  mockListHistory.mockResolvedValueOnce([{ destination, result: { remoteId: "old" } }])
  const remove = jest.fn(async () => {})
  const list = jest.fn(async () => {
    enabled = false
    return [{ remoteId: "old", label: "Old", createdAt: "2026-05-02T12:00:00.000Z", bytes: 10 }]
  })
  const dispose = registerBackupDestination(
    {
      id: "library",
      label: "Library",
      readiness: async () => ({ state: "ready" }),
      upload: async () => ({ remoteId: "new", bytes: 10 }),
      list,
      delete: remove,
    },
    { pluginId: "interval", declarations: [{ id: "library", label: "Library" }] }
  )
  try {
    const result = await runScheduledBackupDetailed({
      messages,
      filesystem: {
        writeTextFile: async () => {},
        readDirNames: async () => [],
        remove: async () => {},
      },
    })
    expect(result.status).toBe("completed")
    expect(list).toHaveBeenCalledTimes(1)
    expect(remove).not.toHaveBeenCalled()
    expect(mockAppendHistory).toHaveBeenCalledWith(
      expect.objectContaining({ destination, success: true })
    )
  } finally {
    dispose()
  }
})

it.each(["stop", "account", "overlap"])(
  "does not admit a stale interval after key loading on %s",
  async (mode) => {
    jest.useFakeTimers()
    let resolve!: (value: boolean) => void
    mockLoadPersistedSyncPassphrase.mockReturnValueOnce(
      new Promise<boolean>((done) => {
        resolve = done
      })
    )
    const writeTextFile = jest.fn(async () => {})
    const stop = startBackupScheduler({
      messages,
      intervalMs: 50,
      filesystem: { writeTextFile, readDirNames: async () => [], remove: async () => {} },
    })
    try {
      if (mode === "stop") stop()
      else if (mode === "account") mockDatabase = { name: "account-b" }
      else await jest.advanceTimersByTimeAsync(150)
      resolve(false)
      await jest.advanceTimersByTimeAsync(0)
      expect(mockLoadPersistedSyncPassphrase).toHaveBeenCalledTimes(1)
      expect(writeTextFile).toHaveBeenCalledTimes(mode === "overlap" ? 1 : 0)
      expect(mockNotifyRemoteNewer).toHaveBeenCalledTimes(mode === "overlap" ? 1 : 0)
      if (mode === "account") {
        await jest.advanceTimersByTimeAsync(50)
        expect(writeTextFile).toHaveBeenCalledTimes(1)
      }
    } finally {
      stop()
      jest.useRealTimers()
    }
  }
)

it("stops a pending local write when the interval producer is stopped", async () => {
  jest.useFakeTimers()
  let finish!: (value: unknown) => void
  mockBuildPackage.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve
    })
  )
  const writeTextFile = jest.fn(async () => {})
  const stop = startBackupScheduler({
    messages,
    filesystem: { writeTextFile, readDirNames: async () => [], remove: async () => {} },
  })
  try {
    await jest.advanceTimersByTimeAsync(0)
    expect(mockBuildPackage).toHaveBeenCalledTimes(1)
    stop()
    finish(pkg)
    await jest.advanceTimersByTimeAsync(0)
    expect(writeTextFile).not.toHaveBeenCalled()
    expect(mockAppendHistory).not.toHaveBeenCalled()
  } finally {
    stop()
    jest.useRealTimers()
  }
})

it("does not apply an old interval to a new WebDAV target chosen during the local write", async () => {
  let remoteDir = "/original"
  mockGetSettings.mockImplementation(async () => ({
    backupAutoSchedule: { enabled: true, dirPath: "/old", intervalDays: 1, retainCount: 1 },
    webdavSync: { enabled: true, remoteDir },
  }))
  mockGetSyncPassphrase.mockReturnValue("fixture")
  const outcome = await runScheduledBackupDetailed({
    messages,
    filesystem: {
      writeTextFile: async () => {
        remoteDir = "/replacement"
      },
      readDirNames: async () => [],
      remove: async () => {},
    },
  })
  expect(outcome.status).toBe("completed")
  expect(mockUpload).not.toHaveBeenCalled()
  expect(mockAppendHistory).toHaveBeenCalledTimes(1)
})

it.each(["key", "encoding", "stream"])(
  "withdraws an old directory before publication during %s",
  async (phase) => {
    let dirPath = "/old"
    mockGetSettings.mockImplementation(async () => ({
      backupAutoSchedule: { enabled: true, dirPath, intervalDays: 1, retainCount: 2 },
    }))
    mockGetAutoKey.mockImplementationOnce(async () => {
      if (phase === "key") dirPath = "/replacement"
      return "test"
    })
    mockEncrypt.mockImplementationOnce(async () => {
      if (phase === "encoding") dirPath = "/replacement"
      return "encrypted"
    })
    const writeTextFile = jest.fn()
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "backup-interval-stream-"))
    if (phase === "stream") dirPath = directory
    mockBuildStream.mockImplementationOnce(async function* () {
      yield new TextEncoder().encode('{"manifest":{}}\n')
      dirPath = "/replacement"
    })
    try {
      const outcome = await runScheduledBackupDetailed({
        messages,
        filesystem:
          phase === "stream"
            ? createNodeBackupFilesystem("test")
            : { writeTextFile, readDirNames: async () => [], remove: async () => {} },
      })
      expect(writeTextFile).not.toHaveBeenCalled()
      expect(await fs.readdir(directory)).toEqual([])
      expect(mockAppendHistory).not.toHaveBeenCalled()
      expect(outcome.status).toBe("skipped")
    } finally {
      mockBuildStream.mockReset()
      mockEncrypt.mockReset()
      await fs.rm(directory, { recursive: true, force: true })
    }
  }
)
it("does not stamp a replaced WebDAV profile after uploading its predecessor", async () => {
  let remoteDir = "/old"
  mockGetSettings.mockImplementation(async () => ({
    backupAutoSchedule: { enabled: true, dirPath: "/test", intervalDays: 1, retainCount: 2 },
    webdavSync: { enabled: true, remoteDir },
  }))
  mockGetSyncPassphrase.mockReturnValue("test")
  mockUpload.mockImplementationOnce(async () => {
    remoteDir = "/replacement"
    return { ok: true, remotePath: "/old/test", etag: "predecessor" }
  })
  await runScheduledBackupDetailed({
    messages,
    filesystem: {
      writeTextFile: async () => {},
      readDirNames: async () => [],
      remove: async () => {},
    },
  })
  expect(mockUpload).toHaveBeenCalled()
  expect(mockSaveSettings).not.toHaveBeenCalledWith(
    expect.objectContaining({ webdavSync: expect.anything() })
  )
  expect(mockAppendHistory).toHaveBeenCalledWith(
    expect.objectContaining({ success: true, destination: "webdav" })
  )
})
it("reports a committed interval with missing history to the automatic loop", async () => {
  jest.useFakeTimers()
  mockAppendHistory.mockRejectedValueOnce(new Error("quota"))
  const log = jest.fn()
  const stop = startBackupScheduler({
    messages,
    log,
    filesystem: {
      writeTextFile: async () => {},
      readDirNames: async () => [],
      remove: async () => {},
    },
  })
  try {
    await jest.advanceTimersByTimeAsync(0)
    expect(mockAppendHistory).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith("warn", "backup_receipt_unrecorded")
    expect(mockNotifyRemoteNewer).toHaveBeenCalledTimes(1)
  } finally {
    stop()
    jest.useRealTimers()
  }
})

it.each([0, -1, 0.5])(
  "T038 retains the new local file and old backups for invalid retainCount %p",
  async (retainCount) => {
    const now = new Date("2026-08-16T03:00:00Z")
    const old = intervalFileName(new Date("2026-08-15T03:00:00Z"))
    const current = intervalFileName(now)
    mockGetSettings.mockResolvedValue({
      backupAutoSchedule: { enabled: true, intervalDays: 1, dirPath: "/srv/backups", retainCount },
    })
    mockPrune.mockImplementation((...args) =>
      jest.requireActual("./scheduler").pruneScheduledBackups(...args)
    )
    const filesystem = {
      writeTextFile: jest.fn(async () => undefined),
      readDirNames: jest.fn(async () => [old, current]),
      remove: jest.fn(async () => undefined),
    }
    const result = await runScheduledBackupDetailed({ filesystem, messages, now: () => now })
    expect(result.status).toBe("completed")
    expect(filesystem.writeTextFile).toHaveBeenCalledWith("/srv/backups/" + current, "encrypted")
    expect(filesystem.remove).not.toHaveBeenCalled()
  }
)
