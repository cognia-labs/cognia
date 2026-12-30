import "fake-indexeddb/auto"
import Dexie from "dexie"

import {
  AccountContentCipher,
  activateAccountContentCipher,
  __resetAccountContentCipherForTesting,
} from "@/lib/accounts/content-cipher"
import { createEncryptedContentMiddleware } from "./encrypted-content-middleware"
import { CogniaDB, CURRENT_SCHEMA } from "./schema"

const NAME = "cognia-account-environment-ownership-test"

type Row = Record<string, unknown>

/** The database as the version before the upgrade left it. */
async function stored(tables: Record<string, Row[]>): Promise<void> {
  const { projectEnvironmentRuns: _added, ...before } = CURRENT_SCHEMA
  const old = new Dexie(NAME)
  old.use(createEncryptedContentMiddleware(NAME))
  old.version(297).stores(before)
  await old.transaction("rw", Object.keys(tables), async () => {
    for (const [table, rows] of Object.entries(tables)) await old.table(table).bulkPut(rows)
  })
  old.close()
}

async function upgraded<T>(read: (db: CogniaDB) => Promise<T>): Promise<T> {
  const db = new CogniaDB(NAME)
  try {
    await db.open()
    return await read(db)
  } finally {
    db.close()
  }
}

/** What lies on disk, without the account's key. */
async function onDisk(table: string): Promise<string> {
  const raw = new Dexie(NAME)
  await raw.open()
  const rows = await raw.table(table).toArray()
  raw.close()
  return JSON.stringify(rows)
}

const environment = (row: Row): Row => ({
  projectId: "p",
  name: String(row.id),
  isEnabled: true,
  createdAt: 1,
  updatedAt: 1,
  ...row,
})
const inContainer = { source: { kind: "auto" }, updatedAt: 1 }
/** The same once every later step has run (`run-target-upgrade.ts`). */
const autoTarget = { ...inContainer, target: { kind: "auto" } }

beforeEach(async () => {
  await Dexie.delete(NAME)
  activateAccountContentCipher(
    await AccountContentCipher.createForTesting("environment-ownership", NAME)
  )
})

afterEach(async () => {
  await Dexie.delete(NAME)
  __resetAccountContentCipherForTesting()
})

it("gives every definition a revision and all its parts", async () => {
  await stored({
    projectEnvironments: [
      environment({ id: "legacy", isEnabled: undefined }),
      environment({
        id: "off",
        isEnabled: false,
        runtime: { ...inContainer, browserSidecar: true },
      }),
    ],
    projectEnvironmentVersions: [
      {
        id: "v",
        environmentId: "off",
        version: 1,
        runtime: { ...inContainer, browserSidecar: false },
      },
      { id: "w", environmentId: "off", version: 2 },
    ],
  })
  const { rows, versions } = await upgraded(async (db) => ({
    rows: await db.projectEnvironments.toArray(),
    versions: await db.projectEnvironmentVersions.toArray(),
  }))
  expect(rows).toEqual([
    {
      ...environment({ id: "legacy" }),
      setupScript: { default: "" },
      actions: [],
      variables: {},
      keyringReferences: [],
      revision: 1,
    },
    expect.objectContaining({ id: "off", isEnabled: false, runtime: autoTarget }),
  ])
  expect(versions).toEqual([
    { id: "v", environmentId: "off", version: 1, runtime: autoTarget },
    { id: "w", environmentId: "off", version: 2 },
  ])
})

