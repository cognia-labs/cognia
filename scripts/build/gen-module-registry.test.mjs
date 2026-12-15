import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"

import {
  GENERATED_BUILTIN_SEEDS,
  GENERATED_FILES,
  GENERATED_HOST,
  GENERATED_RUNTIMES,
  GENERATED_TABLE_OWNERS,
} from "../gates/lib/module-manifests.mjs"
import { generateModuleRegistries } from "./gen-module-registry.mjs"

const MANIFEST = `import { defineHostModule } from "@/lib/modules/define"
export default defineHostModule({ id: "crew", kind: "module", stage: "beta" })
`

function tree(files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gen-module-registry-")))
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(root, dirname(file)), { recursive: true })
    writeFileSync(join(root, file), content)
  }
  return root
}

test("writes every registry, then leaves them alone when nothing changed", () => {
  const root = tree({ "lib/modules/define.ts": "", "lib/crew/module.ts": MANIFEST })
  try {
    const first = generateModuleRegistries({ root })
    assert.equal(first.ok, true)
    assert.deepEqual(first.stale.sort(), [...GENERATED_FILES].sort())
    assert.match(readFileSync(join(root, GENERATED_HOST), "utf8"), /HOST_MODULES = \[crewModule\]/)
    const written = statSync(join(root, GENERATED_HOST)).mtimeMs
    const second = generateModuleRegistries({ root })
    assert.deepEqual(second.stale, [])
    assert.equal(statSync(join(root, GENERATED_HOST)).mtimeMs, written)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("changing table claims invalidates only the ownership data and cannot use a computed value", () => {
  const file = "lib/crew/module.ts"
  const root = tree({ "lib/modules/define.ts": "", [file]: MANIFEST })
  try {
    assert.equal(generateModuleRegistries({ root }).ok, true)
    const setTables = (tables) =>
      writeFileSync(
        join(root, file),
        MANIFEST.replace('stage: "beta"', `stage: "beta", tables: ${tables}`)
      )
    setTables('["crewRoster"]')
    assert.deepEqual(generateModuleRegistries({ root, check: true }).stale, [
      GENERATED_TABLE_OWNERS,
    ])
    assert.deepEqual(generateModuleRegistries({ root }).stale, [GENERATED_TABLE_OWNERS])
    const owners = readFileSync(join(root, GENERATED_TABLE_OWNERS), "utf8")
    assert.match(owners, /"crewRoster","crew"/)
    setTables("getTables()")
    const result = generateModuleRegistries({ root })
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((error) => error.includes("manifest.tables: not data")))
    assert.equal(readFileSync(join(root, GENERATED_TABLE_OWNERS), "utf8"), owners)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("writes each host's runtime adapters into that host's registry only", () => {
  const root = tree({
    "lib/modules/define.ts": "",
    "lib/crew/module.ts": `import { defineHostModule } from "@/lib/modules/define"
export default defineHostModule({
  id: "crew",
  kind: "module",
  stage: "beta",
  runtimes: [
    {
      name: "crew-sync",
      criticality: "required",
      boot: "integrations",
      adapters: {
        brain: { module: "./runtime/brain", hosts: ["brain", "person-brain"] },
        desktop: "@/lib/crew/runtime/desktop",
      },
      absent: { mobile: "The phone keeps no crew roster." },
    },
  ],
})
`,
  })
  try {
    assert.equal(generateModuleRegistries({ root }).ok, true)
    const read = (host) => readFileSync(join(root, GENERATED_RUNTIMES[host]), "utf8")
    const brain = read("brain")
    assert.match(brain, /export const BRAIN_RUNTIMES: readonly BrainRuntimeEntry\[\] = \[/)
    assert.match(brain, /hosts: \["brain","person-brain"\],/)
    assert.match(brain, /load: \(\) => import\("@\/lib\/crew\/runtime\/brain"\),/)
    assert.doesNotMatch(brain, /desktop/)
    const desktop = read("desktop")
    assert.match(desktop, /boot: "integrations",/)
    assert.match(desktop, /load: \(\) => import\("@\/lib\/crew\/runtime\/desktop"\),/)
    assert.doesNotMatch(desktop, /runtime\/brain/)
    assert.match(read("mobile"), /export const MOBILE_RUNTIMES: readonly RendererRuntimeEntry\[\] = \[\]/)
    // The host-neutral registry holds the manifests, whose adapters are only specifiers.
    assert.doesNotMatch(readFileSync(join(root, GENERATED_HOST), "utf8"), /runtime\//)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("writes each seeding module's built-in seed file into the seed registry", () => {
  const root = tree({
    "lib/modules/define.ts": "",
    "lib/crew/module.ts": MANIFEST,
    "lib/goal/module.ts": `import { defineHostModule } from "@/lib/modules/define"
export default defineHostModule({
  id: "goal",
  kind: "module",
  stage: "stable",
  builtinSeeds: { load: () => import("./seed-templates") },
})
`,
    "lib/presets/module.ts": `import { defineHostModule } from "@/lib/modules/define"
export default defineHostModule({
  id: "presets",
  kind: "kernel",
  stage: "kernel",
  builtinSeeds: { load: () => import("./seed") },
})
`,
  })
  try {
    assert.equal(generateModuleRegistries({ root }).ok, true)
    const seeds = readFileSync(join(root, GENERATED_BUILTIN_SEEDS), "utf8")
    assert.match(seeds, /import type \{ ModuleBuiltinSeedsEntry \} from "@\/lib\/modules\/manifest-types"/)
    assert.match(seeds, /export const MODULE_BUILTIN_SEEDS: readonly ModuleBuiltinSeedsEntry\[\] = \[/)
    assert.ok(seeds.indexOf('module: "goal"') < seeds.indexOf('module: "presets"'))
    assert.match(seeds, /stage: "kernel",\n    load: \(\) => import\("@\/lib\/presets\/seed"\),/)
    assert.match(seeds, /load: \(\) => import\("@\/lib\/goal\/seed-templates"\),/)
    assert.doesNotMatch(seeds, /crew/)
    // The registry holds lazy imports only, so the data layer loads no module eagerly.
    assert.doesNotMatch(seeds, /^import \{/m)
    assert.deepEqual(generateModuleRegistries({ root, check: true }).stale, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("--check reports a stale registry without writing it", () => {
  const root = tree({ "lib/modules/define.ts": "", "lib/crew/module.ts": MANIFEST })
  try {
    const result = generateModuleRegistries({ root, check: true })
    assert.equal(result.ok, false)
    assert.equal(existsSync(join(root, GENERATED_HOST)), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a manifest that is not data stops the generator", () => {
  const root = tree({
    "lib/modules/define.ts": "",
    "lib/crew/module.ts": `import { defineHostModule } from "@/lib/modules/define"
const id = "crew"
export default defineHostModule({ id, kind: "module", stage: "beta" })
`,
  })
  try {
    const result = generateModuleRegistries({ root })
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((e) => e.startsWith("lib/crew/module.ts: line 2")))
    assert.equal(existsSync(join(root, GENERATED_HOST)), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("skips a partial checkout that has no module system yet", () => {
  const root = tree({ "package.json": "{}" })
  try {
    assert.deepEqual(generateModuleRegistries({ root }), {
      ok: true,
      skipped: true,
      stale: [],
      errors: [],
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
