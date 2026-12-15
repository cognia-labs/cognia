import assert from "node:assert/strict"
import test from "node:test"

import {
  analyzeDbTestSource,
  auditResultPasses,
  filterExistingTestFiles,
  parseArgs,
} from "./audit-db-fixtures.mjs"

test("ignores tracked test paths that were deleted from the working tree", () => {
  const existing = new Set(["lib/present.test.ts"])

  assert.deepEqual(
    filterExistingTestFiles(["lib/deleted.test.ts", "lib/present.test.ts"], (file) =>
      existing.has(file)
    ),
    ["lib/present.test.ts"]
  )
})

test("parseArgs validates audit modes", () => {
  assert.deepEqual(parseArgs([]), { listCandidates: false, strict: false })
  assert.deepEqual(parseArgs(["--strict"]), { listCandidates: false, strict: true })
  assert.deepEqual(parseArgs(["--list-candidates"]), { listCandidates: true, strict: false })
  assert.throws(() => parseArgs(["--list-candidates", "--strict"]), /cannot be combined/)
  assert.throws(() => parseArgs(["--unknown"]), /unknown option/i)
})

test("recognizes the legacy per-test database recreation hook", () => {
  const result = analyzeDbTestSource(`
    beforeEach(async () => {
      await getDb().delete()
      __resetDbForTesting()
      getDb()
      await whenSeeded()
    })
  `)

  assert.equal(result.hasLegacyReset, true)
  assert.equal(result.usesFastFixture, false)
  assert.deepEqual(result.forbiddenReasons, [])
})

test("finds unseeded, nested and named reset hooks regardless of the hook length", () => {
  for (const source of [
    "describe('nested', () => { beforeEach(async () => { await getDb().delete() }) })",
    "async function reset() { await getDb().delete() } beforeEach(reset)",
    "const reset = async () => getDb().delete(); beforeEach(async () => { await reset() })",
    "beforeEach(async () => { const db = getDb(); await db.delete(); await db.open() })",
    `beforeEach(async () => { /* ${"x".repeat(3000)} */ await getDb().delete() })`,
    "beforeEach(async () => { await getDb()\n.delete() })",
  ]) {
    assert.equal(analyzeDbTestSource(source).hasLegacyReset, true, source.slice(0, 90))
  }
})

test("keeps deletes in test bodies, teardown and unrelated databases out of the reset count", () => {
  const result = analyzeDbTestSource(`
    beforeEach(() => otherDb.delete())
    // beforeEach(() => getDb().delete())
    it("resets", async () => { await getDb().delete(); __resetDbForTesting(); await whenSeeded() })
    afterEach(async () => getDb().delete())
  `)
  assert.equal(result.hasLegacyReset, false)
})

test("reports mixed fixture and reset use independently", () => {
  const result = analyzeDbTestSource(`
    const restore = setupDbTestFixture({ seeded: false })
    beforeEach(restore)
    beforeEach(async () => { await getDb().delete() })
  `)
  assert.equal(result.usesFastFixture, true)
  assert.equal(result.hasLegacyReset, true)
})

test("resolves helpers and database aliases within the enclosing block", () => {
  assert.equal(
    analyzeDbTestSource(
      `
    const identity = <T>(value: T) => value
    describe("one", () => {
      const reset = async () => getDb().delete()
      beforeEach(reset)
    })
    describe("two", () => { const reset = () => undefined })
  `,
      "sample.test.ts"
    ).hasLegacyReset,
    true
  )
  assert.equal(
    analyzeDbTestSource(`
    const db = getDb()
    describe("another", () => {
      const db = otherDb()
      beforeEach(() => db.delete())
    })
  `).hasLegacyReset,
    false
  )
  assert.equal(
    analyzeDbTestSource(`
    describe("one", () => { const reset = () => getDb().delete(); beforeEach(reset) })
    describe("two", () => { const reset = () => null; beforeEach(reset) })
  `).hasLegacyReset,
    true
  )
})

