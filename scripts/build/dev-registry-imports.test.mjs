import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { renderRegistries, GENERATED_DEV_IMPORTS } from "../gates/lib/module-manifests.mjs"
import { registryOptionalImports } from "./dev-registry-imports.mjs"

test("matches generated registry targets exactly, including directory entries and literal dots", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dev-registry-imports-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, "dev-lazy.json")
  const generated = renderRegistries({
    host: [
      {
        id: "crew",
        file: "lib/crew/module.ts",
        value: {
          tools: { load: { $lazy: "./agent-tools" } },
          searchProviders: { $lazy: "./search" },
          prompts: { $lazy: "./crew.prompt" },
          builtinSeeds: { load: { $lazy: "./seed" } },
        },
      },
    ],
    ui: [],
  })
  writeFileSync(file, generated[GENERATED_DEV_IMPORTS])
  const patterns = registryOptionalImports(file)
  const matches = (path) => patterns.some((re) => re.test(path))
  assert.ok(matches("/src/lib/crew/agent-tools.ts"))
  assert.ok(matches("/src/lib/crew/agent-tools/index.tsx"))
  assert.ok(matches("/src/lib/crew/crew.prompt.ts"))
  assert.ok(!matches("/src/lib/crew/crew-prompt.ts"))
  assert.ok(!matches("/src/lib/crew/agent-tools-runtime.ts"))
  assert.ok(!matches("/src/lib/crew/seed.ts"))
  assert.ok(!matches("/src/lib/crew/search.ts"))
})
