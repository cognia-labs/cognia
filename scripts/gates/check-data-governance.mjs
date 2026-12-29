#!/usr/bin/env node

import { execFileSync } from "node:child_process"
import { readFile, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import path from "node:path"
import Dexie from "dexie"
import ts from "typescript"
import { COMPANION_SOURCES } from "./lib/companion-source-paths.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const BASELINE = "docs/data-governance.generated.json"

export function quotedValues(source, declaration) {
  const start = source.indexOf(declaration)
  if (start < 0) throw new Error(`Missing declaration: ${declaration}`)
  const end = source.indexOf("]", start)
  if (end < 0) throw new Error(`Unterminated declaration: ${declaration}`)
  return [...source.slice(start, end).matchAll(/"([A-Za-z0-9_:-]+)"/g)].map((match) => match[1])
}

/**
 * The value of `CURRENT_SCHEMA`, with every spread, reference and template
 * string worked out from the constants of the file.
 *
 * Importing the module would pull in half of the app. Reading its text misses
 * an index changed in a constant the declaration only refers to. An expression
 * this cannot work out is an error, never a gap in the baseline.
 */
export function evaluateSchema(source) {
  const file = ts.createSourceFile("schema.ts", source, ts.ScriptTarget.Latest, true)
  const constants = new Map()
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const { name, initializer } of statement.declarationList.declarations)
      if (ts.isIdentifier(name) && initializer) constants.set(name.text, initializer)
  }

  const evaluated = new Map()
  const reference = (name, node) => {
    if (evaluated.has(name)) return evaluated.get(name)
    if (!constants.has(name)) unreadable(node)
    const value = evaluate(constants.get(name))
    evaluated.set(name, value)
    return value
  }
  const unreadable = (node) => {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file))
    throw new Error(`lib/db/schema.ts:${line + 1}: cannot evaluate ${node.getText(file)}`)
  }
  const evaluate = (node) => {
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return evaluate(node.expression)
    if (ts.isParenthesizedExpression(node)) return evaluate(node.expression)
    if (ts.isStringLiteralLike(node)) return node.text
    if (node.kind === ts.SyntaxKind.NullKeyword) return null
    if (ts.isIdentifier(node)) return reference(node.text, node)
    if (ts.isPropertyAccessExpression(node)) {
      const value = evaluate(node.expression)?.[node.name.text]
      return value === undefined ? unreadable(node) : value
    }
    if (ts.isTemplateExpression(node))
      return node.templateSpans.reduce((text, { expression, literal }) => {
        const value = evaluate(expression)
        return typeof value === "string" ? text + value + literal.text : unreadable(expression)
      }, node.head.text)
    if (ts.isObjectLiteralExpression(node)) {
      const value = {}
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) Object.assign(value, evaluate(property.expression))
        else if (ts.isPropertyAssignment(property) && !ts.isComputedPropertyName(property.name))
          value[property.name.text] = evaluate(property.initializer)
        else unreadable(property)
      }
      return value
    }
    return unreadable(node)
  }

  if (!constants.has("CURRENT_SCHEMA"))
    throw new Error("Unable to locate the CURRENT_SCHEMA declaration")
  return evaluate(constants.get("CURRENT_SCHEMA"))
}

/**
 * What the declared schema makes IndexedDB hold: per table its primary key and
 * then its indexes, as Dexie reads them, or `null` for a dropped table. The
 * order of tables and of indexes changes nothing in a database, so both are
 * sorted.
 */
export function schemaSummary(source) {
  const versionMatch = source.match(/^export const CURRENT_SCHEMA_VERSION = (\d+)$/m)
  if (!versionMatch) throw new Error("Unable to locate CURRENT_SCHEMA_VERSION in lib/db/schema.ts")

  const declared = evaluateSchema(source)
  const parsed = new Dexie("data-governance")
  parsed.version(1).stores(declared)
  const structures = new Map(
    parsed.tables.map(({ name, schema }) => [
      name,
      [schema.primKey.src, ...schema.indexes.map((index) => index.src).sort()].join(", "),
    ])
  )
  return {
    latestVersion: Number(versionMatch[1]),
    tables: Object.fromEntries(
      Object.keys(declared)
        .sort()
        .map((name) => [name, structures.get(name) ?? null])
    ),
  }
}

