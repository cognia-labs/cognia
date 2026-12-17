#!/usr/bin/env node
/**
 * Public entry closure gate (plan docs/plans/2026-12-03-frontend-route-entry-split.md §4.1).
 *
 * The public documents (`app/(public)/**`: the share viewer, the status page
 * and the two OAuth returns) and the lean root layout above every route must
 * not reach the application runtime through a static import. The bundler puts
 * everything a route's layouts and page import statically into that route's
 * initial scripts and its inline Flight client-reference table, so one import
 * of the runtime would put the whole app back on the public share host — the
 * 2026-12-01 loading audit measured 228–267 scripts on pages that show one
 * message.
 *
 * Walks static `import` / `export … from` / `require` edges from each entry
 * (type-only imports carry no code and are skipped). A dynamic `import()` is a
 * loading boundary, so the walk stops there: `next/dynamic(() => import(…))`
 * is how an entry reaches heavy code on purpose.
 *
 * Usage:
 *   node scripts/gates/check-public-entry-closure.mjs [--json]
 *   node scripts/gates/check-public-entry-closure.mjs --closure <file>...
 *     prints the static closure of the given files as JSON; the i18n route
 *     scope coverage test (`i18n/route-scope-coverage.test.ts`) reads it so
 *     the walk lives in one place.
 */

import { existsSync, readdirSync } from "node:fs"
import { join, relative } from "node:path"
import { pathToFileURL } from "node:url"
import ts from "typescript"

import { createContext, importsIn, resolveModule } from "./convergence/counter.mjs"

/** Public boundaries, including the dispatcher shared by all decrypted payloads. */
export const ROOT_ENTRY_FILES = [
  "app/layout.tsx",
  "app/not-found.tsx",
  "app/global-error.tsx",
  "components/share/payload-view.tsx",
]

/** Every route file in these groups is a public entry. */
export const PUBLIC_ROUTE_GROUPS = ["app/(public)"]

const ROUTE_FILE = /^(layout|page|loading|error|not-found|template|default)\.(tsx|ts|jsx|js)$/

/** Both public documents and secondary windows must avoid the main frame. */
const MAIN_RUNTIME = [
  { prefix: "app/(app)/app-frame.", reason: "the main application frame" },
  { path: "components/runtime/app-runtime.tsx", reason: "the application runtime" },
  {
    prefix: "components/providers/initializers/",
    except: ["components/providers/initializers/web-vitals-reporter.tsx"],
    reason: "an application initializer",
  },
]

export const FORBIDDEN = [
  ...MAIN_RUNTIME,
  { prefix: "components/shell/", reason: "the platform chrome" },
  { prefix: "stores/settings/", reason: "the settings store, which opens the app database" },
  { prefix: "lib/db/", reason: "the app database" },
]

/** Windows hydrate settings. The tray panel also shares two Glance UI controls. */
export const WINDOW_FORBIDDEN = [
  ...MAIN_RUNTIME,
  {
    prefix: "components/shell/",
    except: ["components/shell/navigation-icon.tsx", "components/shell/nav-sortable.tsx"],
    reason: "the platform chrome",
  },
]

/** The rule `file` breaks, or null. */
export function forbiddenRule(file, rules = FORBIDDEN) {
  for (const rule of rules) {
    if (rule.except?.includes(file)) continue
    if (rule.path === file || (rule.prefix && file.startsWith(rule.prefix))) return rule
  }
  return null
}

function routeFilesUnder(root, dir) {
  const absolute = join(root, dir)
  if (!existsSync(absolute)) return []
  const found = []
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (ROUTE_FILE.test(entry.name) && !/\.(test|stories)\./.test(entry.name)) {
        found.push(relative(root, path).split("\\").join("/"))
      }
    }
  }
  walk(absolute)
  return found.sort()
}