it("moves each attempt into a row of its own, with how it ended", async () => {
  const attempt = { attemptId: "a", scope: "local", executionRoot: "/r", startedAt: 10 }
  await stored({
    projectEnvironments: [
      environment({
        id: "e",
        lastInitialization: { ...attempt, status: "running" },
        initializationHistory: [
          { status: "failed", scope: "local", executionRoot: "/r", startedAt: 5 },
          { ...attempt, status: "running" },
          { ...attempt, status: "succeeded", completedAt: 12 },
        ],
      }),
    ],
  })
  const { row, runs } = await upgraded(async (db) => ({
    row: await db.projectEnvironments.get("e"),
    runs: await db.projectEnvironmentRuns.toArray(),
  }))
  expect(row).not.toHaveProperty("lastInitialization")
  expect(row).not.toHaveProperty("initializationHistory")
  const common = { environmentId: "e", projectId: "p", scope: "local", executionRoot: "/r" }
  expect(runs.sort((a, b) => a.startedAt - b.startedAt)).toEqual([
    { ...common, id: "e:5", status: "failed", startedAt: 5 },
    { ...common, id: "a", status: "succeeded", startedAt: 10, completedAt: 12 },
  ])
})

it("writes down the default that a project worked with", async () => {
  const project = (id: string, defaultEnvironmentId?: string) => ({
    id,
    name: id,
    ...(defaultEnvironmentId ? { defaultEnvironmentId } : {}),
  })
  await stored({
    projects: [
      project("keeps", "keeps-a"),
      project("picked-newest"),
      project("ran-without"),
      project("switched-off", "switched-off-a"),
      project("gone", "deleted"),
    ],
    projectEnvironments: [
      environment({ id: "keeps-a", projectId: "keeps" }),
      environment({ id: "keeps-b", projectId: "keeps", updatedAt: 9, runtime: inContainer }),
      environment({ id: "old", projectId: "picked-newest", runtime: inContainer }),
      environment({ id: "new", projectId: "picked-newest", updatedAt: 5, runtime: inContainer }),
      environment({ id: "plain", projectId: "ran-without", updatedAt: 5 }),
      environment({ id: "container", projectId: "ran-without", runtime: inContainer }),
      environment({ id: "switched-off-a", projectId: "switched-off", isEnabled: false }),
      environment({ id: "switched-off-b", projectId: "switched-off", runtime: inContainer }),
      environment({ id: "gone-a", projectId: "gone", runtime: inContainer }),
    ],
  })
  const defaults = await upgraded(async (db) =>
    Object.fromEntries(
      (await db.projects.toArray()).map((row) => [row.id, row.defaultEnvironmentId])
    )
  )
  expect(defaults).toEqual({
    keeps: "keeps-a",
    "picked-newest": "new",
    "ran-without": undefined,
    "switched-off": undefined,
    gone: "gone-a",
  })
})

it("turns the stored ids of conversations and tasks into choices, also in an encrypted database", async () => {
  const contexts: Record<string, Row> = {
    named: { location: "local", environmentId: "e", execution: { mode: "a", environmentId: "e" } },
    inner: { location: "local", execution: { environmentId: "e" } },
    empty: { location: "local", environmentId: "" },
    none: { location: "local", environmentId: "__none__" },
    follows: { location: "local" },
  }
  const session = (id: string) => ({ id, title: `Private ${id}`, updatedAt: 1 })
  await stored({
    sessions: [
      ...Object.entries(contexts).map(([id, executionContext]) => ({
        ...session(id),
        executionContext,
      })),
      session("without"),
    ],
    scheduledTasks: Object.entries(contexts).map(([id, executionContext]) => ({
      id,
      name: id,
      payload: { prompt: "Private", executionContext },
    })),
  })
  const { sessions, tasks } = await upgraded(async (db) => ({
    sessions: await db.sessions.toArray(),
    tasks: await db.scheduledTasks.toArray(),
  }))
  const chosen = { kind: "environment", environmentId: "e" }
  const expected = {
    named: { location: "local", execution: { mode: "a" }, environment: chosen },
    inner: { location: "local", execution: {}, environment: chosen },
    empty: { location: "local", environment: { kind: "none" } },
    none: { location: "local", environment: { kind: "none" } },
    follows: { location: "local" },
  }
  const contextOf = (rows: Array<{ id: string }>, read: (row: never) => unknown) =>
    Object.fromEntries(rows.map((row) => [row.id, read(row as never)]))
  expect(contextOf(sessions, (row: Row) => row.executionContext)).toEqual({
    ...expected,
    without: undefined,
  })
  expect(sessions.map((row) => row.title)).toContain("Private named")
  expect(await onDisk("sessions")).not.toContain("Private")
  expect(contextOf(tasks, (row: { payload: Row }) => row.payload.executionContext)).toEqual(
    expected
  )
})

