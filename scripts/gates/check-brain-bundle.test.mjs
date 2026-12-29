import { execFileSync } from "node:child_process"
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { createContext } from "./convergence/counter.mjs"
import {
  FIRST_ANSWER_PACKAGES,
  FIRST_ANSWER_PATHS,
  brainClosureAudit,
  matchForbiddenPackage,
  matchForbiddenPath,
} from "./check-brain-bundle.mjs"

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), "brain-bundle-gate-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["./*"] } } })
  )
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel)
    mkdirSync(join(full, ".."), { recursive: true })
    writeFileSync(full, content)
  }
  return createContext(root)
}

test("matches forbidden local paths and UI packages", () => {
  assert.notEqual(matchForbiddenPath("components/ui/badge.tsx"), null)
  assert.notEqual(matchForbiddenPath("hooks/workflow/use-latest-run-outputs.ts"), null)
  assert.equal(matchForbiddenPath("lib/headless/i18n.ts"), null)

  assert.notEqual(matchForbiddenPackage("react"), null)
  assert.notEqual(matchForbiddenPackage("lucide-react"), null)
  assert.notEqual(matchForbiddenPackage("@dnd-kit/sortable"), null)
  assert.equal(matchForbiddenPackage("zod"), null)
})

test("flags static leaks into components/, hooks/, and UI packages with import chains", (t) => {
  const ctx = fixture(t, {
    "cli/src/serve/serve-command.ts": 'import { run } from "@/lib/demo"\nexport { run }\n',
    "lib/demo.ts":
      'import { badge } from "@/components/ui/badge"\nimport { toast } from "sonner"\nexport const run = () => [badge, toast]\n',
    "components/ui/badge.tsx": "export const badge = 1\n",
  })
  const report = brainClosureAudit(ctx, ["cli/src/serve/serve-command.ts"])
  assert.equal(report.violations.length, 2)
  assert.deepEqual(report.violations.map((v) => v.target).sort(), [
    "components/ui/badge.tsx",
    "sonner",
  ])
  assert.equal(report.violations[0].chain[0], "cli/src/serve/serve-command.ts")
})

test("allows type-only imports and dynamic import() boundaries", (t) => {
  const ctx = fixture(t, {
    "cli/src/serve/serve-command.ts":
      'import type { BadgeProps } from "@/components/ui/badge"\nexport async function lazy() { return [await import("sonner"), await import("@/i18n/messages/en.json")] }\nexport type X = BadgeProps\n',
    "components/ui/badge.tsx": "export interface BadgeProps { id: string }\n",
    "i18n/messages/en.json": '{"hello":"world"}\n',
  })
  const report = brainClosureAudit(ctx, ["cli/src/serve/serve-command.ts"])
  assert.deepEqual(report.violations, [])
})

test("flags forbidden static JSON imports across alias, relative, and workspace package paths", (t) => {
  const ctx = fixture(t, {
    "cli/src/serve/serve-command.ts":
      'import en from "@/i18n/messages/en.json"\nimport { lookup } from "@/packages/provider-types/src/lookup"\nimport catalog from "@cognia/plugin-contract/contract/catalog.json"\nimport lucide from "@/lib/icons/lucide-catalog.generated.json"\nexport const leak = [en, lookup, catalog, lucide]\n',
    "i18n/messages/en.json": '{"common":{}}\n',
    "packages/provider-types/src/lookup.ts":
      'import caps from "./models-dev-capabilities.json"\nexport const lookup = caps\n',
    "packages/provider-types/src/models-dev-capabilities.json": "{}\n",
    "lib/icons/lucide-catalog.generated.json": "{}\n",
    "packages/plugin-contract/package.json": JSON.stringify({
      name: "@cognia/plugin-contract",
      exports: { "./*": "./src/*.ts" },
    }),
    "packages/plugin-contract/contract/catalog.json": "{}\n",
  })
  const report = brainClosureAudit(ctx, ["cli/src/serve/serve-command.ts"])
  assert.deepEqual(report.violations.map((v) => v.target).sort(), [
    "i18n/messages/en.json",
    "lib/icons/lucide-catalog.generated.json",
    "packages/plugin-contract/contract/catalog.json",
    "packages/provider-types/src/models-dev-capabilities.json",
  ])
  const capViolation = report.violations.find(
    (v) => v.target === "packages/provider-types/src/models-dev-capabilities.json"
  )
  assert.deepEqual(capViolation?.chain, [
    "cli/src/serve/serve-command.ts",
    "packages/provider-types/src/lookup.ts",
    "packages/provider-types/src/models-dev-capabilities.json",
  ])
})

test("normalizes dot and parent segments in @/ and @cognia/ JSON imports so rules cannot be bypassed", (t) => {
  const ctx = fixture(t, {
    "cli/src/serve/serve-command.ts":
      'import a from "@/lib/../i18n/messages/en.json"\nimport b from "@/./i18n/messages/zh-CN.json"\nimport c from "@cognia/plugin-contract/src/../contract/catalog.json"\nexport const leak = [a, b, c]\n',
    "i18n/messages/en.json": "{}\n",
    "i18n/messages/zh-CN.json": "{}\n",
    "packages/plugin-contract/package.json": JSON.stringify({
      name: "@cognia/plugin-contract",
      exports: { "./*": "./src/*.ts" },
    }),
    "packages/plugin-contract/contract/catalog.json": "{}\n",
  })
  const report = brainClosureAudit(ctx, ["cli/src/serve/serve-command.ts"])
  assert.deepEqual(report.violations.map((v) => v.target).sort(), [
    "i18n/messages/en.json",
    "i18n/messages/zh-CN.json",
    "packages/plugin-contract/contract/catalog.json",
  ])
})

test("keeps heavy packages out of what the first session list waits for", (t) => {
  const entry = "lib/companion/desktop-write-source.ts"
  const rules = { pathRules: FIRST_ANSWER_PATHS, packageRules: FIRST_ANSWER_PACKAGES }
  const audit = (source) =>
    brainClosureAudit(
      fixture(t, {
        [entry]: source,
        "lib/guard.ts":
          'import { run } from "@/lib/workflow/runtime/orchestrator"\nexport const guard = run\n',
        "lib/workflow/runtime/orchestrator.ts":
          'import { format } from "date-fns"\nexport const run = format\n',
      }),
      [entry],
      rules
    )
  const eager = audit(
    'import { guard } from "@/lib/guard"\nimport { App } from "@octokit/app"\nexport const x = [guard, App]\n'
  )
  assert.deepEqual(eager.violations.map((v) => v.target).sort(), [
    "@octokit/app",
    "lib/workflow/runtime/orchestrator.ts",
  ])
  const onUse = audit('export const x = async () => (await import("@/lib/guard")).guard\n')
  assert.deepEqual(onUse.violations, [])
})

test("fails loudly when a configured Brain entry file does not exist", (t) => {
  const ctx = fixture(t, {
    "cli/src/serve/serve-command.ts": "export const ok = true\n",
  })
  const report = brainClosureAudit(ctx, [
    "cli/src/serve/serve-command.ts",
    "lib/headless/runtimes/missing-entry.ts",
  ])
  assert.equal(report.violations.length, 1)
  assert.equal(report.violations[0].kind, "missing-entry")
  assert.equal(report.violations[0].target, "lib/headless/runtimes/missing-entry.ts")
})

test("can be imported under node -e without process.argv[1]", () => {
  const moduleUrl = pathToFileURL(join(import.meta.dirname, "check-brain-bundle.mjs")).href
  const out = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { BRAIN_ENTRIES } from ${JSON.stringify(moduleUrl)}; console.log(BRAIN_ENTRIES.length)`,
    ],
    { encoding: "utf8" }
  )
  assert.equal(out.trim(), "2")
})
