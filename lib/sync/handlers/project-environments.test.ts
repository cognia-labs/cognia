/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import type { Transport } from "@/lib/tauri/transport-types"

import { syncProjectEnvironments } from "./project-environments"

const row = (id: string, overrides: object = {}) => ({
  id,
  projectId: "app",
  name: id,
  isEnabled: true,
  setupScript: { default: "" },
  actions: [],
  variables: {},
  keyringReferences: [],
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
})
const run = (id: string, environmentId: string) => ({
  id,
  environmentId,
  projectId: "app",
  status: "succeeded",
  scope: "local",
  executionRoot: "/repo",
  hostKey: "local",
  startedAt: 1,
})
const answer = (delta: object) =>
  ({
    call: jest.fn(async () => ({ rows: [], deleted_ids: [], next_since: 9, ...delta })),
    subscribe: jest.fn(() => () => {}),
  }) as unknown as Transport

const ids = async () => (await getDb().projectEnvironments.toCollection().primaryKeys()).sort()

beforeEach(async () => {
  __resetDbForTesting()
  const db = getDb()
  await Promise.all([db.projectEnvironments.clear(), db.projectEnvironmentRuns.clear()])
})

it("takes the Host's environments over and drops what this device once made itself", async () => {
  await getDb().projectEnvironments.put(row("made-here") as never)
  await getDb().projectEnvironmentRuns.put(run("r", "made-here") as never)
  await expect(
    syncProjectEnvironments(answer({ rows: [row("theirs")] }), { since: 0 })
  ).resolves.toMatchObject({ ok: true })
  expect(await ids()).toEqual(["theirs"])
  expect(await getDb().projectEnvironmentRuns.count()).toBe(0)
})

it("removes a deleted one with its runs, and nothing else", async () => {
  await syncProjectEnvironments(answer({ rows: [row("a"), row("b")] }), { since: 0 })
  await getDb().projectEnvironmentRuns.bulkPut([run("ra", "a"), run("rb", "b")] as never)
  await syncProjectEnvironments(answer({ deleted_ids: ["a"] }), { since: 9 })
  expect(await ids()).toEqual(["b"])
  expect(await getDb().projectEnvironmentRuns.toCollection().primaryKeys()).toEqual(["rb"])
})

it("keeps everything when the pull fails", async () => {
  await getDb().projectEnvironments.put(row("made-here") as never)
  const offline = { call: jest.fn().mockRejectedValue(new Error("offline")) } as never
  await expect(syncProjectEnvironments(offline, { since: 0 })).resolves.toMatchObject({ ok: false })
  expect(await ids()).toEqual(["made-here"])
})