it("T005 T041 upgrades the serialized scheduled task payload without losing accepted work", async () => {
  const pendingStarts = JSON.stringify([{ id: "queued", runRevision: "v1" }])
  const recentRunReceipts = JSON.stringify([{ id: "completed", status: "completed" }])
  const task = {
    id: "a",
    name: "scheduled",
    status: "paused",
    definitionRevision: "definition",
    pendingStarts,
    recentRunReceipts,
  }
  const prompt = "Private scheduled input"
  const payload = (executionContext: Row) => JSON.stringify({ prompt, executionContext })
  const queued = {
    id: "queued",
    taskId: task.id,
    status: "pending",
    dispatch: "queued",
    runRevision: "v1",
  }
  const completed = {
    id: "completed",
    taskId: task.id,
    status: "completed",
    scheduledFor: "2026-01-02T12:00:00.000Z",
  }
  await stored({
    scheduledTasks: [
      {
        ...task,
        payload: payload({ projectId: "p", execution: { environmentId: "chosen", mode: "local" } }),
      },
      { id: "b", payload: payload({ projectId: "p", environmentId: "__none__" }) },
    ],
    scheduledTaskRuns: [queued, completed],
  })
  await upgraded(async (db) => {
    const [a, b] = await db.scheduledTasks.bulkGet(["a", "b"])
    expect(a).toMatchObject(task)
    expect(
      await db.scheduledTaskRuns.where("[taskId+status]").equals([task.id, "pending"]).toArray()
    ).toEqual([queued])
    expect(
      await db.scheduledTaskRuns
        .where("[taskId+scheduledFor]")
        .equals([task.id, completed.scheduledFor])
        .toArray()
    ).toEqual([completed])
    expect(JSON.parse(a!.payload!)).toEqual({
      prompt,
      executionContext: {
        projectId: "p",
        execution: { mode: "local" },
        environment: { kind: "environment", environmentId: "chosen" },
      },
    })
    expect(JSON.parse(b!.payload!)).toEqual({
      prompt,
      executionContext: { projectId: "p", environment: { kind: "none" } },
    })
  })
  expect(await onDisk("scheduledTasks")).not.toContain(prompt)
})

it("T005 preserves unrelated and unreadable payloads while migrating another scheduled task", async () => {
  const untouched = [
    { id: "unreadable", payload: "{" },
    { id: "missing" },
    { id: "other", payload: '{ "value": true }' },
  ]
  await stored({
    scheduledTasks: [
      ...untouched,
      {
        id: "selected",
        payload: JSON.stringify({ executionContext: { environmentId: "selected" } }),
      },
    ],
  })
  await upgraded(async (db) => {
    expect(await db.scheduledTasks.bulkGet(untouched.map(({ id }) => id))).toEqual(untouched)
    const selected = await db.scheduledTasks.get("selected")
    expect(JSON.parse(selected!.payload!)).toMatchObject({
      executionContext: { environment: { kind: "environment", environmentId: "selected" } },
    })
  })
})

it("reaches every page of a large table", async () => {
  await stored({
    sessions: Array.from({ length: 1_050 }, (_, index) => ({
      id: `s${String(index).padStart(4, "0")}`,
      title: "t",
      updatedAt: 1,
      executionContext: { location: "local", environmentId: "e" },
    })),
  })
  const left = await upgraded((db) =>
    db.sessions.filter((row) => row.executionContext?.environment?.kind !== "environment").count()
  )
  expect(left).toBe(0)
})