/**
 * Refuse a schema that existing databases would not follow. IndexedDB runs an
 * upgrade only when the version number increases, so a table changed without
 * one keeps its old shape on every device that already has the database.
 *
 * `previous` is the baseline of the last commit, not the file on disk: writing
 * the baseline twice must not turn a refused change into the accepted one.
 */
export function assertSchemaFollows(previous, next) {
  if (!previous?.tables) return
  if (next.latestVersion < previous.latestVersion)
    throw new Error(
      `CURRENT_SCHEMA_VERSION went down from ${previous.latestVersion} to ${next.latestVersion}; ` +
        "existing databases are already on the higher one"
    )
  const missing = Object.keys(previous.tables).filter((name) => !(name in next.tables))
  if (missing.length > 0)
    throw new Error(
      `Tables left CURRENT_SCHEMA without being dropped: ${missing.join(", ")}. ` +
        "Set a dropped table to null; Dexie keeps one that is only left out"
    )
  if (next.latestVersion > previous.latestVersion) return
  const changed = Object.keys(next.tables).filter(
    (name) => !(name in previous.tables) || previous.tables[name] !== next.tables[name]
  )
  if (changed.length > 0)
    throw new Error(
      `Tables changed while CURRENT_SCHEMA_VERSION stayed at ${next.latestVersion}: ${changed.join(", ")}. ` +
        "Raise the version, or existing databases never get the change"
    )
}

/** The baseline of the last commit, or `null` where there is none to compare with. */
function committedBaseline(base) {
  try {
    return JSON.parse(
      execFileSync("git", ["show", `HEAD:${BASELINE}`], {
        cwd: base,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      })
    )
  } catch {
    return null
  }
}

/**
 * The `table: "…"` names inside the `DEFAULT_HANDLERS` array literal.
 *
 * The array is cut at its own closing bracket, found by depth: handler
 * entries carry nested arrays (`after: ["characters"]`), and cutting at the
 * first `]` read only the entries before the first of them — three tables
 * out of forty-eight, reported as drift.
 */
export function handlerTableNames(source) {
  const declaration = source.indexOf("const DEFAULT_HANDLERS")
  if (declaration < 0) throw new Error("Unable to locate DEFAULT_HANDLERS in the sync handlers")
  const open = source.indexOf("= [", declaration)
  if (open < 0) throw new Error("Unable to locate the DEFAULT_HANDLERS array")
  let depth = 0
  for (let index = open + 2; index < source.length; index++) {
    const char = source[index]
    if (char === "[") depth += 1
    else if (char === "]") {
      depth -= 1
      if (depth === 0) {
        const block = source.slice(open, index + 1)
        return [...block.matchAll(/table:\s*"([A-Za-z0-9_]+)"/g)].map((match) => match[1])
      }
    }
  }
  throw new Error("Unterminated DEFAULT_HANDLERS array")
}

/**
 * The `table: "strategy"` pairs of `COMPANION_SYNC_DELETE_STRATEGY`, cut at the
 * object literal's own closing brace.
 */
export function deleteStrategies(source) {
  const declaration = source.indexOf("export const COMPANION_SYNC_DELETE_STRATEGY")
  if (declaration < 0) throw new Error("Missing declaration: COMPANION_SYNC_DELETE_STRATEGY")
  const open = source.indexOf("= {", declaration)
  const close = source.indexOf("\n}", open)
  if (open < 0 || close < 0) throw new Error("Unterminated COMPANION_SYNC_DELETE_STRATEGY")
  const entries = [...source.slice(open, close).matchAll(/^\s*([A-Za-z0-9_]+):\s*"([a-z-]+)",?$/gm)]
  return new Map(entries.map((match) => [match[1], match[2]]))
}

/** `name` → `has_tombstones` for every descriptor in the Rust `default_tables()` block. */
export function rustTombstoneFlags(rustBlock) {
  const flags = new Map()
  const pattern = /name:\s*"([A-Za-z0-9_]+)"\.to_string\(\),[\s\S]*?has_tombstones:\s*(true|false)/g
  for (const match of rustBlock.matchAll(pattern)) flags.set(match[1], match[2] === "true")
  return flags
}

