import assert from "node:assert/strict"
import test from "node:test"

import {
  assertDeleteStrategies,
  assertSchemaFollows,
  deleteStrategies,
  evaluateSchema,
  handlerTableNames,
  quotedValues,
  rustTombstoneFlags,
  schemaSummary,
} from "./check-data-governance.mjs"

// The shapes lib/db/schema.ts uses: a frozen base, a constant that is only
// referred to, a spread, and an index list extended through a template string.
const SCHEMA = `
export const CURRENT_SCHEMA_VERSION = 213

const BASE: Record<string, string | null> = {
  sessions: "id, updatedAt",
  "media-packs": "++id, *tags",
}
const PACKS = { packs: "&id, displayName" }

/** Every table. */
export const CURRENT_SCHEMA: Record<string, string | null> = {
  ...BASE,
  ...PACKS,
  sessions: \`\${BASE.sessions}, [ownerId+updatedAt]\`,
  droppedTable: null,
}

let somethingElse = 0
`

/** `schemaSummary` after one edit, which must have found its target. */
function edited(from, to, source = SCHEMA) {
  assert.ok(source.includes(from), from)
  return schemaSummary(source.replace(from, to))
}

test("quotedValues reads a const string tuple", () => {
  assert.deepEqual(
    quotedValues('export const VALUES = ["a", "b"] as const', "export const VALUES"),
    ["a", "b"]
  )
})

test("schemaSummary lists what every table holds, whatever constant says so", () => {
  assert.deepEqual(schemaSummary(SCHEMA), {
    latestVersion: 213,
    tables: {
      droppedTable: null,
      "media-packs": "++id, *tags",
      packs: "id, displayName",
      sessions: "id, [ownerId+updatedAt], updatedAt",
    },
  })
})

test("schemaSummary sees an index changed in a constant the schema refers to", () => {
  assert.equal(
    edited('"&id, displayName"', '"&id, displayName, size"').tables.packs,
    "id, displayName, size"
  )
  assert.equal(
    edited('"id, updatedAt"', '"id, updatedAt, kind"').tables.sessions,
    "id, [ownerId+updatedAt], kind, updatedAt"
  )
})

test("schemaSummary ignores what no database can tell apart", () => {
  const before = schemaSummary(SCHEMA)
  for (const [what, source] of Object.entries({
    comment: SCHEMA.replace("  ...PACKS,", "  // Media packs of a pet.\n  ...PACKS,"),
    "line endings": SCHEMA.replaceAll("\n", "\r\n"),
    "spaces in an index list": SCHEMA.replace('"&id, displayName"', '"&id,displayName"'),
    "order of tables": SCHEMA.replace("  ...BASE,\n  ...PACKS,", "  ...PACKS,\n  ...BASE,"),
    "order of indexes": SCHEMA.replace(
      "`${BASE.sessions}, [ownerId+updatedAt]`",
      '"id, [ownerId+updatedAt], updatedAt"'
    ),
    "code after the declaration": `${SCHEMA}\nlet added = 1\n`,
  }))
    assert.deepEqual(schemaSummary(source), before, what)
})

test("schemaSummary sees a changed primary key, uniqueness and a dropped table", () => {
  assert.equal(edited('"++id, *tags"', '"id, *tags"').tables["media-packs"], "id, *tags")
  assert.equal(edited('"++id, *tags"', '"++id, &*tags"').tables["media-packs"], "++id, &*tags")
  assert.equal(edited("  ...PACKS,", "  packs: null,").tables.packs, null)
})

test("schemaSummary refuses a file with no version constant or no schema", () => {
  assert.throws(
    () => edited("export const CURRENT_SCHEMA_VERSION = 213", ""),
    /CURRENT_SCHEMA_VERSION/
  )
  assert.throws(
    () => schemaSummary("export const CURRENT_SCHEMA_VERSION = 213\n"),
    /CURRENT_SCHEMA declaration/
  )
})

test("evaluateSchema names an expression it cannot work out instead of skipping it", () => {
  const imported = SCHEMA.replace("  ...PACKS,", "  ...IMPORTED_SCHEMA,")
  assert.throws(() => evaluateSchema(imported), /schema\.ts:13: cannot evaluate IMPORTED_SCHEMA/)
  const called = SCHEMA.replace("  ...PACKS,", "  packs: index(),")
  assert.throws(() => evaluateSchema(called), /cannot evaluate index\(\)/)
  const absent = SCHEMA.replace("BASE.sessions", "BASE.session")
  assert.throws(() => evaluateSchema(absent), /cannot evaluate BASE\.session/)
})

