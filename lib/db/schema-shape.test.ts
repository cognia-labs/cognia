/** @jest-environment jsdom */
// Regression baseline for the single-version schema in `schema.ts`.
//
// `CURRENT_SCHEMA` replaced a 200-block append-only version chain. That chain
// was its own tripwire: a bad delta showed up as a diff against history. With
// one cumulative declaration there is no history to diff against, so the
// invariants that used to be structural are pinned here instead:
//
//   - the store set Dexie actually creates matches the governance catalog,
//   - `null` ("drop this table") entries survive as keys but not as tables,
//   - the frozen baseline/backfill declarations are retained, followed by one
//     current declaration; new index changes do not grow the historical chain,
//   - `CURRENT_SCHEMA_VERSION` is what the opened database reports.

import "fake-indexeddb/auto"
import { CORE_TABLE_NAMES } from "@/lib/data-governance/table-catalog"
import {
  CogniaDB,
  CURRENT_SCHEMA,
  CURRENT_SCHEMA_VERSION,
  __resetDbForTesting,
  getDb,
} from "./schema"

afterEach(async () => {
  await getDb().delete()
  __resetDbForTesting()
})

function tableNames(db: CogniaDB): string[] {
  return db.tables.map((table) => table.name).sort()
}

it("retains the frozen versions followed by one current declaration", () => {
  const db = new CogniaDB("schema-shape-single-version")
  expect(
    (db as unknown as { _versions: Array<{ _cfg: { version: number } }> })._versions.map(
      (version) => version._cfg.version
    )
  ).toEqual([240, 241, 242, 298, 304, CURRENT_SCHEMA_VERSION])
  expect(db.verno).toBe(CURRENT_SCHEMA_VERSION)
  db.close()
})

it("creates exactly the stores the governance catalog knows about", () => {
  const db = new CogniaDB("schema-shape-catalog-parity")
  // `lib/data-governance/table-catalog.ts` assigns every table a backup,
  // sync, retention and account-scope policy. A store missing from it is an
  // ungoverned table. A catalog entry with no store is a stale policy. The
  // static gate (`pnpm audit:data-governance`) compares the two by text.
  // This compares what Dexie actually opened.
  expect(tableNames(db)).toEqual([...CORE_TABLE_NAMES].sort())
  db.close()
})

it("keeps dropped tables as null keys and out of the database", () => {
  // v113 dropped `pluginScheduledJobs` and a later version dropped
  // `syncCursors`, both with `{ table: null }`. Deleting the key instead
  // would read as "never declared", which is right for a fresh database and
  // silently wrong for one that still carries the store.
  const dropped = Object.entries(CURRENT_SCHEMA)
    .filter(([, spec]) => spec === null)
    .map(([name]) => name)
  // `petConversation` joined them in v220: Dexie refuses to open a database
  // whose primary key changed, so encrypting the pet's talk history (which
  // needs a key that exists before the write) had to drop the `++id` store and
  // create `petConversationV2` beside it.
  // `workflowTriggers` joined them in v260, the Code Wiki + retrieval
  // migration tables in v263, `trustedWorkspaces` in v265, the workspace
  // directory in v270 and three retired projections in v273–v275.
  // v282 (ADR-0273) dropped the whole nurture game: the profile, its care-log
  // ledger, unlocked achievements, owned items, and the private transcript's
  // v2 store — `petState` is now the pet's one surviving row.
  expect(dropped).toEqual([
    "trustedWorkspaces",
    "pluginScheduledJobs",
    "wikiArticles",
    "wikiSections",
    "wikiManifest",
    "workflowTriggers",
    "syncCursors",
    "petProfile",
    "petActivityLog",
    "petAchievements",
    "petConversation",
    "petConversationV2",
    "petInventory",
    "wikiLintResults",
    "opticalArchives",
    "agentCanonicalSessions",
    "wikiCorpora",
    "wikiCorpusManifest",
    "wikiBuildJobs",
    "wikiArticlesStaging",
    "wikiSectionsStaging",
    "retrievalMigrationJournal",
    "collabWorkspaces",
    "bestOfNRuns",
  ])

  const db = new CogniaDB("schema-shape-dropped")
  for (const name of dropped) expect(tableNames(db)).not.toContain(name)
  db.close()
})