test("only literal timer settings preserving the IndexedDB queue are safe", () => {
  const flags = (args) => analyzeDbTestSource(`jest.useFakeTimers(${args})`).forbiddenReasons
  assert.deepEqual(flags('{ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] }'), [])
  for (const args of [
    "",
    "options",
    '{ doNotFake: ["queueMicrotask"] }',
    '{ legacyFakeTimers: true, doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] }',
    '{ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"], ...overrides }',
  ]) {
    assert.equal(flags(args)[0].code, "fake-timers")
  }
})

test("rejects lifecycle-sensitive operations in a fast-fixture suite", () => {
  const result = analyzeDbTestSource(`
    import { createDbTestFixture } from "@/lib/db/test-fixture"
    const fixture = createDbTestFixture()
    const db = new CogniaDB("migration-test")
    jest.resetModules()
  `)

  assert.equal(result.usesFastFixture, true)
  assert.deepEqual(
    result.forbiddenReasons.map((entry) => entry.code),
    ["constructs-database", "resets-modules"]
  )
})

test("does not confuse a blocked domain status with an IndexedDB lifecycle assertion", () => {
  const result = analyzeDbTestSource(`
    import { createDbTestFixture } from "./test-fixture"
    const fixture = createDbTestFixture()
    expect((await getAgentTask("task"))?.status).toBe("blocked")
  `)

  assert.equal(result.usesFastFixture, true)
  assert.deepEqual(result.forbiddenReasons, [])
})

test("recognizes concrete IndexedDB lifecycle APIs", () => {
  const result = analyzeDbTestSource(`
    import { createDbTestFixture } from "./test-fixture"
    const fixture = createDbTestFixture()
    db.on("blocked").fire({ oldVersion: 1, newVersion: 2 })
    indexedDB.deleteDatabase("cognia-claude")
  `)

  assert.deepEqual(
    result.forbiddenReasons.map((entry) => entry.code),
    ["connection-lifecycle"]
  )
})

test("rejects fake timers in a fast-fixture suite", () => {
  const result = analyzeDbTestSource(`
    import { createDbTestFixture } from "./test-fixture"
    const fixture = createDbTestFixture()
    jest.useFakeTimers()
  `)

  assert.deepEqual(
    result.forbiddenReasons.map((entry) => entry.code),
    ["fake-timers"]
  )
})

test("accepts an ordinary CRUD suite using the full-database fixture", () => {
  const result = analyzeDbTestSource(`
    import { createDbTestFixture } from "./test-fixture"
    const fixture = createDbTestFixture({ emptyTables: ["settings"] })
    beforeAll(fixture.initialize)
    beforeEach(fixture.restore)
    afterAll(fixture.dispose)
    it("writes settings", async () => getDb().settings.put(row))
  `)

  assert.equal(result.usesFastFixture, true)
  assert.deepEqual(result.forbiddenReasons, [])
})

test("flags auto-increment identity tables for individual review", () => {
  const result = analyzeDbTestSource(`
    import { createDbTestFixture } from "./test-fixture"
    await getDb().chatInputHistory.add(row)
  `)

  assert.deepEqual(
    result.forbiddenReasons.map((entry) => entry.code),
    ["auto-increment-table"]
  )
})

test("fails non-strict audits only when the migration baseline regresses", () => {
  assert.equal(
    auditResultPasses({
      unsafeCount: 0,
      remainingCount: 259,
      strict: false,
      maxLegacyResets: 259,
    }),
    true
  )
  assert.equal(
    auditResultPasses({
      unsafeCount: 0,
      remainingCount: 260,
      strict: false,
      maxLegacyResets: 259,
    }),
    false
  )
})

test("requires zero remaining migrations in strict mode", () => {
  assert.equal(
    auditResultPasses({
      unsafeCount: 0,
      remainingCount: 1,
      strict: true,
      maxLegacyResets: 259,
    }),
    false
  )
  assert.equal(
    auditResultPasses({
      unsafeCount: 0,
      remainingCount: 0,
      strict: true,
      maxLegacyResets: 259,
    }),
    true
  )
})