test("assertSchemaFollows accepts an unchanged schema, a raised version and a first baseline", () => {
  const committed = schemaSummary(SCHEMA)
  assertSchemaFollows(committed, schemaSummary(SCHEMA))
  assertSchemaFollows(committed, edited("VERSION = 213", "VERSION = 214"))
  const raised = SCHEMA.replace("VERSION = 213", "VERSION = 214")
  assertSchemaFollows(committed, edited('"&id, displayName"', '"&id, size"', raised))
  assertSchemaFollows(committed, edited("  ...PACKS,", "  packs: null,", raised))
  assertSchemaFollows(null, committed)
})

test("assertSchemaFollows refuses a table changed, added or dropped at the same version", () => {
  const committed = schemaSummary(SCHEMA)
  for (const [name, next] of [
    ["packs", edited('"&id, displayName"', '"&id, size"')],
    ["added", edited("  ...PACKS,", '  ...PACKS,\n  added: "id",')],
    ["packs", edited("  ...PACKS,", "  packs: null,")],
  ])
    assert.throws(
      () => assertSchemaFollows(committed, next),
      new RegExp(`stayed at 213: ${name}\\. Raise the version`)
    )
})

test("assertSchemaFollows refuses a lower version and a table that was only left out", () => {
  const committed = schemaSummary(SCHEMA)
  assert.throws(
    () => assertSchemaFollows(committed, edited("VERSION = 213", "VERSION = 212")),
    /went down from 213 to 212/
  )
  assert.throws(
    () =>
      assertSchemaFollows(
        committed,
        edited("  ...PACKS,\n", "", SCHEMA.replace("VERSION = 213", "VERSION = 214"))
      ),
    /without being dropped: packs/
  )
})

test("handlerTableNames reads past nested arrays inside a handler entry", () => {
  const source = [
    "const DEFAULT_HANDLERS: RegisteredHandler[] = [",
    '  { table: "settings", stage: "critical", run: a },',
    '  { table: "sessions", stage: "critical", run: b, after: ["characters"] },',
    '  { table: "messages", stage: "deferred", run: c, after: ["sessions", "characters"] },',
    "]",
    'const OTHER = [{ table: "notAHandler" }]',
  ].join("\n")
  assert.deepEqual(handlerTableNames(source), ["settings", "sessions", "messages"])
})

test("handlerTableNames refuses a file with no handler array", () => {
  assert.throws(() => handlerTableNames("const x = 1\n"), /DEFAULT_HANDLERS/)
})

const CATALOG = [
  "export const COMPANION_SYNC_DELETE_STRATEGY: Readonly<",
  "  Record<CompanionSyncProtocolTableName, CompanionSyncDeleteStrategy>",
  "> = {",
  '  skills: "tombstoned",',
  '  settings: "singleton",',
  "}",
].join("\n")

const RUST = [
  "fn default_tables() -> Vec<SyncTableDescriptor> {",
  '    SyncTableDescriptor { name: "skills".to_string(), description: "x".to_string(), has_tombstones: true },',
  "    SyncTableDescriptor {",
  '        name: "settings".to_string(),',
  "        // a comment between the name and the flag",
  '        description: "y".to_string(),',
  "        has_tombstones: false,",
  "    },",
].join("\n")

test("deleteStrategies reads every table of the strategy map", () => {
  assert.deepEqual(
    [...deleteStrategies(CATALOG)],
    [
      ["skills", "tombstoned"],
      ["settings", "singleton"],
    ]
  )
})

test("rustTombstoneFlags pairs each name with its own flag across comments", () => {
  assert.deepEqual(
    [...rustTombstoneFlags(RUST)],
    [
      ["skills", true],
      ["settings", false],
    ]
  )
})

test("assertDeleteStrategies accepts a catalog that matches the registry", () => {
  assertDeleteStrategies(
    ["settings", "skills"],
    deleteStrategies(CATALOG),
    rustTombstoneFlags(RUST)
  )
})

test("assertDeleteStrategies refuses a synced table with no strategy", () => {
  assert.throws(
    () =>
      assertDeleteStrategies(
        ["plugins", "settings", "skills"],
        deleteStrategies(CATALOG),
        rustTombstoneFlags(RUST)
      ),
    /Catalog\/delete strategy drifted/
  )
})

test("assertDeleteStrategies refuses a tombstoned table the registry does not tombstone", () => {
  const flags = rustTombstoneFlags(RUST)
  flags.set("skills", false)
  assert.throws(
    () => assertDeleteStrategies(["settings", "skills"], deleteStrategies(CATALOG), flags),
    /Delete strategy drifted for skills/
  )
})

test("assertDeleteStrategies refuses an unknown strategy", () => {
  const strategies = deleteStrategies(CATALOG)
  strategies.set("skills", "forgotten")
  assert.throws(
    () => assertDeleteStrategies(["settings", "skills"], strategies, rustTombstoneFlags(RUST)),
    /Unknown delete strategy for skills/
  )
})
