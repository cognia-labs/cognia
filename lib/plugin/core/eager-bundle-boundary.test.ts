/**
 * Static bundle reachability gate for eager application shells.
 *
 * Ensures top-level app shells (`app/layout.tsx`, `app-runtime.tsx`,
 * `desktop-app-shell.tsx`, `app/(app)/page.tsx`, `chat-view.tsx`) never re-introduce
 * a static non-type import chain to the heavy plugin runtime
 * (`lib/plugin/core/manager.ts`) or the ~935 KB generated built-in manifest
 * blob (`lib/plugin/core/browser-builtin-assets.generated.json`).
 *
 * Regression gate for Phase 1a (docs/evidence/2026-11-29-plugin-extension-performance-audit.md).
 */
import fs from "node:fs"
import path from "node:path"

const REPO_ROOT = process.cwd()

const FORBIDDEN_TARGETS = [
  "lib/plugin/core/manager.ts",
  "lib/plugin/core/browser-builtin-assets.generated.json",
] as const

const EAGER_SHELL_ENTRIES = [
  "app/layout.tsx",
  "components/runtime/app-runtime.tsx",
  "components/desktop/desktop-app-shell.tsx",
  "app/(app)/page.tsx",
  "components/chat/chat-view.tsx",
] as const

function resolveModule(fromFile: string, specifier: string): string | null {
  let candidateBase: string
  if (specifier.startsWith("@/")) {
    candidateBase = path.join(REPO_ROOT, specifier.slice(2))
  } else if (specifier.startsWith(".")) {
    candidateBase = path.resolve(path.dirname(fromFile), specifier)
  } else {
    return null
  }

  const candidates = [
    candidateBase,
    `${candidateBase}.ts`,
    `${candidateBase}.tsx`,
    `${candidateBase}.mts`,
    `${candidateBase}.js`,
    `${candidateBase}.mjs`,
    `${candidateBase}.json`,
    path.join(candidateBase, "index.ts"),
    path.join(candidateBase, "index.tsx"),
    path.join(candidateBase, "index.js"),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate
    }
  }
  return null
}

function extractStaticRuntimeImports(source: string): string[] {
  // Strip single-line and block comments so commented-out imports do not false-positive.
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")
  const results: string[] = []

  // Multiline static `import ... from "..."` and `export ... from "..."` excluding `import type` / `export type`.
  const fromRe = /\b(?:import|export)\s+(?!type\b)[\s\S]*?\bfrom\s*["']([^"']+)["']/g
  let match: RegExpExecArray | null
  while ((match = fromRe.exec(stripped)) !== null) {
    // Guard against spanning across a previous statement's semicolon.
    if (!match[0].includes(";")) {
      results.push(match[1])
    }
  }

  // Side-effect imports: `import "..."`
  const sideEffectRe = /(?:^|[\r\n;])\s*import\s*["']([^"']+)["']/g
  while ((match = sideEffectRe.exec(stripped)) !== null) {
    results.push(match[1])
  }

  return results
}

function findStaticImportChain(entryRel: string, targetRel: string): string[] | null {
  const entryAbs = path.join(REPO_ROOT, entryRel)
  const targetAbs = path.join(REPO_ROOT, targetRel)
  const visited = new Set<string>([entryAbs])
  const queue: Array<{ file: string; chain: string[] }> = [{ file: entryAbs, chain: [entryRel] }]

  while (queue.length > 0) {
    const current = queue.shift()!
    if (current.file === targetAbs) {
      return current.chain
    }
    if (current.file.endsWith(".json")) continue
    const source = fs.readFileSync(current.file, "utf8")
    for (const specifier of extractStaticRuntimeImports(source)) {
      const resolved = resolveModule(current.file, specifier)
      if (!resolved || visited.has(resolved)) continue
      visited.add(resolved)
      queue.push({
        file: resolved,
        chain: [...current.chain, path.relative(REPO_ROOT, resolved).replace(/\\/g, "/")],
      })
    }
  }

  return null
}

describe("eager shell static bundle boundary", () => {
  for (const entry of EAGER_SHELL_ENTRIES) {
    for (const target of FORBIDDEN_TARGETS) {
      it(`${entry} does not statically import ${target}`, () => {
        const chain = findStaticImportChain(entry, target)
        expect(chain).toBeNull()
      })
    }
  }
})
