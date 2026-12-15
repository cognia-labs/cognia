#!/usr/bin/env node

import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Command, CommanderError } from "commander"
import { execaSync } from "execa"
import ts from "typescript"
import { z } from "zod"

const AUTO_INCREMENT_TABLES = [
  "subscriptionUsage",
  "petActivityLog",
  "subscriptionBalance",
  "petConversationV2",
  "chatInputHistory",
  "providerLimits",
]

const FORBIDDEN_RULES = [
  {
    code: "constructs-database",
    reason: "constructs a named CogniaDB instance",
    pattern: /\bnew\s+CogniaDB\s*\(/,
  },
  {
    code: "switches-database",
    reason: "switches or clears the active account database",
    pattern: /\b(?:activateAccountDatabase|clearAccountDatabaseSelection)\s*\(/,
  },
  {
    code: "resets-modules",
    reason: "resets or isolates the Jest module registry",
    pattern: /\bjest\.(?:resetModules|isolateModules|isolateModulesAsync)\s*\(/,
  },
  {
    code: "schema-mode",
    reason: "changes the full-schema test mode",
    pattern: /__COGNIA_DB_FULL_SCHEMA__|COGNIA_DB_FULL_SCHEMA/,
  },
  {
    code: "connection-lifecycle",
    reason: "asserts IndexedDB connection lifecycle behavior",
    pattern: /\b(?:versionchange|deleteDatabase|onblocked)\b|\.on\(\s*["']blocked["']/,
  },
  {
    code: "auto-increment-table",
    reason: "uses a table whose key generator is not reset by clear()",
    pattern: new RegExp(`\\b(?:${AUTO_INCREMENT_TABLES.join("|")})\\b`),
  },
]

// fake-indexeddb queues transactions on setImmediate. Its promise jobs must
// also continue to run while a test advances its application clock.
function preservesDatabaseTimers(options) {
  if (!options || !ts.isObjectLiteralExpression(options)) return false
  const props = options.properties
  if (props.some((p) => !ts.isPropertyAssignment(p) || ts.isComputedPropertyName(p.name)))
    return false
  if (
    props.some(
      (p) => p.name.text === "legacyFakeTimers" && p.initializer.kind !== ts.SyntaxKind.FalseKeyword
    )
  )
    return false
  const filters = props.filter((p) => p.name.text === "doNotFake")
  if (filters.length !== 1 || !ts.isArrayLiteralExpression(filters[0].initializer)) return false
  const names = filters[0].initializer.elements.filter(ts.isStringLiteral).map((e) => e.text)
  return ["setImmediate", "nextTick", "queueMicrotask"].every((name) => names.includes(name))
}

function inspectHooks(source, filename) {
  const hooks = []
  // A helper named "reset" or a variable named "db" often belongs to only
  // one describe block. Keep unrelated bindings, including shadows, separate.
  const scopes = new Map()
  function bind(name, value) {
    let scope = name.parent
    while (!ts.isBlock(scope) && !ts.isSourceFile(scope) && !ts.isFunctionLike(scope))
      scope = scope.parent
    if (ts.isFunctionDeclaration(scope) && scope.name === name) scope = scope.parent
    if (!scopes.has(scope)) scopes.set(scope, new Map())
    scopes.get(scope).set(name.text, value)
  }
  function resolve(name) {
    for (let scope = name.parent; scope; scope = scope.parent) {
      const bindings = scopes.get(scope)
      if (bindings?.has(name.text)) return bindings.get(name.text)
    }
  }
  let unsafeTimers = false
  const isGetDb = (expr) =>
    expr &&
    ts.isCallExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === "getDb"
  function collect(node) {
    if (ts.isFunctionDeclaration(node) && node.name) bind(node.name, node)
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isIdentifier(node.name))
      bind(node.name, node.initializer)
    if (ts.isCallExpression(node)) {
      const fn = node.expression
      if (ts.isIdentifier(fn) && fn.text === "beforeEach" && node.arguments.length)
        hooks.push(node.arguments[0])
      if (
        ts.isPropertyAccessExpression(fn) &&
        fn.name.text === "useFakeTimers" &&
        ts.isIdentifier(fn.expression) &&
        fn.expression.text === "jest"
      )
        unsafeTimers ||= !preservesDatabaseTimers(node.arguments[0])
    }
    ts.forEachChild(node, collect)
  }
  const visited = new Set()
  function callsReset(callback) {
    const fn = ts.isIdentifier(callback) ? resolve(callback) : callback
    if (!fn || !ts.isFunctionLike(fn) || !fn.body || visited.has(fn)) return false
    visited.add(fn)
    return deletesDb(fn.body)
  }
  function deletesDb(node) {
    if (ts.isFunctionLike(node)) return false
    if (ts.isCallExpression(node)) {
      const fn = node.expression
      if (ts.isPropertyAccessExpression(fn) && fn.name.text === "delete") {
        const target = fn.expression
        if (isGetDb(target) || (ts.isIdentifier(target) && isGetDb(resolve(target)))) return true
      }
      if (callsReset(fn)) return true
    }
    return ts.forEachChild(node, deletesDb)
  }
  // Most repository tests never touch IndexedDB. Avoid parsing them.
  if (
    (source.includes("beforeEach") && source.includes("delete") && source.includes("getDb")) ||
    source.includes("useFakeTimers")
  ) {
    collect(ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true))
  }
  return { hasLegacyReset: hooks.some(callsReset), unsafeTimers }
}

export function analyzeDbTestSource(source, filename = "suite.test.ts") {
  const usesFastFixture = /\b(?:create|setup)DbTestFixture\b/.test(source)
  const { hasLegacyReset, unsafeTimers } = inspectHooks(source, filename)
  const forbiddenReasons = FORBIDDEN_RULES.filter((rule) => rule.pattern.test(source)).map(
    ({ code, reason }) => ({ code, reason })
  )
  if (unsafeTimers)
    forbiddenReasons.push({
      code: "fake-timers",
      reason: "uses fake timers that can stall fake IndexedDB reopening",
    })

  return { usesFastFixture, hasLegacyReset, forbiddenReasons }
}

export function listFixtureCandidates() {
  const exclusions = loadExclusions()
  return listTestFiles().filter((file) => {
    if (exclusions[file]) return false
    const result = analyzeDbTestSource(readFileSync(file, "utf8"), file)
    return result.hasLegacyReset && result.forbiddenReasons.length === 0
  })
}

function listTestFiles() {
  const files = execaSync("git", [
    "ls-files",
    "-co",
    "--exclude-standard",
    "--",
    "*.test.ts",
    "*.test.tsx",
  ])
    .stdout.trim()
    .split("\n")
    .filter(Boolean)
  return filterExistingTestFiles(files)
}

export function filterExistingTestFiles(files, exists = existsSync) {
  return files.filter((file) => exists(file))
}

function loadExclusions() {
  const url = new URL("./db-fixture-exclusions.json", import.meta.url)
  return JSON.parse(readFileSync(url, "utf8"))
}

function loadBaseline() {
  const url = new URL("./db-fixture-baseline.json", import.meta.url)
  return JSON.parse(readFileSync(url, "utf8"))
}

export function auditResultPasses({ unsafeCount, remainingCount, strict, maxLegacyResets }) {
  if (unsafeCount > 0) return false
  if (strict) return remainingCount === 0
  return remainingCount <= maxLegacyResets
}

export function auditDbFixtures({ strict = false } = {}) {
  const exclusions = loadExclusions()
  const { maxLegacyResets } = loadBaseline()
  const unsafe = []
  const remaining = []
  let adopted = 0
  let matchedExclusions = 0

  for (const file of listTestFiles()) {
    const result = analyzeDbTestSource(readFileSync(file, "utf8"), file)
    if (result.usesFastFixture) {
      adopted += 1
      if (result.forbiddenReasons.length > 0) unsafe.push({ file, ...result })
    }
    if (result.hasLegacyReset) {
      if (exclusions[file]) matchedExclusions += 1
      else remaining.push(file)
    }
  }

  for (const entry of unsafe) {
    const reasons = entry.forbiddenReasons.map((reason) => reason.reason).join("; ")
    console.error(`[db-fixture-audit] unsafe fixture adoption: ${entry.file}: ${reasons}`)
  }
  if (strict) {
    for (const file of remaining) {
      console.error(`[db-fixture-audit] legacy reset remains without exclusion: ${file}`)
    }
  }
  if (!strict && remaining.length > maxLegacyResets) {
    console.error(
      `[db-fixture-audit] legacy reset count regressed: ${remaining.length} > baseline ${maxLegacyResets}`
    )
  }

  console.log(
    `[db-fixture-audit] adopted=${adopted} unsafe=${unsafe.length} registeredExclusions=${Object.keys(exclusions).length} matchedExclusions=${matchedExclusions} remaining=${remaining.length} baseline=${maxLegacyResets}`
  )
  return auditResultPasses({
    unsafeCount: unsafe.length,
    remainingCount: remaining.length,
    strict,
    maxLegacyResets,
  })
}

const cliSchema = z
  .object({
    listCandidates: z.boolean().default(false),
    strict: z.boolean().default(false),
  })
  .refine(({ listCandidates, strict }) => !(listCandidates && strict), {
    message: "--list-candidates cannot be combined with other arguments",
  })

function createProgram() {
  return new Command()
    .name("pnpm test:db-fixture:audit")
    .description("Audit database tests for safe fast-fixture adoption.")
    .configureOutput({ writeErr: () => {} })
    .showHelpAfterError()
    .exitOverride()
    .option("--strict", "Require zero legacy database reset suites.")
    .option("--list-candidates", "List suites that can adopt the fast fixture.")
}

export function parseArgs(argv) {
  const program = createProgram()
  try {
    program.parse(argv, { from: "user" })
  } catch (error) {
    if (error instanceof CommanderError && error.code === "commander.helpDisplayed") return null
    throw error
  }
  return cliSchema.parse(program.opts())
}

function main(argv) {
  const args = parseArgs(argv)
  if (!args) return 0
  if (args.listCandidates) {
    for (const file of listFixtureCandidates()) console.log(file)
    return 0
  }
  return auditDbFixtures({ strict: args.strict }) ? 0 : 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(`[db-fixture-audit] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