/**
 * A pull only carries rows that still exist, so every synced table must say
 * how a Host delete reaches the client, and the tables that say `tombstoned`
 * must be exactly the ones the Rust registry advertises as tombstoned.
 */
export function assertDeleteStrategies(protocolTables, strategies, rustFlags) {
  const allowed = new Set(["tombstoned", "retention-pruned", "never-deleted", "singleton"])
  assertSame([...strategies.keys()].sort(), protocolTables, "Catalog/delete strategy")
  for (const [table, strategy] of strategies) {
    if (!allowed.has(strategy)) throw new Error(`Unknown delete strategy for ${table}: ${strategy}`)
    const tombstoned = strategy === "tombstoned"
    if (rustFlags.get(table) !== tombstoned) {
      throw new Error(
        `Delete strategy drifted for ${table}: catalog says ${strategy}, Rust has_tombstones is ${rustFlags.get(table)}`
      )
    }
  }
}

function sortedUnique(values, label) {
  const unique = [...new Set(values)].sort()
  if (unique.length !== values.length) throw new Error(`${label} contains duplicate entries`)
  return unique
}

function assertSame(left, right, label) {
  if (JSON.stringify(left) !== JSON.stringify(right)) {
    throw new Error(`${label} drifted\nleft: ${left.join(", ")}\nright: ${right.join(", ")}`)
  }
}

export async function collectGovernanceSummary(base = root) {
  const [schema, catalog, handlers, rust] = await Promise.all([
    readFile(path.join(base, "lib/db/schema.ts"), "utf8"),
    readFile(path.join(base, "lib/data-governance/table-catalog.ts"), "utf8"),
    readFile(path.join(base, "lib/sync/companion-sync.ts"), "utf8"),
    readFile(path.join(base, COMPANION_SOURCES.syncRegistry), "utf8"),
  ])
  const schemaTables = sortedUnique(
    [...schema.matchAll(/^  ([A-Za-z_][A-Za-z0-9_]*)!:\s*Table</gm)].map((match) => match[1]),
    "CogniaDB table declarations"
  )
  const catalogTables = sortedUnique(
    quotedValues(catalog, "export const CORE_TABLE_NAMES"),
    "catalog"
  )
  assertSame(schemaTables, catalogTables, "Schema/catalog")

  const protocolTables = sortedUnique(
    quotedValues(catalog, "export const COMPANION_SYNC_PROTOCOL_TABLE_NAMES"),
    "sync protocol catalog"
  )
  const handlerTables = sortedUnique(handlerTableNames(handlers), "TypeScript sync handlers")
  const rustBlock = rust.slice(rust.indexOf("fn default_tables()"), rust.indexOf("#[cfg(test)]"))
  const rustTables = sortedUnique(
    [...rustBlock.matchAll(/name:\s*"([A-Za-z0-9_]+)"\.to_string\(\)/g)].map((match) => match[1]),
    "Rust sync registry"
  )
  assertSame(protocolTables, handlerTables, "Catalog/TypeScript sync")
  assertSame(protocolTables, rustTables, "Catalog/Rust sync")
  assertDeleteStrategies(protocolTables, deleteStrategies(catalog), rustTombstoneFlags(rustBlock))

  const { latestVersion, tables } = schemaSummary(schema)
  return {
    latestVersion,
    staticTableCount: schemaTables.length,
    companionSyncTableCount: protocolTables.length,
    companionSyncTables: protocolTables,
    catalog: "lib/data-governance/table-catalog.ts",
    tables,
  }
}

async function main() {
  const summary = await collectGovernanceSummary()
  assertSchemaFollows(committedBaseline(root), summary)
  const outputPath = path.join(root, BASELINE)
  const rendered = `${JSON.stringify(summary, null, 2)}\n`
  if (process.argv.includes("--write")) {
    await writeFile(outputPath, rendered)
    process.stdout.write(`Wrote ${path.relative(root, outputPath)}\n`)
    return
  }
  const committed = await readFile(outputPath, "utf8")
  if (committed !== rendered) {
    throw new Error("Generated governance summary is stale; run pnpm db:governance:write")
  }
  process.stdout.write(
    `Data governance OK: schema v${summary.latestVersion}, ${summary.staticTableCount} tables, ${summary.companionSyncTableCount} sync tables\n`
  )
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