it("gives every live store a non-empty spec and a primary key", () => {
  const db = new CogniaDB("schema-shape-primkeys")
  const live = Object.entries(CURRENT_SCHEMA).filter(([, spec]) => spec !== null)
  expect(live.length).toBe(CORE_TABLE_NAMES.length)
  for (const [name, spec] of live) {
    expect(spec!.trim()).not.toBe("")
    // `++`, `&` or plain, any of them resolves to a src. An empty one means
    // the spec's leading segment was lost in a merge.
    expect(db.table(name).schema.primKey.src).not.toBe("")
  }
  db.close()
})

it("preserves the compound indexes hot paths depend on", () => {
  // Spot-check the compound indexes whose absence degrades a query to a full
  // scan rather than failing loudly, so a bad merge would not surface as an
  // error anywhere else.
  const db = new CogniaDB("schema-shape-compound")
  const indexesOf = (name: string) => db.table(name).schema.indexes.map((index) => index.name)

  expect(indexesOf("messages")).toEqual(expect.arrayContaining(["[sessionId+createdAt]"]))
  expect(indexesOf("sessions")).toEqual(
    expect.arrayContaining(["[projectId+updatedAt]", "folderId"])
  )
  expect(indexesOf("mobileOutboundQueue")).toEqual(
    expect.arrayContaining(["[status+nextAttemptAt]"])
  )
  expect(indexesOf("capabilityGrants")).toEqual(
    expect.arrayContaining(["consumerPluginId", "[connectionId+consumerPluginId]"])
  )
  expect(indexesOf("syncTombstones")).toEqual(expect.arrayContaining(["[table+deletedAt]"]))
  expect(indexesOf("hostStateActions")).toEqual(
    expect.arrayContaining(["summaryState", "asideContextRetirement.clearedAt"])
  )
  expect(indexesOf("accountSyncOutbox")).toEqual(expect.arrayContaining(["table", "state"]))
  expect(indexesOf("botEventDeliveries")).toEqual(
    expect.arrayContaining([
      "[status+receivedAt]",
      "[installationId+receivedAt]",
      "[installationId+status+receivedAt]",
      "[installationId+resourceKey+receivedAt]",
      "[installationId+resourceGroupKey+receivedAt]",
    ])
  )
  expect(indexesOf("notifications")).toEqual(expect.arrayContaining(["correlationId"]))
  expect(indexesOf("gatewayRequestLog")).toEqual(
    expect.arrayContaining(["sessionId", "[keyId+at]", "[sessionId+at]"])
  )
  expect(indexesOf("outboundQueue")).toEqual(
    expect.arrayContaining([
      "[conversationKey+orderSeq]",
      "[conversationKey+status+orderSeq]",
      "reroutedToJobId",
    ])
  )
  expect(indexesOf("executionRuns")).toContain("retry.at")
  expect(indexesOf("connectorInboundJobs")).toEqual(
    expect.arrayContaining([
      "[conversationKey+status+receivedAt]",
      "[adapterId+sourceMessageId]",
      "mutationPending",
      "coveredMessageIds",
    ])
  )
  expect(indexesOf("scheduledTasks")).toEqual(expect.arrayContaining(["failureCount"]))
  for (const table of [
    "sessions",
    "characters",
    "skills",
    "memories",
    "projects",
    "sessionFolders",
    "promptPresets",
    "promptOverrides",
    "chatTemplates",
  ]) {
    expect(indexesOf(table)).toEqual(expect.arrayContaining(["[syncRevision+id]"]))
  }
  db.close()
})

it("opens a fresh database and accepts writes", async () => {
  const db = getDb()
  await db.sessions.put({
    id: "schema-shape-smoke",
    title: "t",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as never)
  expect((await db.sessions.get("schema-shape-smoke"))?.id).toBe("schema-shape-smoke")
})
