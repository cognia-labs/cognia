#!/usr/bin/env node
/**
 * Headless Brain static-closure gate.
 *
 * Ensures the headless Brain boot entries (`cli/src/serve/serve-command.ts` and
 * `lib/headless/runtimes/index.ts`) never pull React UI components, React hooks,
 * UI npm libraries, icon catalogs, or multi-megabyte UI message/capability JSON
 * files into their static module graph.
 *
 * A second, stricter list covers what the brain loads before it can answer a
 * client's first session list (`FIRST_ANSWER_ENTRIES`). Every file there delays
 * that answer, and one import once pulled in a thousand of them (ADR-0250 §2).
 *
 * Walks static `import` / `export … from` / `require` edges (skipping type-only
 * imports and dynamic `import()` boundaries), matching the exact graph model of
 * `scripts/gates/check-public-entry-closure.mjs`.
 *
 * Usage:
 *   node scripts/gates/check-brain-bundle.mjs [--json]
 */

import { readdirSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import ts from "typescript"

import { createContext, importsIn, resolveModule } from "./convergence/counter.mjs"

const posix = (value) => value.replaceAll("\\", "/")

function workspacePackages(ctx) {
  if (!ctx.packages) {
    ctx.packages = new Map()
    if (ctx.exists("packages")) {
      for (const dir of readdirSync(join(ctx.root, "packages"), { withFileTypes: true })) {
        if (!dir.isDirectory() || !ctx.exists(`packages/${dir.name}/package.json`)) continue
        const pkg = JSON.parse(ctx.read(`packages/${dir.name}/package.json`))
        ctx.packages.set(pkg.name, { path: `packages/${dir.name}`, pkg })
      }
    }
  }
  return ctx.packages
}

function collectExportTargets(value, targets = []) {
  if (typeof value === "string") targets.push(value)
  else if (value && typeof value === "object") {
    for (const child of Object.values(value)) collectExportTargets(child, targets)
  }
  return targets
}

/**
 * Resolve static `.json` asset specifiers that `counter.mjs#resolveModule`
 * skips because `SOURCE_EXT` only matches TS/JS/Rust source files.
 */
export function resolveStaticAsset(ctx, spec, from) {
  const candidates = []
  const absoluteFrom = join(ctx.root, from)

  if (spec.startsWith("@/")) {
    candidates.push(spec.slice(2))
  } else if (spec.startsWith(".")) {
    candidates.push(posix(relative(ctx.root, resolve(dirname(absoluteFrom), spec))))
  } else if (spec.startsWith("@cognia/")) {
    const [scope, pkgName, ...sub] = spec.split("/")
    const entry = workspacePackages(ctx).get(`${scope}/${pkgName}`)
    if (!entry || sub.length === 0) return null
    const subpath = sub.join("/")
    const exportKey = `./${subpath}`
    const exportsMap = entry.pkg.exports
    if (exportsMap && typeof exportsMap === "object") {
      if (exportKey in exportsMap) {
        for (const target of collectExportTargets(exportsMap[exportKey])) {
          if (!target.includes("/dist/")) {
            candidates.push(`${entry.path}/${target.replace(/^\.\//, "")}`)
          }
        }
      }
      for (const [pattern, targetValue] of Object.entries(exportsMap)) {
        const star = pattern.indexOf("*")
        if (star === -1) continue
        const prefix = pattern.slice(0, star)
        const suffix = pattern.slice(star + 1)
        if (
          exportKey.length < prefix.length + suffix.length ||
          !exportKey.startsWith(prefix) ||
          !exportKey.endsWith(suffix)
        ) {
          continue
        }
        const matched = exportKey.slice(prefix.length, exportKey.length - suffix.length)
        for (const target of collectExportTargets(targetValue)) {
          if (!target.includes("/dist/")) {
            candidates.push(`${entry.path}/${target.replace("*", matched).replace(/^\.\//, "")}`)
          }
        }
      }
    }
    candidates.push(`${entry.path}/${subpath}`, `${entry.path}/src/${subpath}`)
  } else {
    return null
  }

  for (const raw of candidates) {
    const normalized = posix(relative(ctx.root, resolve(ctx.root, raw)))
    if (
      !normalized ||
      normalized === ".." ||
      normalized.startsWith("../") ||
      isAbsolute(normalized)
    ) {
      continue
    }
    if (normalized.endsWith(".json") && ctx.exists(normalized)) return normalized
    if (!normalized.endsWith(".json") && ctx.exists(`${normalized}.json`)) {
      return `${normalized}.json`
    }
  }
  return null
}

export const BRAIN_ENTRIES = ["cli/src/serve/serve-command.ts", "lib/headless/runtimes/index.ts"]

export const FORBIDDEN_BRAIN_PATHS = [
  { prefix: "components/", reason: "UI component module" },
  { prefix: "hooks/", reason: "React hook module" },
  { prefix: "lib/icons/lucide-catalog", reason: "UI icon catalog (896 KB)" },
  {
    path: "packages/plugin-contract/src/lib/icons/lucide-icon-names.generated.json",
    reason: "UI icon name catalog (237 KB)",
  },
  { path: "i18n/messages/en.json", reason: "full UI message aggregate (3.7 MB)" },
  { path: "i18n/messages/zh-CN.json", reason: "full UI message aggregate (3.6 MB)" },
  {
    path: "packages/plugin-contract/contract/catalog.json",
    reason: "full plugin contract catalog (433 KB)",
  },
  {
    path: "packages/provider-types/src/models-dev-capabilities.json",
    reason: "provider capabilities table (610 KB)",
  },
]

export const FORBIDDEN_BRAIN_PACKAGES = [
  { exact: "react", reason: "React runtime" },
  { exact: "react-dom", reason: "React DOM" },
  { prefix: "react/", reason: "React JSX runtime" },
  { exact: "ink", reason: "Ink TUI renderer" },
  { exact: "ink-spinner", reason: "Ink TUI widget" },
  { exact: "sonner", reason: "browser toast library" },
  { exact: "lucide-react", reason: "UI icon library" },
  { exact: "radix-ui", reason: "Radix UI primitives" },
  { prefix: "@radix-ui/", reason: "Radix UI primitives" },
  { prefix: "@dnd-kit/", reason: "drag-and-drop UI library" },
  { exact: "dexie-react-hooks", reason: "Dexie React hooks" },
  { exact: "next-intl", reason: "Next.js React i18n runtime" },
  { exact: "class-variance-authority", reason: "UI styling utility" },
  { exact: "shiki", reason: "UI syntax highlighter" },
  { exact: "mermaid", reason: "UI diagram renderer" },
  { exact: "katex", reason: "UI math renderer" },
  { prefix: "@monaco-editor/", reason: "Monaco browser editor" },
  { prefix: "@react-three/", reason: "Three.js React renderer" },
  { prefix: "@rive-app/", reason: "Rive WebGL renderer" },
  { exact: "recharts", reason: "UI chart library" },
  { exact: "chart.js", reason: "UI chart library" },
  { exact: "d3", reason: "UI chart library" },
  { exact: "pdfjs-dist", reason: "browser PDF renderer" },
  { exact: "tesseract.js", reason: "browser OCR engine" },
  { exact: "vaul", reason: "UI drawer library" },
  { prefix: "motion/", reason: "UI animation library" },
]

/** Loaded before the brain has answered a session list, beside `BRAIN_ENTRIES`. */
export const FIRST_ANSWER_ENTRIES = [
  ...BRAIN_ENTRIES,
  "cli/src/account-sync/headless-sync.ts",
  "lib/sync/desktop-sync-source.ts",
  "lib/companion/desktop-message-source.ts",
  "lib/companion/desktop-write-source.ts",
]

/** Load these on use (`await import()`) from the code above. */
export const FIRST_ANSWER_PATHS = [
  { path: "lib/workflow/runtime/orchestrator.ts", reason: "workflow engine" },
  { path: "lib/scheduler/task-scheduler.ts", reason: "task scheduler" },
  { prefix: "stores/settings/", reason: "settings store with the theme catalog" },
]

export const FIRST_ANSWER_PACKAGES = [
  { exact: "culori", reason: "color library (151 files)" },
  { exact: "date-fns", reason: "date library (304 files)" },
  { exact: "yaml", reason: "YAML parser (72 files)" },
  { exact: "gray-matter", reason: "front matter parser (45 files)" },
  { exact: "jszip", reason: "ZIP library (34 files)" },
  { exact: "ai", reason: "AI SDK" },
  { prefix: "@octokit/", reason: "GitHub client" },
]

export function matchForbiddenPath(file, rules = FORBIDDEN_BRAIN_PATHS) {
  for (const rule of rules) {
    if (rule.path === file || (rule.prefix && file.startsWith(rule.prefix))) return rule
  }
  return null
}

export function matchForbiddenPackage(spec, rules = FORBIDDEN_BRAIN_PACKAGES) {
  for (const rule of rules) {
    if (rule.exact === spec || (rule.prefix && spec.startsWith(rule.prefix))) return rule
  }
  return null
}

function staticEdges(ctx, file) {
  return importsIn(ctx, file).filter((edge) => {
    if (edge.typeOnly) return false
    if (edge.kind === "static") return true
    return (
      ts.isCallExpression(edge.node) && edge.node.expression.kind !== ts.SyntaxKind.ImportKeyword
    )
  })
}

export function brainClosureAudit(
  ctx,
  entries = BRAIN_ENTRIES,
  { pathRules = FORBIDDEN_BRAIN_PATHS, packageRules = FORBIDDEN_BRAIN_PACKAGES } = {}
) {
  const violations = []
  const visitedAll = new Set()

  for (const entry of entries) {
    if (!ctx.exists(entry)) {
      violations.push({
        entry,
        kind: "missing-entry",
        target: entry,
        reason: "Brain boot entry file does not exist",
        chain: [entry],
      })
      continue
    }
    const parent = new Map([[entry, null]])
    const queue = [entry]
    while (queue.length > 0) {
      const file = queue.shift()
      visitedAll.add(file)
      const pathRule = matchForbiddenPath(file, pathRules)
      if (pathRule) {
        const chain = []
        for (let at = file; at !== null; at = parent.get(at)) chain.unshift(at)
        violations.push({ entry, kind: "path", target: file, reason: pathRule.reason, chain })
        continue
      }
      for (const edge of staticEdges(ctx, file)) {
        const pkgRule = matchForbiddenPackage(edge.spec, packageRules)
        if (pkgRule) {
          const chain = [edge.spec]
          for (let at = file; at !== null; at = parent.get(at)) chain.unshift(at)
          violations.push({
            entry,
            kind: "package",
            target: edge.spec,
            reason: pkgRule.reason,
            chain,
          })
          continue
        }
        const resolved = resolveModule(ctx, edge.spec, file)
        if (resolved) {
          if (parent.has(resolved)) continue
          parent.set(resolved, file)
          queue.push(resolved)
          continue
        }
        const resolvedAsset = resolveStaticAsset(ctx, edge.spec, file)
        if (!resolvedAsset || parent.has(resolvedAsset)) continue
        parent.set(resolvedAsset, file)
        const assetRule = matchForbiddenPath(resolvedAsset, pathRules)
        if (assetRule) {
          const chain = []
          for (let at = resolvedAsset; at !== null; at = parent.get(at)) chain.unshift(at)
          violations.push({
            entry,
            kind: "path",
            target: resolvedAsset,
            reason: assetRule.reason,
            chain,
          })
        }
      }
    }
  }

  return {
    entries: entries.filter((entry) => ctx.exists(entry)),
    staticFiles: visitedAll.size,
    violations,
  }
}

export function runBrainBundleCheck(root = process.cwd()) {
  const ctx = createContext(root)
  const brain = brainClosureAudit(ctx)
  const firstAnswer = brainClosureAudit(ctx, FIRST_ANSWER_ENTRIES, {
    pathRules: FIRST_ANSWER_PATHS,
    packageRules: FIRST_ANSWER_PACKAGES,
  })
  return {
    entries: firstAnswer.entries,
    staticFiles: firstAnswer.staticFiles,
    violations: [...brain.violations, ...firstAnswer.violations],
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const json = process.argv.includes("--json")
  const report = runBrainBundleCheck()
  if (json) {
    console.log(JSON.stringify(report, null, 2))
  } else if (report.violations.length === 0) {
    console.log(
      `[brain-bundle] OK: ${report.entries.length} entries, ${report.staticFiles} static files, 0 UI/bloat leaks.`
    )
  } else {
    console.error(
      `[brain-bundle] FAIL: ${report.violations.length} forbidden static import(s) reachable from headless Brain:`
    )
    for (const v of report.violations) {
      console.error(`  [${v.kind}] ${v.target} (${v.reason})`)
      console.error(`    ${v.chain.join(" -> ")}`)
    }
  }
  process.exit(report.violations.length === 0 ? 0 : 1)
}