/** The entry files that exist in the tree at `ctx.root`. */
export function publicEntries(
  ctx,
  { roots = ROOT_ENTRY_FILES, groups = PUBLIC_ROUTE_GROUPS } = {}
) {
  return [
    ...roots.filter((file) => ctx.exists(file)),
    ...groups.flatMap((dir) => routeFilesUnder(ctx.root, dir)),
  ]
}

export function windowEntries(ctx) {
  return routeFilesUnder(ctx.root, "app/(window)")
}

/** Static, code-carrying edges: imports, re-exports and `require`, never `import()`. */
function staticTargets(ctx, file) {
  return importsIn(ctx, file)
    .filter((edge) => {
      if (edge.typeOnly) return false
      if (edge.kind === "static") return true
      // importsIn reports `require(…)` and `import(…)` alike as dynamic; only
      // `import(…)` defers loading.
      return (
        ts.isCallExpression(edge.node) && edge.node.expression.kind !== ts.SyntaxKind.ImportKeyword
      )
    })
    .map((edge) => resolveModule(ctx, edge.spec, file))
    .filter((target) => target !== null)
}

/** Every file the given entries reach through static imports, themselves included, sorted. */
export function staticClosure(ctx, entries) {
  const seen = new Set(entries)
  const queue = [...entries]
  while (queue.length > 0) {
    const file = queue.shift()
    for (const target of staticTargets(ctx, file)) {
      if (seen.has(target)) continue
      seen.add(target)
      queue.push(target)
    }
  }
  return [...seen].sort()
}

/**
 * Every forbidden module an entry reaches, each with the shortest import
 * chain from that entry.
 */
export function closureViolations(ctx, entries, rules = FORBIDDEN) {
  const violations = []
  for (const entry of entries) {
    const parent = new Map([[entry, null]])
    const queue = [entry]
    while (queue.length > 0) {
      const file = queue.shift()
      const rule = forbiddenRule(file, rules)
      if (rule) {
        const chain = []
        for (let at = file; at !== null; at = parent.get(at)) chain.unshift(at)
        violations.push({ entry, file, reason: rule.reason, chain })
        // A forbidden module's own imports are its problem, not another finding.
        continue
      }
      for (const target of staticTargets(ctx, file)) {
        if (parent.has(target)) continue
        parent.set(target, file)
        queue.push(target)
      }
    }
  }
  return violations
}

function main(argv) {
  const ctx = createContext()
  const closureAt = argv.indexOf("--closure")
  if (closureAt !== -1) {
    const entries = argv.slice(closureAt + 1)
    const missing = entries.filter((file) => !ctx.exists(file))
    if (entries.length === 0 || missing.length > 0) {
      process.stderr.write(
        `[public-entry] --closure needs existing files; missing: ${missing.join(", ") || "none given"}\n`
      )
      process.exitCode = 2
      return
    }
    process.stdout.write(`${JSON.stringify({ entries, files: staticClosure(ctx, entries) })}\n`)
    return
  }
  const entries = publicEntries(ctx)
  const windows = windowEntries(ctx)
  const violations = [
    ...closureViolations(ctx, entries),
    ...closureViolations(ctx, windows, WINDOW_FORBIDDEN),
  ]
  if (argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ entries, windows, violations }, null, 2)}\n`)
  } else if (violations.length === 0) {
    process.stdout.write(
      `[public-entry] OK — ${entries.length} public entries and ${windows.length} window entries avoid the main runtime\n`
    )
  } else {
    process.stderr.write(
      `[public-entry] ${violations.length} forbidden static import paths from public or window entries.\n` +
        "Load it with next/dynamic or import() behind the interaction that needs it, or move the shared part out of the forbidden module.\n"
    )
    for (const violation of violations) {
      process.stderr.write(`\n  ${violation.file}: ${violation.reason}\n`)
      for (const step of violation.chain) process.stderr.write(`    → ${step}\n`)
    }
  }
  process.exitCode = violations.length === 0 ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
}
