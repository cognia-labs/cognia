import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createContext } from "./convergence/counter.mjs"
import {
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
      'import type { BadgeProps } from "@/components/ui/badge"\nexport async function lazy() { return import("sonner") }\nexport type X = BadgeProps\n',
    "components/ui/badge.tsx": "export interface BadgeProps { id: string }\n",
  })
  const report = brainClosureAudit(ctx, ["cli/src/serve/serve-command.ts"])
  assert.deepEqual(report.violations, [])
})
