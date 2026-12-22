/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"

import Dexie from "dexie"
import { pluginDatabaseName } from "./plugin-database-name"

import { accountDatabaseName } from "@/lib/runtime/account-database-name"
import {
  AccountContentCipher,
  __resetAccountContentCipherForTesting,
  activateAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import { CogniaDB } from "@/lib/db/schema"
import { SESSION_LIST_READY_VERSION } from "@/lib/db/session-list"
import {
  TARGET_MIGRATION_JOURNAL_DB_NAME,
  TargetDatabaseMigrationJournal,
  markTargetDatabaseMigrationCompleted,
  migrateAccountDatabaseToTarget,
} from "./target-database-migration"
import { encryptedRuntimeTargetDatabaseName } from "./target-registry"

const accountId = "acct_target_migration"
const targetId = "web-standalone"
const sourceName = accountDatabaseName(accountId)
const targetName = encryptedRuntimeTargetDatabaseName(accountId, targetId)

beforeEach(async () => {
  __resetAccountContentCipherForTesting()
  await Promise.all([
    Dexie.delete(sourceName),
    Dexie.delete(targetName),
    Dexie.delete(TARGET_MIGRATION_JOURNAL_DB_NAME),
  ])
})

afterAll(async () => {
  __resetAccountContentCipherForTesting()
  await Promise.all([
    Dexie.delete(sourceName),
    Dexie.delete(targetName),
    Dexie.delete(TARGET_MIGRATION_JOURNAL_DB_NAME),
  ])
})

it("copies and verifies source rows before reporting the migration as verified", async () => {
  const source = new Dexie(sourceName)
  source.version(1).stores({ sessions: "&id, createdAt, updatedAt" })
  await source.open()
  await source.table("sessions").put({
    id: "session-1",
    title: "Keep me",
    kind: "direct",
    createdAt: 1,
    updatedAt: 2,
  } as never)
  source.close()

  activateAccountContentCipher(await AccountContentCipher.createForTesting(accountId, targetName))

  const result = await migrateAccountDatabaseToTarget({ accountId, targetId })

  expect(result.stage).toBe("verified")
  expect(result.tables.find((table) => table.name === "sessions")).toMatchObject({
    sourceCount: 1,
    verifiedCount: 1,
  })
  const target = new CogniaDB(targetName)
  await target.open()
  await expect(target.sessions.get("session-1")).resolves.toMatchObject({
    title: "Keep me",
  })
  target.close()

  const rawTarget = new Dexie(targetName)
  await rawTarget.open()
  const rawRow = await rawTarget.table("sessions").get("session-1")
  expect(rawRow.title).toBeUndefined()
  expect(JSON.stringify(rawRow)).not.toContain("Keep me")
  expect(rawRow.__cogniaEncryptedContent).toBeDefined()
  rawTarget.close()
})

it("records completion separately so activation can happen between verify and commit", async () => {
  activateAccountContentCipher(await AccountContentCipher.createForTesting(accountId, targetName))
  await migrateAccountDatabaseToTarget({ accountId, targetId })

  await markTargetDatabaseMigrationCompleted(accountId, targetId, 99)

  const journal = new TargetDatabaseMigrationJournal()
  await expect(journal.get(accountId, targetId)).resolves.toMatchObject({
    stage: "completed",
    updatedAt: 99,
  })
  journal.close()
})

it("returns the compound journal primary key without misrepresenting it as a string", async () => {
  const journal = new TargetDatabaseMigrationJournal()
  const key: [string, string] = await journal.put({
    accountId,
    targetId,
    sourceDbName: sourceName,
    targetDbName: targetName,
    stage: "copying",
    tables: [],
    updatedAt: 10,
  })

  expect(key).toEqual([accountId, targetId])
  journal.close()
})

it("leaves a failed journal instead of claiming success", async () => {
  await expect(
    migrateAccountDatabaseToTarget({ accountId, targetId, batchSize: 0 })
  ).rejects.toThrow(/batch size/i)

  const journal = new TargetDatabaseMigrationJournal()
  await expect(journal.get(accountId, targetId)).resolves.toMatchObject({
    stage: "failed",
    error: expect.stringMatching(/batch size/i),
  })
  journal.close()
})

it("rebuilds the target session list while excluding stale source projection state", async () => {
  const source = new Dexie(sourceName)
  source.version(1).stores({ sessions: "id", sessionList: "id", storageLayout: "id" })
  await source.table("sessions").put({ id: "s", title: "Current", projectId: "p", updatedAt: 4 })
  await source.table("sessionList").bulkPut([{ id: "s", title: "Stale" }, { id: "orphan" }])
  await source.table("storageLayout").bulkPut([
    { id: "singleton", layout: "single-database", schemaVersion: 240 },
    { id: "session-list-v241", version: 1 },
  ])
  source.close()
  activateAccountContentCipher(await AccountContentCipher.createForTesting(accountId, targetName))
  const result = await migrateAccountDatabaseToTarget({ accountId, targetId, batchSize: 1 })
  expect(result.tables.some((table) => table.name === "sessionList")).toBe(false)
  expect(result.tables.find((table) => table.name === "storageLayout")).toMatchObject({
    sourceCount: 1,
    verifiedCount: 1,
  })
  const target = new CogniaDB(targetName)
  try {
    await target.open()
    expect(await target.sessionList.toArray()).toEqual([
      { id: "s", title: "Current", projectId: "p", updatedAt: 4, workspaceKey: "p" },
    ])
    expect(await target.table("storageLayout").get("session-list-v241")).toEqual({
      id: "session-list-v241",
      version: SESSION_LIST_READY_VERSION,
    })
    expect(await target.table("storageLayout").get("singleton")).toMatchObject({
      layout: "single-database",
    })
  } finally {
    target.close()
  }
})

it("migrates legacy plaintext <pluginId>:<table> stores, outbound keys, and ADR-0258 snapshots into encrypted per-plugin sibling DBs", async () => {
  const source = new Dexie(sourceName)
  source.version(1).stores({
    storageLayout: "id",
    pluginDexieMeta: "&pluginId, appliedAt",
    pluginDataSnapshots: "&id, pluginId",
    pluginDataSnapshotRows: "[snapshotId+table+chunk], snapshotId",
    "sre-agent:incidents": "&id, status",
    "sre-agent:kv": "",
  })
  await source.table("pluginDexieMeta").put({
    pluginId: "sre-agent",
    tableNames: ["sre-agent:incidents", "sre-agent:kv"],
    dexieVersion: 1,
    appliedMigrationVersion: 2,
    appliedAt: 100,
  })
  await source.table("sre-agent:incidents").put({
    id: "inc-42",
    status: "open",
    summary: "db failover drill",
  })
  await source.table("sre-agent:kv").put({ secret: "outbound-val" }, "out-key-1")
  await source.table("pluginDataSnapshots").put({
    id: "snap-plain-1",
    pluginId: "sre-agent",
    kind: "captured",
    dataVersion: 1,
    migratedTo: 2,
    createdAt: 50,
    tables: [
      {
        name: "sre-agent:incidents",
        schema: "&id, status",
        outboundKeys: false,
        rows: 1,
        chunks: 1,
      },
    ],
    rows: 1,
    bytes: 64,
  })
  await source.table("pluginDataSnapshotRows").put({
    snapshotId: "snap-plain-1",
    table: "sre-agent:incidents",
    chunk: 0,
    values: [{ id: "inc-42", status: "open", summary: "old snapshot summary" }],
  })
  source.close()

  activateAccountContentCipher(await AccountContentCipher.createForTesting(accountId, targetName))
  const siblingName = pluginDatabaseName(targetName, "sre-agent")
  try {
    const result = await migrateAccountDatabaseToTarget({ accountId, targetId })
    expect(result.stage).toBe("verified")
    expect(result.tables.find((t) => t.name === "sre-agent:incidents")).toMatchObject({
      sourceCount: 1,
      verifiedCount: 1,
    })
    expect(result.tables.find((t) => t.name === "sre-agent:kv")).toMatchObject({
      sourceCount: 1,
      verifiedCount: 1,
    })

    // Verify encrypted bytes & migrated snapshots live inside the sibling DB (not stranded in CogniaDB).
    const probe = new Dexie(siblingName)
    await probe.open()
    const rawRow = (await probe.table("sre-agent:incidents").get("inc-42")) as Record<
      string,
      unknown
    >
    expect(rawRow.__cogniaEncryptedContent).toBeDefined()
    expect(JSON.stringify(rawRow)).not.toContain("db failover drill")
    const rawKv = (await probe.table("sre-agent:kv").get("out-key-1")) as Record<string, unknown>
    expect(rawKv.__cogniaEncryptedContent).toBeDefined()
    expect(await probe.table("pluginDataSnapshots").count()).toBe(1)
    expect(await probe.table("pluginDataSnapshotRows").count()).toBe(1)
    probe.close()

    const target = new CogniaDB(targetName)
    await target.open()
    expect(await target.pluginDataSnapshots.where("pluginId").equals("sre-agent").count()).toBe(0)
    target.close()
  } finally {
    await Dexie.delete(siblingName)
  }
})
