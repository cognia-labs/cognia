import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import ts from "typescript"

import {
  BASELINE_FILE,
  HOST_FIELDS,
  MESSAGE_CATALOGS,
  OWNERSHIP_FILE,
  SETTINGS_SECTION_FIELDS,
  SLASH_COMMAND_FIELDS,
  UI_FIELDS,
  codeownerHandles,
  codeownersFor,
  compare,
  computeModules,
  cycleMembers,
  largestComponent,
  main,
  portsAskedFor,
  readManifest,
  runsAtLoad,
  settingsKeyUses,
  settingsViewCalls,
  tableAccesses,
  validateHostManifest,
  validateUiManifest,
  SIDECAR_PER_CALL_FILE,
} from "./check-modules.mjs"
import {
  BRAIN_PROFILES,
  EFFECT_FIELDS,
  GENERATED_CAPABILITIES,
  GENERATED_CONTEXT,
  GENERATED_DEV_IMPORTS,
  GENERATED_WORKFLOW_NODES,
  GENERATED_BUILTIN_SKILLS,
  GENERATED_BUILTIN_SEEDS,
  GENERATED_HOST,
  GENERATED_TASK_EXECUTORS,
  GENERATED_SYNC_HANDLERS,
  GENERATED_HOST_WRITE_COMMANDS,
  GENERATED_PLUGIN_API,
  GENERATED_PROMPTS,
  GENERATED_TOOLS,
  GENERATED_UI,
  MODULE_HOSTS,
  PORT_PROVISION_FIELDS,
  RUNTIME_BOOTS,
  RUNTIME_FIELDS,
  TOOL_CONSENTS,
  TOOL_DECLARATION_FIELDS,
  TOOL_EFFECTS,
  declaredPorts,
  portContractErrors,
  renderRegistries,
} from "./lib/module-manifests.mjs"
import { createContext } from "./convergence/counter.mjs"

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..")

function fixture(files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "modules-gate-")))
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(root, dirname(file)), { recursive: true })
    writeFileSync(join(root, file), typeof content === "string" ? content : JSON.stringify(content))
  }
  return root
}

const ownership = (subsystems, paths = []) => ({
  subsystems: Object.fromEntries(
    Object.entries(subsystems).map(([key, cls]) => [key, { class: cls }])
  ),
  paths,
})

const silent = { log() {}, error() {} }

function run(files) {
  const root = fixture(files)
  try {
    return computeModules(createContext(root))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ------------------------------------------------------------ manifests

function manifestFrom(source, helper = "defineHostModule") {
  const root = fixture({ "lib/x/module.ts": source })
  try {
    return readManifest(createContext(root), "lib/x/module.ts", helper)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("a data-only manifest reads as data, with lazy entries marked", () => {
  const { value, errors } = manifestFrom(`
import { defineHostModule } from "@/lib/modules/define"
export default defineHostModule({
  id: "x",
  kind: "module",
  stage: "beta",
  dependsOn: ["chat"],
  flags: { a: { default: false } },
  prompts: () => import("./prompts"),
} as const)
`)
  assert.deepEqual(errors, [])
  assert.deepEqual(value, {
    id: "x",
    kind: "module",
    stage: "beta",
    dependsOn: ["chat"],
    flags: { a: { default: false } },
    prompts: { $lazy: "./prompts" },
  })
})

test("a manifest that would run code at import is refused", () => {
  const { errors } = manifestFrom(`
import { defineHostModule } from "@/lib/modules/define"
import { DEFAULTS } from "./defaults"
const extra = 1
export default defineHostModule({ id: "x", kind: "module", stage: "beta", settings: DEFAULTS, owns: [...[]] })
`)
  assert.ok(errors.some((e) => e.includes("imports only { defineHostModule }")))
  assert.ok(errors.some((e) => e.includes("top level holds only")))
  assert.ok(errors.some((e) => e.includes("manifest.settings: not data")))
  assert.ok(errors.some((e) => e.includes("manifest.owns[0]: not data")))
})

test("validateHostManifest names unknown fields and broken identity", () => {
  const errors = validateHostManifest(
    { id: "y", kind: "plugin", stage: "kernel", ownes: [], acceptance: { realSmoke: "passed" } },
    "x"
  )
  assert.ok(errors.includes('unknown field "ownes"'))
  assert.ok(errors.includes('id "y" must equal its directory "x"'))
  assert.ok(errors.some((e) => e.startsWith("kind must be one of")))
  assert.ok(errors.some((e) => e.startsWith('stage "kernel" goes with kind "kernel"')))
  assert.ok(errors.some((e) => e.startsWith("acceptance.realSmoke")))
})

test("the gate's field lists match lib/modules/manifest-types.ts", () => {
  const source = readFileSync(join(REPO_ROOT, "lib/modules/manifest-types.ts"), "utf8")
  const file = ts.createSourceFile("manifest-types.ts", source, ts.ScriptTarget.Latest, true)
  const fields = (name) => {
    const declaration = file.statements.find(
      (statement) => ts.isInterfaceDeclaration(statement) && statement.name.text === name
    )
    return declaration.members.map((member) => member.name.text).sort()
  }
  assert.deepEqual([...HOST_FIELDS].sort(), fields("HostModuleManifest"))
  assert.deepEqual([...UI_FIELDS].sort(), fields("UiModuleManifest"))
  assert.deepEqual([...SLASH_COMMAND_FIELDS].sort(), fields("ModuleSlashCommand"))
  assert.deepEqual([...SETTINGS_SECTION_FIELDS].sort(), fields("ModuleSettingsSection"))
  assert.deepEqual([...RUNTIME_FIELDS].sort(), fields("ModuleRuntime"))
  assert.deepEqual([...EFFECT_FIELDS].sort(), fields("ModuleEffect"))
  assert.deepEqual([...PORT_PROVISION_FIELDS].sort(), fields("ModulePortProvision"))
  assert.deepEqual([...TOOL_DECLARATION_FIELDS].sort(), fields("ModuleToolDeclaration"))
  // The string unions the runtime vocabulary mirrors.
  const union = (text, name) =>
    [
      ...new RegExp(`type ${name}\\s*=([^\\n]*(?:\\n\\s*\\|[^\\n]*)*)`)
        .exec(text)[1]
        .matchAll(/"([^"]+)"/g),
    ]
      .map((match) => match[1])
      .sort()
  assert.deepEqual([...MODULE_HOSTS].sort(), union(source, "ModuleHost"))
  assert.deepEqual([...TOOL_CONSENTS].sort(), union(source, "ModuleToolConsent"))
  assert.deepEqual([...TOOL_EFFECTS].sort(), union(source, "ModuleToolEffect"))
  const headless = readFileSync(join(REPO_ROOT, "lib/headless/types.ts"), "utf8")
  assert.deepEqual([...BRAIN_PROFILES].sort(), union(headless, "HeadlessHost"))
  const boot = /type ModuleRuntimeBoot = Extract<[\s\S]*?>/.exec(source)[0]
  assert.deepEqual(
    [...RUNTIME_BOOTS].sort(),
    [...boot.matchAll(/"([^"]+)"/g)].map((match) => match[1]).sort()
  )
})

test("codeownerHandles reads every assigned handle and ignores comments", () => {
  const handles = codeownerHandles(
    "# * @nobody\n* @AstroAir @MaxQian888\n/lib/x.ts @team/x # trailing\n"
  )
  assert.deepEqual([...handles].sort(), ["@AstroAir", "@MaxQian888", "@team/x"])
})

test("codeownersFor applies GitHub's pattern rules and lets the last match win", () => {
  const text = [
    "* @default",
    "*.md @docs",
    "/lib/pet/ @pet",
    "lib/pet/legacy @legacy",
    "docs/* @top-docs",
    "**/fixtures/** @fixtures",
    "/lib/pet/nobody.ts",
    "/lib/crew/plan?.ts @plans",
  ].join("\n")
  const owners = (path) => [...codeownersFor(text, path)].sort()
  assert.deepEqual(owners("lib/chat/a.ts"), ["@default"])
  assert.deepEqual(owners("lib/chat/README.md"), ["@docs"])
  assert.deepEqual(owners("lib/pet/module.ts"), ["@pet"])
  assert.deepEqual(owners("lib/pet/legacy/old.ts"), ["@legacy"])
  assert.deepEqual(owners("docs/intro.ts"), ["@top-docs"])
  // A wildcard last segment matches at that depth only.
  assert.deepEqual(owners("docs/guide/intro.ts"), ["@default"])
  assert.deepEqual(owners("tests/e2e/fixtures/a/b.ts"), ["@fixtures"])
  // A rule without owners leaves the path to nobody.
  assert.deepEqual(owners("lib/pet/nobody.ts"), [])
  assert.deepEqual(owners("lib/crew/plan1.ts"), ["@plans"])
  assert.deepEqual(owners("lib/crew/plan12.ts"), ["@default"])
})

test("G1: a manifest owner must own the module's path, not merely appear in CODEOWNERS", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    ".github/CODEOWNERS": "* @MaxQian888\n/lib/pet/ @pet-team\n/lib/crew/ @crew-team\n",
    "lib/modules/define.ts": DEFINE,
    "lib/pet/module.ts": hostManifest("pet", 'owner: "@crew-team"'),
    "lib/crew/module.ts": hostManifest("crew", 'owner: "@crew-team"'),
  })
  const owners = result.errors.filter((error) => error.includes("CODEOWNERS"))
  assert.deepEqual(owners, [
    "lib/pet/module.ts: owner @crew-team does not own lib/pet/module.ts in .github/CODEOWNERS (it assigns @pet-team)",
  ])
})

// ------------------------------------------------------------ ownership

test("G1: every file needs a known owner, and a stale row is an error", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ chat: "kernel", gone: "module" }),
    "lib/chat/a.ts": "export const a = 1\n",
    "lib/orphan/b.ts": "export const b = 1\n",
  })
  assert.ok(
    result.errors.some((e) => e.startsWith('lib/orphan/b.ts: subsystem "orphan" has no owner'))
  )
  assert.ok(result.errors.some((e) => e.includes('"gone" owns no file')))
})

test("G1: a subsystem with a manifest must leave the table", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ pet: "module", modules: "kernel" }),
    "lib/modules/define.ts": "export const defineHostModule = (m) => m\n",
    "lib/pet/module.ts": `import { defineHostModule } from "@/lib/modules/define"
export default defineHostModule({ id: "pet", kind: "module", stage: "beta" })
`,
  })
  assert.ok(result.errors.some((e) => e.includes('"pet" has a manifest, so remove its row')))
})

test("G1: a manifest owner must be a CODEOWNERS handle, and a UI manifest needs a host manifest", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    ".github/CODEOWNERS": "* @MaxQian888\n",
    "lib/modules/define.ts": "export const defineHostModule = (m) => m\n",
    "lib/pet/module.ts": `import { defineHostModule } from "@/lib/modules/define"
export default defineHostModule({ id: "pet", kind: "module", stage: "beta", owner: "@stranger" })
`,
    "components/ghost/module.ui.ts": `import { defineUiModule } from "@/lib/modules/define"
export default defineUiModule({ id: "ghost" })
`,
  })
  assert.ok(result.errors.some((e) => e.includes("owner @stranger is not a handle")))
  assert.ok(
    result.errors.some((e) => e.includes('no host manifest lib/ghost/module.ts declares "ghost"'))
  )
  assert.ok(result.errors.some((e) => e.includes('subsystem "ghost" has no owner')))
})

test("G1: the longest path prefix wins", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ ai: "kernel", eval: "module" }, [
      { prefix: "lib/ai/eval/", owner: "eval", why: "split" },
    ]),
    "lib/ai/core.ts": "export const a = 1\n",
    "lib/ai/eval/run.ts": "export const b = 1\n",
  })
  assert.deepEqual(result.errors, [])
  assert.equal(result.owners.get("lib/ai/eval/run.ts").owner, "eval")
  assert.equal(result.owners.get("lib/ai/core.ts").owner, "ai")
})

test("G1: an override may split a directory off a module, never take its manifest", () => {
  const table = ownership({ modules: "kernel", chat: "kernel" }, [
    { prefix: "lib/pet/", owner: "chat", why: "takes the whole module" },
    { prefix: "components/crew/", owner: "chat", why: "takes the UI manifest" },
    { prefix: "lib/crew/legacy/", owner: "chat", why: "a split, which is fine" },
  ])
  const result = run({
    [OWNERSHIP_FILE]: table,
    "lib/modules/define.ts": DEFINE,
    "lib/chat/a.ts": "export const a = 1\n",
    "lib/pet/module.ts": hostManifest("pet"),
    "lib/pet/feed.ts": "export const feed = 1\n",
    "lib/crew/module.ts": hostManifest("crew"),
    "lib/crew/legacy/old.ts": "export const old = 1\n",
    "components/crew/module.ui.ts": `import { defineUiModule } from "@/lib/modules/define"
export default defineUiModule({ id: "crew" })
`,
  })
  const taken = result.errors.filter((error) => error.includes("owns its own manifest"))
  assert.deepEqual(taken.sort(), [
    `components/crew/module.ui.ts: the manifest of "crew" is owned by "chat" through components/crew/ (${OWNERSHIP_FILE}); a module owns its own manifest`,
    `lib/pet/module.ts: the manifest of "pet" is owned by "chat" through lib/pet/ (${OWNERSHIP_FILE}); a module owns its own manifest`,
  ])
  assert.equal(result.owners.get("lib/crew/legacy/old.ts").owner, "chat")
})

// ------------------------------------------------------------ direction

test("G2: the kernel importing a module is an edge; types and the reverse are not", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ chat: "kernel", pet: "module", settings: "shell" }),
    "lib/chat/a.ts": `import { p } from "@/lib/pet/p"\nimport type { T } from "@/lib/pet/t"\nexport const a = p\n`,
    "lib/pet/p.ts": `import { a } from "@/lib/chat/a"\nexport const p = 1\n`,
    "lib/pet/t.ts": "export type T = 1\n",
    "lib/pet/s.ts": `import { s } from "@/components/settings/s"\nexport const x = s\n`,
    "components/settings/s.ts": "export const s = 1\n",
    "components/chat/v.ts": `import { p } from "@/lib/pet/p"\nexport const v = p\n`,
  })
  assert.deepEqual(result.measures.direction, ["lib/chat/a.ts -> pet", "lib/pet/s.ts -> settings"])
  assert.equal(result.owners.get("components/chat/v.ts").node, "chat:ui")
})

test("G2: an import spelled with .js reaches the .ts source, as TypeScript resolves it", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ chat: "kernel", pet: "module" }),
    "lib/chat/a.ts": `import { p } from "@/lib/pet/p.js"\nexport const a = p\n`,
    "lib/chat/b.ts": `import { q } from "../pet/q.js"\nexport const b = q\n`,
    "lib/pet/p.ts": "export const p = 1\n",
    "lib/pet/q.tsx": "export const q = 1\n",
  })
  assert.deepEqual(result.measures.direction, ["lib/chat/a.ts -> pet", "lib/chat/b.ts -> pet"])
})

test("G2: a shell's listed contribution kit is not an edge; an unlisted shell file still is", () => {
  const table = ownership({ pet: "module", settings: "shell" })
  table.subsystems.settings.api = ["components/settings/common/block.tsx"]
  const result = run({
    [OWNERSHIP_FILE]: table,
    "components/pet/section.tsx": `import { Block } from "@/components/settings/common/block"
import { shell } from "@/components/settings/shell"
export const S = [Block, shell]
`,
    "components/settings/common/block.tsx": "export const Block = 1\n",
    "components/settings/shell.tsx": "export const shell = 1\n",
  })
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.measures.direction, ["components/pet/section.tsx -> settings"])
})

test("G2: only a module may import a shell's contribution kit; foundation and the kernel may not", () => {
  const table = ownership({ base: "foundation", chat: "kernel", pet: "module", settings: "shell" })
  table.subsystems.settings.api = ["components/settings/common/block.tsx"]
  const kit = `import { Block } from "@/components/settings/common/block"\nexport const S = Block\n`
  const result = run({
    [OWNERSHIP_FILE]: table,
    "lib/base/use.ts": kit,
    "lib/chat/use.ts": kit,
    "components/pet/section.tsx": kit,
    "components/settings/common/block.tsx": "export const Block = 1\n",
  })
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.measures.direction, [
    "lib/base/use.ts -> settings",
    "lib/chat/use.ts -> settings",
  ])
})

test("api files: owned by the row, never foundation's, and a kernel member lists only its UI", () => {
  const table = ownership({ pet: "module", settings: "shell", base: "foundation", chat: "kernel" })
  table.subsystems.pet.api = ["lib/pet/p.ts"]
  table.subsystems.settings.api = ["lib/pet/p.ts"]
  table.subsystems.base.api = ["lib/base/b.ts"]
  table.subsystems.chat.api = ["lib/chat/c.ts", "components/chat/v.tsx"]
  const result = run({
    [OWNERSHIP_FILE]: table,
    "lib/pet/p.ts": "export const p = 1\n",
    "lib/base/b.ts": "export const b = 1\n",
    "lib/chat/c.ts": "export const c = 1\n",
    "components/chat/v.tsx": "export const v = 1\n",
    "components/settings/s.ts": "export const s = 1\n",
  })
  assert.deepEqual(result.errors.sort(), [
    `${OWNERSHIP_FILE}: "base": only a shell, a module or a kernel member's UI lists \`api\` files, as a list`,
    `${OWNERSHIP_FILE}: "chat" lists api file lib/chat/c.ts, which is not in its UI module`,
    `${OWNERSHIP_FILE}: "settings" lists api file lib/pet/p.ts, which it does not own`,
  ])
})

// ------------------------------------------------------------ public API and declarations

const DEFINE = "export const defineHostModule = (m) => m\nexport const defineUiModule = (m) => m\n"
// These fixtures carry no generated registries (G5), so only G3/G4 errors are read.
const declarationErrors = (result) => result.errors.filter((error) => /^G[34] /.test(error))
const hostManifest = (id, fields = "") => `import { defineHostModule } from "@/lib/modules/define"
export default defineHostModule({ id: "${id}", kind: "module", stage: "beta"${fields ? `, ${fields}` : ""} })
`

test("G3: imports into or out of a manifest module reach only api files or types", () => {
  const table = ownership({ modules: "kernel", pet: "module", twin: "module", chat: "kernel" })
  table.subsystems.pet.api = ["lib/pet/public.ts"]
  const result = run({
    [OWNERSHIP_FILE]: table,
    "lib/modules/define.ts": DEFINE,
    "lib/crew/module.ts": hostManifest(
      "crew",
      'dependsOn: ["pet", "chat"], api: ["lib/crew/api.ts"]'
    ),
    "lib/crew/run.ts": `import { a } from "@/lib/pet/public"
import { b } from "@/lib/pet/private"
import type { T } from "@/types/pet/t"
import { v } from "@/components/chat/v"
export const run = [a, b, v]
`,
    "lib/crew/api.ts": "export const api = 1\n",
    "lib/crew/inner.ts": "export const inner = 1\n",
    "lib/pet/public.ts": "export const a = 1\n",
    "lib/pet/private.ts": "export const b = 1\n",
    "types/pet/t.ts": "export type T = 1\n",
    "components/chat/v.tsx": "export const v = 1\n",
    "lib/twin/use.ts": `import { api } from "@/lib/crew/api"
import { inner } from "@/lib/crew/inner"
import { b } from "@/lib/pet/private"
export const use = [api, inner, b]
`,
  })
  assert.deepEqual(declarationErrors(result), [])
  // twin -> pet is between two table subsystems, so G3 does not judge it yet.
  assert.deepEqual(result.measures.publicApi, [
    "lib/crew/run.ts -> components/chat/v.tsx",
    "lib/crew/run.ts -> lib/pet/private.ts",
    "lib/twin/use.ts -> lib/crew/inner.ts",
  ])
})

test("G3: an api file may forward one module but never be a barrel", () => {
  const table = ownership({ modules: "kernel", pet: "module" })
  table.subsystems.pet.api = ["lib/pet/shim.ts", "lib/pet/index.ts"]
  const result = run({
    [OWNERSHIP_FILE]: table,
    "lib/modules/define.ts": DEFINE,
    "lib/pet/shim.ts": `export * from "./impl"\n`,
    "lib/pet/index.ts": `export * from "./impl"\nexport { b } from "./other"\n`,
    "lib/pet/impl.ts": "export const a = 1\n",
    "lib/pet/other.ts": "export const b = 1\n",
  })
  assert.deepEqual(declarationErrors(result), [
    'G3 lib/pet/index.ts: "pet" lists a barrel as api (it re-exports lib/pet/impl.ts, lib/pet/other.ts); import those files directly and list them instead',
  ])
})

test("G3: a barrel is two or more re-exported modules, whatever else the file declares", () => {
  const table = ownership({ modules: "kernel", pet: "module" })
  table.subsystems.pet.api = ["lib/pet/padded.ts", "lib/pet/rebound.ts", "lib/pet/types.ts"]
  const result = run({
    [OWNERSHIP_FILE]: table,
    "lib/modules/define.ts": DEFINE,
    // Two re-exports and one local export: still a barrel.
    "lib/pet/padded.ts": `export * from "./impl"\nexport { b } from "./other"\nexport const local = 1\n`,
    // Imported bindings exported again count as re-exports.
    "lib/pet/rebound.ts": `import { a } from "./impl"\nimport other from "./other"\nexport { a }\nexport default other\n`,
    // Several re-exports of one module, beside its own code: a forwarder.
    "lib/pet/types.ts": `export type { A } from "./impl"\nexport { a } from "./impl"\nexport type Own = 1\n`,
    "lib/pet/impl.ts": "export const a = 1\nexport type A = 1\n",
    "lib/pet/other.ts": "export const b = 1\nexport default b\n",
  })
  assert.deepEqual(declarationErrors(result).sort(), [
    'G3 lib/pet/padded.ts: "pet" lists a barrel as api (it re-exports lib/pet/impl.ts, lib/pet/other.ts); import those files directly and list them instead',
    'G3 lib/pet/rebound.ts: "pet" lists a barrel as api (it re-exports lib/pet/impl.ts, lib/pet/other.ts); import those files directly and list them instead',
  ])
})

test("G3: passing on a package or types/** is not a barrel; two app files are", () => {
  const table = ownership({ modules: "kernel", pet: "module" })
  table.subsystems.pet.api = ["lib/pet/contract.ts", "lib/pet/mixed.ts", "lib/pet/twice.ts"]
  const result = run({
    [OWNERSHIP_FILE]: table,
    "lib/modules/define.ts": DEFINE,
    // A package, types/** and one app file: one app file, so a forwarder.
    "lib/pet/contract.ts": [
      'export type { Shape } from "@cognia/plugin-contract/types/pet"',
      'export type { T } from "@/types/pet/t"',
      'export { a } from "./impl"',
      'export { useState } from "react"',
      "",
    ].join("\n"),
    // One app file spelled two ways is still one file.
    "lib/pet/mixed.ts": `export { a } from "./impl"\nexport type { A } from "@/lib/pet/impl"\n`,
    // Two app files, one of them another module's: a barrel.
    "lib/pet/twice.ts": `export { a } from "./impl"\nexport { t } from "@/lib/twin/t"\n`,
    "lib/pet/impl.ts": "export const a = 1\nexport type A = 1\n",
    "lib/twin/t.ts": "export const t = 1\n",
    "types/pet/t.ts": "export type T = 1\n",
    "packages/plugin-contract/src/types/pet.ts": "export type Shape = 1\n",
  })
  assert.deepEqual(declarationErrors(result), [
    'G3 lib/pet/twice.ts: "pet" lists a barrel as api (it re-exports lib/pet/impl.ts, lib/twin/t.ts); import those files directly and list them instead',
  ])
})

test("G3/G4: a value read from types/<id>/ depends on <id>; a type-only import does not", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "lib/crew/module.ts": hostManifest("crew"),
    "lib/pet/module.ts": hostManifest("pet"),
    "lib/crew/run.ts": [
      'import type { Shape } from "@/types/pet/shape"',
      'import { PET_KINDS } from "@/types/pet/kinds"',
      "export const run = (shape: Shape) => [shape, PET_KINDS]",
      "",
    ].join("\n"),
    "types/pet/shape.ts": "export type Shape = 1\n",
    "types/pet/kinds.ts": 'export const PET_KINDS = ["cat"]\n',
  })
  assert.deepEqual(declarationErrors(result), [
    'G4 lib/crew/module.ts: "crew" imports module "pet" but its dependsOn does not name it',
  ])
  assert.deepEqual(result.measures.publicApi, ["lib/crew/run.ts -> types/pet/kinds.ts"])
})

test("G4: dependsOn names exactly the modules a manifest's files import", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel", pet: "module", twin: "module", ui: "shell" }),
    "lib/modules/define.ts": DEFINE,
    "lib/crew/module.ts": hostManifest("crew", 'dependsOn: ["twin", "ui"]'),
    "lib/crew/run.ts": `import { p } from "@/lib/pet/p"\nimport type { T } from "@/types/twin/t"\nexport const run = p\n`,
    "lib/pet/p.ts": "export const p = 1\n",
    "types/twin/t.ts": "export type T = 1\n",
    "lib/twin/x.ts": "export const x = 1\n",
    "components/ui/s.tsx": "export const s = 1\n",
  })
  assert.deepEqual(declarationErrors(result), [
    'G4 lib/crew/module.ts: dependsOn names "twin", which no file of "crew" imports',
    'G4 lib/crew/module.ts: dependsOn names "ui", a shell; only modules are depended on',
    'G4 lib/crew/module.ts: "crew" imports module "pet" but its dependsOn does not name it',
  ])
})

const APP_SETTINGS = `export interface AppSettings {\n  id: "singleton"\n  crewMode?: string\n  petName?: string\n  voice?: string\n}\n`
const uiWithSection = (id, section = id) =>
  `import { defineUiModule } from "@/lib/modules/define"\nexport default defineUiModule({ id: "${id}", settingsSections: [{ id: "${section}" }] })\n`

test("G4: declared tables and settings keys exist, are touched, and have one owner", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({
      modules: "kernel",
      "data-governance": "foundation",
      "settings-store": "kernel",
    }),
    "lib/modules/define.ts": DEFINE,
    "lib/data-governance/table-catalog.ts": `export const CORE_TABLE_NAMES = ["crews", "notes", "pets"] as const\n`,
    "packages/plugin-contract/src/types/agent-config/index.ts": APP_SETTINGS,
    "lib/crew/module.ts": hostManifest(
      "crew",
      'tables: ["crews", "notes", "ghosts"], settings: { keys: ["crewMode", "petName", "nope", "id"] }'
    ),
    "components/crew/module.ui.ts": uiWithSection("crew"),
    "lib/crew/run.ts": `export const run = (db, settings) => [db.crews.toArray(), db.table("notes"), settings.crewMode, settings.id]\n`,
    "lib/pet/module.ts": hostManifest(
      "pet",
      'tables: ["crews"], settings: { keys: ["petName"], section: "den" }'
    ),
    "components/pet/module.ui.ts": uiWithSection("pet"),
    "lib/pet/run.ts": `export const run = (db, { petName }) => [db.crews, petName]\n`,
  })
  assert.deepEqual(declarationErrors(result).sort(), [
    'G4 lib/crew/module.ts: declares settings key "nope", which no file of "crew" touches',
    'G4 lib/crew/module.ts: declares settings key "petName", which no file of "crew" touches',
    'G4 lib/crew/module.ts: declares table "ghosts", which no file of "crew" touches',
    'G4 lib/crew/module.ts: settings key "id" is not in AppSettings (packages/plugin-contract/src/types/agent-config/index.ts)',
    'G4 lib/crew/module.ts: settings key "nope" is not in AppSettings (packages/plugin-contract/src/types/agent-config/index.ts)',
    'G4 lib/crew/module.ts: table "ghosts" is not in CORE_TABLE_NAMES (lib/data-governance/table-catalog.ts)',
    'G4 lib/pet/module.ts: settings key "petName" is also claimed by "crew"',
    'G4 lib/pet/module.ts: settings keys belong to section "den", which components/pet/module.ui.ts does not declare in `settingsSections`',
    'G4 lib/pet/module.ts: table "crews" is also claimed by "crew"',
  ])
})

test("G4: a key the module's engine package reads counts as touched", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "packages/plugin-contract/src/types/agent-config/index.ts": APP_SETTINGS,
    "lib/voice/module.ts": hostManifest("voice", 'settings: { keys: ["voice", "crewMode"] }'),
    "components/voice/module.ui.ts": uiWithSection("voice"),
    "lib/voice/play.ts": `import { speak } from "@cognia/speaker/engine"\nexport const play = speak\n`,
    "packages/speaker/src/engine.ts": `export const speak = (settings) => settings.voice\n`,
  })
  assert.deepEqual(declarationErrors(result), [
    'G4 lib/voice/module.ts: declares settings key "crewMode", which no file of "voice" touches',
  ])
})

test("G4: only a manifest module defines a settings view, over its own manifest's keys", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel", "settings-store": "kernel", chat: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "packages/plugin-contract/src/types/agent-config/index.ts": APP_SETTINGS,
    "stores/settings/view.ts": "export const defineSettingsView = (keys) => keys\n",
    "lib/crew/module.ts": hostManifest("crew", 'settings: { keys: ["crewMode"] }'),
    "components/crew/module.ui.ts": uiWithSection("crew"),
    "lib/crew/settings.ts": `import { defineSettingsView } from "@/stores/settings/view"
import crewModule from "./module"
export const crewSettingsView = defineSettingsView(crewModule.settings.keys)
export const mode = (s) => s.crewMode
`,
    "lib/crew/other.ts": `import { defineSettingsView } from "@/stores/settings/view"
export const view = defineSettingsView(["crewMode"])
`,
    "lib/pet/module.ts": hostManifest("pet"),
    "lib/pet/settings.ts": `import { defineSettingsView } from "@/stores/settings/view"
import crewModule from "@/lib/crew/module"
export const view = defineSettingsView(crewModule.settings.keys)
`,
    "lib/chat/settings.ts": `import { defineSettingsView } from "@/stores/settings/view"
export const view = defineSettingsView(["petName"])
`,
  })
  assert.deepEqual(
    declarationErrors(result)
      .filter((e) => e.includes("settings view") || e.includes("defineSettingsView"))
      .sort(),
    [
      'G4 lib/chat/settings.ts: defines a settings view, but "chat" declares no `settings.keys` in a manifest',
      "G4 lib/crew/other.ts: defineSettingsView takes its own manifest's keys, `defineSettingsView(<module>.settings.keys)` with <module> imported from lib/crew/module.ts",
      'G4 lib/pet/settings.ts: defines a settings view, but "pet" declares no `settings.keys` in a manifest',
    ]
  )
})

test("G4: another file that reaches the settings and names a claimed key is a settingsAccess entry", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({
      modules: "kernel",
      "settings-store": "kernel",
      chat: "kernel",
      db: "kernel",
    }),
    "lib/modules/define.ts": DEFINE,
    "packages/plugin-contract/src/types/agent-config/index.ts": APP_SETTINGS,
    "stores/settings/index.ts": "export const useSettingsStore = 1\n",
    "stores/settings/view.ts": "export const defineSettingsView = (keys) => keys\n",
    "lib/db/settings.ts": "export const getSettings = () => ({ crewMode: 1 })\n",
    "lib/crew/module.ts": hostManifest("crew", 'settings: { keys: ["crewMode"] }'),
    "components/crew/module.ui.ts": uiWithSection("crew"),
    "lib/crew/run.ts": `import { useSettingsStore } from "@/stores/settings"\nexport const run = () => useSettingsStore.settings.crewMode\n`,
    "lib/chat/read.ts": `import { useSettingsStore } from "@/stores/settings"\nexport const read = (s) => [s.crewMode, s.petName]\n`,
    "lib/chat/write.ts": `import { getSettings } from "@/lib/db/settings"\nexport const write = (save) => save({ crewMode: getSettings()["crewMode"] })\n`,
    "lib/chat/unrelated.ts": `export const other = (s) => s.crewMode\n`,
    "lib/chat/message.ts": `import { useSettingsStore } from "@/stores/settings"\nexport const m = "crewMode"\n`,
  })
  assert.deepEqual(result.measures.settingsAccess, [
    "lib/chat/read.ts -> crewMode",
    "lib/chat/write.ts -> crewMode",
  ])
})

test("settingsKeyUses reads property, destructuring, object-literal and element keys, not strings", () => {
  const source = `
const { ttsRate, voice: v } = settings
save({ ttsEnabled: true, ttsPitch })
const x = settings.ttsVolume + settings["ttsAutoPlay"]
log("ttsProvider")
`
  assert.deepEqual(
    [...settingsKeyUses(astOf(source))].filter((n) => n.startsWith("tts") || n === "voice").sort(),
    ["ttsAutoPlay", "ttsEnabled", "ttsPitch", "ttsRate", "ttsVolume", "voice"]
  )
})

test("settingsViewCalls tells its own manifest's keys from anything else", () => {
  const source = `import speechModule from "./module"
import other from "./other"
export const a = defineSettingsView(speechModule.settings.keys)
export const b = defineSettingsView(["ttsRate"])
export const c = defineSettingsView(other.keys)
export const d = defineSettingsView(unknown.settings.keys)
`
  assert.deepEqual(settingsViewCalls(astOf(source)), [
    { manifest: "./module" },
    { other: true },
    { other: true },
    { other: true },
  ])
})

function astOf(source) {
  return ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true)
}

test("tableAccesses reads the Dexie spellings and nothing else", () => {
  const source = `
const db = getDb()
export const reads = [
  db.crews.toArray(),
  this.db.notes,
  getDb().pets.get(1),
  rawDb().logs,
  tx.table("runs"),
  other.sessions,
  db,
  getOther().tasks,
  tx.table(name),
]
`
  assert.deepEqual([...tableAccesses(astOf(source))].sort(), [
    "crews",
    "logs",
    "notes",
    "pets",
    "runs",
  ])
})

/** A tree where "crew" claims tables and the data layer serves several modules. */
function tableTree(extra = {}) {
  return {
    [OWNERSHIP_FILE]: ownership({
      modules: "kernel",
      "data-governance": "foundation",
      db: "foundation",
      chat: "kernel",
      twin: "module",
    }),
    "lib/modules/define.ts": DEFINE,
    "lib/data-governance/table-catalog.ts": `export const CORE_TABLE_NAMES = ["crews", "notes", "pets", "runs"] as const\n`,
    "lib/crew/module.ts": hostManifest("crew", 'tables: ["crews", "notes"]'),
    "lib/crew/run.ts": `import { notes } from "@/lib/db/notes"\nimport { both } from "@/lib/db/both"\nexport const run = () => [getDb().crews, notes, both]\n`,
    // Reaches "notes" for crew (and twin), so crew's claim is touched.
    "lib/db/notes.ts": `import { inner } from "./inner"\nexport const notes = () => [getDb().notes.toArray(), inner]\n`,
    // Only another data module uses it: it stays in the data layer.
    "lib/db/inner.ts": `export const inner = 1\n`,
    // Two modules use it: it is shared.
    "lib/db/both.ts": `export const both = () => getDb().runs\n`,
    "lib/pet/module.ts": hostManifest("pet"),
    "lib/pet/run.ts": `import { both } from "@/lib/db/both"\nimport { pets } from "@/lib/db/pets"\nexport const run = (db) => [db.crews, db.pets, both, pets]\n`,
    // Only pet uses it, and pet has a manifest: it must claim it.
    "lib/db/pets.ts": `export const pets = () => getDb().pets\n`,
    // A module without a manifest using a data module alone is only counted.
    "lib/twin/run.ts": `import { notes } from "@/lib/db/notes"\nimport { solo } from "@/lib/db/solo"\nexport const run = () => [notes, solo, getDb().notes]\n`,
    "lib/db/solo.ts": `export const solo = 1\n`,
    // The data layer and the kernel are not judged.
    "lib/db/backup.ts": `export const all = () => [getDb().crews, getDb().notes]\n`,
    "lib/chat/clear.ts": `export const clear = () => getDb().crews.clear()\n`,
    ...extra,
  }
}

test("G4: a module touches a claimed table through a data module it imports", () => {
  const result = run(tableTree())
  assert.ok(
    !declarationErrors(result).some((error) => error.startsWith("G4 lib/crew/module.ts")),
    declarationErrors(result).join("\n")
  )
})

test("G4: a data module only one manifest module uses must be claimed by it", () => {
  const result = run(tableTree())
  assert.deepEqual(
    declarationErrors(result).filter((error) => error.startsWith("G4 lib/db/")),
    [
      'G4 lib/db/pets.ts: only "pet" uses this data module; claim it in lib/pet/module.ts `owns` (or move it under lib/pet/)',
    ]
  )
  const claimed = run(
    tableTree({
      "lib/pet/module.ts": hostManifest("pet", 'owns: ["lib/pet/", "lib/db/pets.ts"]'),
    })
  )
  assert.deepEqual(
    declarationErrors(claimed).filter((error) => error.startsWith("G4 lib/db/")),
    []
  )
})

test("G4: another module's direct access to a claimed table is measured; the data layer and kernel are not", () => {
  const result = run(tableTree())
  assert.deepEqual(result.measures.tableAccess, [
    "lib/pet/run.ts -> crews",
    "lib/twin/run.ts -> notes",
  ])
  assert.equal(result.measures.size.tables, 4)
  assert.equal(result.measures.size.unclaimedTables, 2)
  // solo (twin alone) and pets (pet alone); inner is only the data layer's.
  assert.equal(result.measures.size.singleUserDataModules, 2)
})

// ------------------------------------------------------------ generation

const HOST_MANIFEST = `import { defineHostModule } from "@/lib/modules/define"
export default defineHostModule({
  id: "crew",
  kind: "module",
  stage: "beta",
  searchProviders: () => import("./search"),
  slashCommands: [{ name: "crew", description: "Talk to the crew.", load: () => import("./slash") }],
})
`
const UI_MANIFEST = `import { defineUiModule } from "@/lib/modules/define"
export default defineUiModule({
  id: "crew",
  settingsSections: [
    {
      id: "crew",
      group: "agents",
      icon: "Users",
      label: "crew.settingsSection.label",
      description: "crew.settingsSection.description",
      load: () => import("./section"),
    },
  ],
})
`

function moduleTree(extra = {}) {
  const registries = renderRegistries({
    host: [
      {
        id: "crew",
        file: "lib/crew/module.ts",
        value: {
          searchProviders: { $lazy: "./search" },
          slashCommands: [{ load: { $lazy: "./slash" } }],
        },
      },
    ],
    ui: [
      {
        id: "crew",
        file: "components/crew/module.ui.ts",
        value: { settingsSections: [{ load: { $lazy: "./section" } }] },
      },
    ],
  })
  return {
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": `import type { X } from "./manifest-types"\nexport const defineHostModule = (m) => m\n`,
    "lib/modules/manifest-types.ts": "export type X = 1\n",
    "lib/crew/module.ts": HOST_MANIFEST,
    "lib/crew/search.ts": "export const searchProviders = []\n",
    "lib/crew/slash.ts": "export const run = () => {}\n",
    "components/crew/module.ui.ts": UI_MANIFEST,
    "components/crew/section.tsx": "export default function Section() { return null }\n",
    ...registries,
    ...extra,
  }
}

test("G5: current generated registries pass, and they are not owned source files", () => {
  const result = run(moduleTree())
  assert.deepEqual(result.errors, [])
  assert.equal(result.owners.has(GENERATED_HOST), false)
  assert.equal(result.owners.has(GENERATED_DEV_IMPORTS), false)
  assert.equal(result.owners.get("lib/crew/module.ts").owner, "crew")
})

test("G5: a missing or hand-edited registry is an error", () => {
  const missing = moduleTree()
  delete missing[GENERATED_UI]
  assert.ok(run(missing).errors.some((e) => e.startsWith(`${GENERATED_UI} is missing`)))
  const edited = moduleTree({ [GENERATED_HOST]: "export const HOST_MODULES = [] as const\n" })
  assert.ok(run(edited).errors.some((e) => e.startsWith(`${GENERATED_HOST} differs from what`)))
  const stale = moduleTree({ [GENERATED_DEV_IMPORTS]: "[]\n" })
  assert.ok(
    run(stale).errors.some((e) => e.startsWith(`${GENERATED_DEV_IMPORTS} differs from what`))
  )
})

test("G5: contributions are checked for shape, icon and clashes between modules", () => {
  const badUi = UI_MANIFEST.replace('icon: "Users"', 'icon: "users-round-x"').replace(
    'label: "crew.settingsSection.label"',
    'label: "crewLabel"'
  )
  const result = run(
    moduleTree({
      "packages/plugin-contract/src/lib/icons/lucide-icon-names.generated.json": {
        iconNames: ["Users"],
        exportNames: {},
      },
      "components/crew/module.ui.ts": badUi,
      "lib/other/module.ts": HOST_MANIFEST.replace('id: "crew"', 'id: "other"'),
      "lib/other/search.ts": "export const searchProviders = []\n",
      "lib/other/slash.ts": "export const run = () => {}\n",
    })
  )
  assert.ok(result.errors.some((e) => e.includes('icon "users-round-x" is not a Lucide icon name')))
  assert.ok(result.errors.some((e) => e.includes("label is a full i18n key")))
  assert.ok(
    result.errors.some((e) => e.includes('slash command /crew is also contributed by "crew"'))
  )
})

test("G5: a welcome starter's keys resolve in every locale's message catalog", () => {
  const ui = UI_MANIFEST.replace(
    "settingsSections: [",
    `welcomeStarters: [
    {
      id: "brief",
      icon: "Users",
      title: "crew.welcomeStarters.brief.title",
      prompt: "crew.welcomeStarters.brief.prompt",
      context: "any",
      order: 35,
    },
  ],
  settingsSections: [`
  )
  const catalog = (withPrompt) => ({
    crew: {
      welcomeStarters: {
        brief: { title: "Brief the crew", ...(withPrompt ? { prompt: "Brief the crew on…" } : {}) },
      },
    },
  })
  const starterErrors = (extra) =>
    run(moduleTree({ "components/crew/module.ui.ts": ui, ...extra })).errors.filter((e) =>
      e.includes("welcomeStarters")
    )
  assert.deepEqual(
    starterErrors({
      [MESSAGE_CATALOGS.en]: catalog(true),
      [MESSAGE_CATALOGS["zh-CN"]]: catalog(false),
    }),
    [
      'components/crew/module.ui.ts: welcomeStarters[0].prompt "crew.welcomeStarters.brief.prompt" has no zh-CN message',
    ]
  )
  assert.deepEqual(
    starterErrors({
      [MESSAGE_CATALOGS.en]: catalog(true),
      [MESSAGE_CATALOGS["zh-CN"]]: catalog(true),
    }),
    []
  )
  // A tree without the generated catalogs checks the shape only.
  assert.deepEqual(starterErrors({}), [])
  // A setting is checked against the AppSettings declaration, including nested fields
  // and inline `import("...").External` types (which stay open for nested paths).
  const nestedAppSettings = `${APP_SETTINGS.replace(
    "}",
    '  crewConfig?: { enabled?: boolean }\n  extConfig?: import("./ext").ExtSettings\n}'
  )}`
  const withSetting = (setting) =>
    run(
      moduleTree({
        "components/crew/module.ui.ts": ui.replace(
          'context: "any",',
          `context: "any",\n      setting: "${setting}",`
        ),
        "packages/plugin-contract/src/types/agent-config/index.ts": nestedAppSettings,
      })
    ).errors.filter((e) => e.includes("welcomeStarters"))
  assert.deepEqual(withSetting("crewMode"), [])
  assert.deepEqual(withSetting("crewConfig.enabled"), [])
  assert.deepEqual(withSetting("extConfig.enabled"), [])
  assert.deepEqual(withSetting("crewConfig.enabld"), [
    'components/crew/module.ui.ts: welcomeStarters[0].setting "crewConfig.enabld" is not an AppSettings path',
  ])
  assert.deepEqual(withSetting("crewBriefs.enabled"), [
    'components/crew/module.ui.ts: welcomeStarters[0].setting "crewBriefs.enabled" does not start at an AppSettings key',
  ])
})

const NAV_ENTRY = {
  id: "crew",
  route: "/crew",
  label: "crew.nav.label",
  icon: "Users",
  spotIcon: "agent-teams",
  group: "feature",
  category: "agents",
}
const VOCABULARY = {
  iconNames: new Set(["Users"]),
  spotIconNames: new Set(["agent-teams"]),
  extensionPoints: new Set(["chat.header"]),
}

test("validateHostManifest checks nav entries against the catalog's vocabulary", () => {
  const nav = (entry) =>
    validateHostManifest(
      { id: "crew", kind: "module", stage: "beta", nav: [entry] },
      "crew",
      VOCABULARY
    )
  assert.deepEqual(nav(NAV_ENTRY), [])
  assert.deepEqual(
    nav({
      ...NAV_ENTRY,
      after: "agents",
      goMenuAfter: "plugins",
      aliases: "crew.nav.aliases",
      fullViewport: true,
      mobileShortcut: { after: "twin" },
    }),
    []
  )
  const errors = nav({
    ...NAV_ENTRY,
    id: "Crew",
    route: "crew",
    label: "crewLabel",
    aliases: "crewAliases",
    icon: "users-x",
    spotIcon: "crew-art",
    group: "main",
    category: "work",
    fullViewport: "yes",
    badge: 1,
    mobileShortcut: { after: 3, size: "s" },
  })
  for (const expected of [
    'unknown field "badge"',
    "nav[0].id is lower-case kebab",
    'nav[0].route is a top-level route ("/x")',
    "nav[0].label is a full i18n key",
    "nav[0].aliases is a full i18n key",
    'nav[0].icon "users-x" is not a Lucide icon name',
    "nav[0].group is one of feature, auxiliary",
    "nav[0].category is one of explore, agents, spaces, insights, system, you",
    "nav[0].fullViewport is true or false",
    'nav[0].mobileShortcut: unknown field "size"',
    'nav[0].spotIcon "crew-art" is not a MobileSpotIconName',
    "nav[0].mobileShortcut.after is text",
  ])
    assert.ok(
      errors.some((e) => e.includes(expected)),
      `${expected} in ${errors.join("; ")}`
    )
  assert.ok(
    validateHostManifest(
      { id: "crew", kind: "module", stage: "beta", nav: [NAV_ENTRY, NAV_ENTRY] },
      "crew"
    ).includes('nav[1].id "crew" is listed twice')
  )
})

test("validateHostManifest checks runtimes: identity, adapters per host, and why a host has none", () => {
  const runtimes = (list) =>
    validateHostManifest({ id: "crew", kind: "module", stage: "beta", runtimes: list }, "crew")
  assert.deepEqual(
    runtimes([
      {
        name: "crew-sync",
        criticality: "required",
        boot: "knowledge-agents",
        adapters: {
          brain: { module: "./runtime/sync", hosts: ["brain", "person-brain"] },
          desktop: "./runtime/sync",
          mobile: "@/lib/crew/runtime/sync",
        },
      },
      {
        name: "crew-watch",
        criticality: "optional",
        adapters: { desktop: "./runtime/watch" },
        absent: { brain: "Watches the desktop's window focus.", mobile: "No windows." },
      },
    ]),
    []
  )
  const errors = runtimes([
    {
      name: "Crew Sync",
      criticality: "sometimes",
      boot: "later",
      order: 1,
      adapters: {
        brain: { module: "crew-runtime", hosts: ["desktop"] },
        desktop: () => {},
        tv: "./x",
      },
      absent: { desktop: "has one anyway" },
    },
    { name: "crew-watch", criticality: "optional", adapters: {} },
    {
      name: "crew-watch",
      criticality: "optional",
      adapters: { brain: { module: "./b", hosts: [] } },
    },
    {
      name: "crew-boot",
      criticality: "optional",
      boot: "integrations",
      adapters: { brain: { module: "./b", hosts: ["brain"] } },
      absent: { desktop: "x", mobile: "y" },
    },
  ])
  for (const expected of [
    'runtimes[0]: unknown field "order"',
    "runtimes[0].name is lower-case kebab",
    "runtimes[0].criticality is one of required, optional",
    "runtimes[0].boot is one of core-chat, workflow-automation, integrations, knowledge-agents",
    'runtimes[0].adapters: unknown field "tv"',
    'runtimes[0].adapters.brain.module is a "./…" or "@/…" module specifier',
    "runtimes[0].adapters.brain.hosts lists the brain profiles it starts on (brain, person-brain)",
    'runtimes[0].adapters.desktop is a "./…" or "@/…" module specifier',
    "runtimes[0].absent.desktop explains a host that has an adapter",
    "runtimes[0] has no mobile adapter; say why in absent.mobile",
    "runtimes[1].adapters names at least one host",
    "runtimes[1] has no brain adapter; say why in absent.brain",
    'runtimes[2].name "crew-watch" is listed twice',
    "runtimes[2].adapters.brain.hosts lists the brain profiles it starts on (brain, person-brain)",
    "runtimes[3].boot orders renderer runtimes; it has no desktop or mobile adapter",
  ])
    assert.ok(errors.includes(expected), `missing: ${expected}\n${errors.join("\n")}`)
})

test("validateUiManifest checks effects: named once each, loaded lazily", () => {
  const effects = (list) => validateUiManifest({ id: "crew", effects: list }, "crew")
  assert.deepEqual(effects([{ name: "crew-title", load: { $lazy: "./title" } }]), [])
  const errors = effects([
    { name: "crew-title", load: "./title" },
    { name: "crew-title", load: { $lazy: "./title" }, when: "always" },
    { name: "Title", load: { $lazy: "./x" } },
  ])
  for (const expected of [
    'effects[1]: unknown field "when"',
    'effects[1].name "crew-title" is listed twice',
    "effects[2].name is lower-case kebab",
  ])
    assert.ok(errors.includes(expected), `missing: ${expected}\n${errors.join("\n")}`)
  assert.ok(errors.some((error) => error.startsWith("effects[0].load is a lazy entry")))
})

/** A port contract file: an interface, and its own id added to `map`. */
const contract = (id, map = "PortMap") =>
  `export interface Port { x: 1 }\ndeclare module "@/lib/modules/ports" {\n  interface ${map} {\n    "${id}": Port\n  }\n}\n`

test("G5: a port contract imports packages, types/**, foundation and kernel code only", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({
      modules: "kernel",
      utils: "foundation",
      pet: "module",
      shell: "shell",
    }),
    "lib/modules/define.ts": DEFINE,
    "types/modules/ports/pet.ts": [
      'import type { Mood } from "@/types/pet/mood"',
      'import type { Clock } from "@/lib/utils/clock"',
      'import type { Registry } from "@/lib/modules/registry"',
      'import type { Shape } from "@cognia/pet-contract/shape"',
      'import type { Brain } from "@/lib/pet/brain"',
      'import type { Frame } from "@/components/shell/frame"',
      contract("pet"),
    ].join("\n"),
    "types/pet/mood.ts": "export type Mood = 1\n",
    "lib/utils/clock.ts": "export type Clock = 1\n",
    "lib/modules/registry.ts": "export type Registry = 1\n",
    "lib/pet/brain.ts": "export type Brain = 1\n",
    "components/shell/frame.tsx": "export type Frame = 1\n",
  })
  assert.deepEqual(
    result.errors.filter((e) => e.includes("the port contract imports")),
    [
      'G5 types/modules/ports/pet.ts: the port contract imports lib/pet/brain.ts, code of the module "pet"; declare the shape in the contract, a package or types/**',
      'G5 types/modules/ports/pet.ts: the port contract imports components/shell/frame.tsx, code of the shell "shell"; declare the shape in the contract, a package or types/**',
    ]
  )
})

test("G2: a types/** file reads runtime values only from types/** and packages", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ subscription: "kernel", utils: "foundation", pet: "module" }),
    "types/subscription/presets.ts": [
      'import { getProvider } from "@/lib/subscription/registry"',
      'import type { Plan } from "@/lib/subscription/plan"',
      'import { type Tier, type Seat } from "@/lib/subscription/tier"',
      'import { CURRENCIES } from "@/types/subscription/currency"',
      'import { slug } from "@cognia/strings/slug"',
      'export { clamp } from "@/lib/utils/clamp"',
      "export type Preset = ReturnType<typeof getProvider> & Plan & Tier & Seat & typeof CURRENCIES",
      'export const load = () => import("@/lib/pet/brain")',
      'export type Brain = import("@/lib/pet/brain").Brain',
      "export const id = slug",
    ].join("\n"),
    "types/subscription/currency.ts": "export const CURRENCIES = []\n",
    "lib/subscription/registry.ts": "export function getProvider() { return 1 }\n",
    "lib/subscription/plan.ts": "export type Plan = 1\n",
    "lib/subscription/tier.ts": "export type Tier = 1\nexport type Seat = 1\n",
    "lib/utils/clamp.ts": "export const clamp = 1\n",
    "lib/pet/brain.ts": "export type Brain = 1\n",
  })
  assert.deepEqual(
    result.errors.filter((e) => e.includes("types/** reads a runtime value")),
    [
      "G2 types/subscription/presets.ts: types/** reads a runtime value from lib/subscription/registry.ts; move the code that needs it out of types/, beside lib/subscription/registry.ts",
      "G2 types/subscription/presets.ts: types/** reads a runtime value from lib/utils/clamp.ts; move the code that needs it out of types/, beside lib/utils/clamp.ts",
      "G2 types/subscription/presets.ts: types/** reads a runtime value from lib/pet/brain.ts; move the code that needs it out of types/, beside lib/pet/brain.ts",
    ]
  )
})

test("declaredPorts reads one port per contract file under types/modules/ports/", () => {
  const sources = {
    "types/modules/ports/speech.ts": contract("speech"),
    "types/modules/ports/ocr.ts": contract("ocr"),
    "types/modules/ports/speech.test.ts": contract("speech"),
    "types/modules/ports/nested/x.ts": contract("x"),
    "types/modules/other.ts": contract("other"),
  }
  assert.deepEqual(
    [...declaredPorts(Object.keys(sources), (file) => sources[file]).keys()].sort(),
    ["ocr", "speech"]
  )
})

test("a contract file declares a port only by adding its own id to PortMap or PortCollectionMap", () => {
  const sources = {
    "types/modules/ports/speech.ts": contract("speech"),
    // The right name, an interface, and no PortMap entry: loadPort cannot name it.
    "types/modules/ports/sample.ts": "export interface SamplePort { run(): void }\n",
    // An entry outside the ports module's augmentation does not count either.
    "types/modules/ports/stray.ts": "interface PortMap { stray: 1 }\n",
    "types/modules/ports/twice.ts":
      'declare module "@/lib/modules/ports" {\n  interface PortMap { twice: T }\n  interface PortCollectionMap { twice: T }\n}\n',
    "types/modules/ports/greedy.ts":
      'declare module "@/lib/modules/ports" {\n  interface PortMap { greedy: G; "other-port": O }\n}\n',
  }
  const read = (file) => sources[file]
  assert.deepEqual([...declaredPorts(Object.keys(sources), read)].sort(), [
    ["greedy", "one"],
    ["speech", "one"],
  ])
  assert.deepEqual(portContractErrors(Object.keys(sources), read).sort(), [
    'types/modules/ports/greedy.ts: adds "other-port"; a contract file declares only its own port, "greedy"',
    'types/modules/ports/sample.ts: adds no "sample" entry to PortMap or PortCollectionMap in `declare module "@/lib/modules/ports"`, so it declares no port',
    'types/modules/ports/stray.ts: adds no "stray" entry to PortMap or PortCollectionMap in `declare module "@/lib/modules/ports"`, so it declares no port',
    'types/modules/ports/twice.ts: adds "twice" to both PortMap and PortCollectionMap',
  ])
  // A provider registered against the file of the same name is refused.
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "types/modules/ports/sample.ts": sources["types/modules/ports/sample.ts"],
    "lib/pet/module.ts": hostManifest(
      "pet",
      'provides: [{ port: "sample", load: () => import("./sample") }]'
    ),
    "lib/pet/sample.ts": "export const port = 123\n",
  })
  for (const expected of [
    'types/modules/ports/sample.ts: adds no "sample" entry to PortMap or PortCollectionMap in `declare module "@/lib/modules/ports"`, so it declares no port',
    'lib/pet/module.ts: provides[0].port "sample" has no contract types/modules/ports/sample.ts',
  ])
    assert.ok(result.errors.includes(expected), `missing: ${expected}\n${result.errors.join("\n")}`)
})

test("declaredPorts tells a collection port (PortCollectionMap) from a one-provider port", () => {
  const sources = {
    "types/modules/ports/speech.ts":
      'declare module "@/lib/modules/ports" {\n  interface PortMap { speech: S }\n}\n',
    "types/modules/ports/docs-provider.ts":
      'declare module "@/lib/modules/ports" {\n  interface PortCollectionMap { "docs-provider": D }\n}\n',
  }
  const ports = declaredPorts(Object.keys(sources), (file) => sources[file])
  assert.equal(ports.get("speech"), "one")
  assert.equal(ports.get("docs-provider"), "many")
})

test("validateHostManifest checks provides and requires against the declared ports", () => {
  const ports = { ports: new Set(["speech", "ocr"]) }
  const check = (fields) =>
    validateHostManifest({ id: "crew", kind: "module", stage: "beta", ...fields }, "crew", ports)
  assert.deepEqual(
    check({
      provides: [{ port: "speech", load: { $lazy: "./port" } }],
      requires: ["ocr?"],
    }),
    []
  )
  const errors = check({
    provides: [
      { port: "speech", load: "./port" },
      { port: "speech", load: { $lazy: "./port" } },
      { port: "vision", load: { $lazy: "./vision" }, hosts: ["desktop"] },
      { port: "Bad Id", load: { $lazy: "./x" } },
    ],
    requires: ["ocr", "ocr?", "vision", "Not A Port"],
  })
  for (const expected of [
    'provides[1].port "speech" is listed twice',
    'provides[2].port "vision" has no contract types/modules/ports/vision.ts',
    'provides[2]: unknown field "hosts"',
    "provides[3].port is a lower-case kebab port id",
    'requires names port "ocr" twice',
    'requires "vision": no contract types/modules/ports/vision.ts declares that port',
    'requires "Not A Port" is a port id, optionally ending in "?"',
  ])
    assert.ok(errors.includes(expected), `missing: ${expected}\n${errors.join("\n")}`)
  assert.ok(errors.some((error) => error.startsWith("provides[0].load is a lazy entry")))
  assert.deepEqual(check({ provides: "speech" }), ["provides is a list of port provisions"])
})

test("portsAskedFor follows the reader's binding, not its name", () => {
  const source = `import { loadPort as ask, usePort } from "@/lib/modules/ports"
import * as ports from "@/lib/modules/ports"
import { usePort as useIt } from "@/hooks/modules/use-port"
import { readPort as notAReader } from "@/lib/elsewhere"

export const renamed = () => ask("speech")
export const viaNamespace = () => ports.readPort("ocr")
export const hook = () => useIt("vision")

// A function of the same name the file declares itself reads no port.
function readPort(value) {
  return value
}
export const local = () => readPort("not-a-port")
export const elsewhere = () => notAReader("also-not")

export async function dynamic() {
  const { loadPort: lp } = await import("@/lib/modules/ports")
  const [{ readPortCollection }, other] = await Promise.all([
    import("@/lib/modules/ports"),
    import("@/lib/elsewhere"),
  ])
  const namespace = await import("@/lib/modules/ports")
  await import("@/lib/modules/ports").then(({ loadPortCollection }) => loadPortCollection("docs"))
  await import("@/lib/modules/ports").then((m) => m.loadPort("forge"))
  return [lp("speech-2"), readPortCollection("voices"), namespace.readPort("tts"), other]
}

// A parameter shadows the import inside its function.
export function shadowed(ask) {
  return ask("shadowed")
}
`
  const file = ts.createSourceFile("lib/pet/use.ts", source, ts.ScriptTarget.Latest, true)
  const readers = new Set(["@/lib/modules/ports", "@/hooks/modules/use-port"])
  assert.deepEqual([...portsAskedFor(file, (spec) => readers.has(spec))].sort(), [
    "docs",
    "forge",
    "ocr",
    "speech",
    "speech-2",
    "tts",
    "vision",
    "voices",
  ])
})

test("ports: a provider exports `port`, one module provides each, and requires equals what files ask for", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "lib/modules/ports.ts": "export async function loadPort(id) { return id }\n",
    "types/modules/ports/speech.ts": contract("speech"),
    "types/modules/ports/ocr.ts": contract("ocr"),
    "types/modules/ports/vision.ts": contract("vision"),
    // Provides speech, but its file exports no `port`.
    "lib/speech/module.ts": hostManifest(
      "speech",
      'provides: [{ port: "speech", load: () => import("./port") }]'
    ),
    "lib/speech/port.ts": "export const notPort = {}\n",
    // A second provider of speech; experimental, so it does not satisfy a requirement.
    "lib/voice/module.ts": `import { defineHostModule } from "@/lib/modules/define"
export default defineHostModule({ id: "voice", kind: "module", stage: "experimental", provides: [{ port: "speech", load: () => import("./port") }, { port: "vision", load: () => import("./vision") }] })
`,
    "lib/voice/port.ts": "export const port = {}\n",
    "lib/voice/vision.ts": "const port = {}\nexport { port }\n",
    // Asks for speech without requiring it; requires ocr it never asks for, and
    // vision without "?" although only an experimental module provides it.
    "lib/pet/module.ts": hostManifest("pet", 'requires: ["ocr?", "vision"]'),
    "lib/pet/speak.ts": `import { loadPort } from "@/lib/modules/ports"
// loadPort("ocr") in a comment is not a call.
export const speak = () => loadPort("speech")
export const see = () => loadPort("vision")
`,
    // Requires the port it provides.
    "lib/crew/module.ts": hostManifest(
      "crew",
      'provides: [{ port: "ocr", load: () => import("./ocr") }], requires: ["ocr"]'
    ),
    "lib/crew/ocr.ts": "export function port() {}\n",
  })
  const errors = result.errors.filter((error) => /port/.test(error))
  for (const expected of [
    "lib/speech/module.ts: provides[0]: lib/speech/port.ts exports no `port`",
    'lib/voice/module.ts: port speech is also contributed by "speech"',
    'G4 lib/pet/module.ts: lib/pet/speak.ts asks for port "speech" but "pet"\'s requires does not name it',
    'G4 lib/pet/module.ts: requires port "ocr", which no file of "pet" asks for',
    'G5 lib/pet/module.ts: requires port "vision" but no active module provides it (mark it "vision?" if "pet" copes without)',
    'G4 lib/crew/module.ts: requires port "ocr", which it provides',
  ])
    assert.ok(errors.includes(expected), `missing: ${expected}\n${errors.join("\n")}`)
  assert.equal(errors.length, 6, errors.join("\n"))
})

test("prompts: a module that defines a prompt contributes it, from a file exporting `prompts`", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel", prompts: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "lib/prompts/types.ts": "export const definePrompt = (d) => d\n",
    // Contributes prompts, but its file exports them under another name.
    "lib/pet/module.ts": hostManifest("pet", 'prompts: () => import("./prompts")'),
    "lib/pet/prompts.ts": `import { definePrompt } from "@/lib/prompts/types"
export const notPrompts = [definePrompt({ id: "pet.x" })]
`,
    // Defines a prompt and contributes none.
    "lib/radar/module.ts": hostManifest("radar"),
    "lib/radar/report.ts": `import { definePrompt } from "@/lib/prompts/types"
export const REPORT = definePrompt({ id: "knowledge.radar" })
`,
    // Only its test defines one: nothing to contribute.
    "lib/crew/module.ts": hostManifest("crew"),
    "lib/crew/x.test.ts": `import { definePrompt } from "@/lib/prompts/types"
definePrompt({ id: "crew.x" })
`,
    // Defines and contributes.
    "lib/eval/module.ts": hostManifest("eval", 'prompts: () => import("./prompts")'),
    "lib/eval/prompts.ts": `import { definePrompt } from "@/lib/prompts/types"
const JUDGE = definePrompt({ id: "eval.judge" })
export const prompts = [JUDGE]
`,
  })
  // The fixture has no generated registries; those errors are another test's.
  const errors = result.errors.filter(
    (error) => /prompt/.test(error) && !error.startsWith("lib/modules/generated/")
  )
  assert.deepEqual(errors.sort(), [
    'G4 lib/radar/module.ts: lib/radar/report.ts defines a prompt but "radar" contributes none — list its prompts in a `prompts` file',
    "lib/pet/module.ts: prompts: lib/pet/prompts.ts exports no `prompts`",
  ])
})

test("validateHostManifest wants prompts as a lazy entry", () => {
  assert.ok(
    validateHostManifest(
      { id: "pet", kind: "module", stage: "beta", prompts: "./prompts" },
      "pet"
    ).includes('prompts is a lazy entry `() => import("…")`')
  )
})

test("the prompt registry lazily imports each contributing module's prompts file, by module id", () => {
  const files = renderRegistries({
    host: [
      {
        id: "radar",
        file: "lib/radar/module.ts",
        value: { stage: "stable", prompts: { $lazy: "./prompts" } },
      },
      { id: "crew", file: "lib/crew/module.ts", value: { stage: "beta" } },
      {
        id: "pet",
        file: "lib/pet/module.ts",
        value: { stage: "experimental", prompts: { $lazy: "@/lib/pet/prompts" } },
      },
    ],
    ui: [],
  })
  const registry = files[GENERATED_PROMPTS]
  assert.match(
    registry,
    /import type \{ ModulePromptsEntry \} from "@\/lib\/modules\/manifest-types"/
  )
  assert.ok(registry.indexOf('module: "pet"') < registry.indexOf('module: "radar"'))
  assert.ok(
    registry.includes('    stage: "experimental",\n    load: () => import("@/lib/pet/prompts"),')
  )
  assert.ok(registry.includes('load: () => import("@/lib/radar/prompts")'))
  assert.ok(!registry.includes("crew"))
  assert.ok(!files[GENERATED_HOST].includes("generated/prompts"))
})

test("capability contributions: a lazy load whose file exports `contributions`", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "lib/goal/module.ts": hostManifest(
      "goal",
      'capabilityContributions: { load: () => import("./grants") }'
    ),
    "lib/goal/grants.ts": "export const contributions = []\n",
    "lib/pet/module.ts": hostManifest(
      "pet",
      'capabilityContributions: { load: () => import("./grants") }'
    ),
    "lib/pet/grants.ts": "export const grants = []\n",
  })
  const errors = result.errors.filter(
    (error) => /contribution/.test(error) && !error.startsWith("lib/modules/generated/")
  )
  assert.deepEqual(errors, [
    "lib/pet/module.ts: capabilityContributions: lib/pet/grants.ts exports no `contributions`",
  ])
})

test("validateHostManifest wants capabilityContributions as { load } with a lazy entry", () => {
  const base = { id: "goal", kind: "module", stage: "beta" }
  assert.ok(
    validateHostManifest({ ...base, capabilityContributions: "./grants" }, "goal").includes(
      'capabilityContributions.load is a lazy entry `() => import("…")`'
    )
  )
  assert.ok(
    validateHostManifest(
      { ...base, capabilityContributions: { load: { $lazy: "./grants" }, order: 1 } },
      "goal"
    ).includes('capabilityContributions: unknown field "order"')
  )
  assert.deepEqual(
    validateHostManifest(
      { ...base, capabilityContributions: { load: { $lazy: "./grants" } } },
      "goal"
    ),
    []
  )
})

test("the capability registry lazily imports each contributing module's file, by module id", () => {
  const files = renderRegistries({
    host: [
      {
        id: "goal",
        file: "lib/goal/module.ts",
        value: {
          stage: "stable",
          capabilityContributions: { load: { $lazy: "./context-injector" } },
        },
      },
      { id: "crew", file: "lib/crew/module.ts", value: { stage: "beta" } },
      {
        id: "browser-companion",
        file: "lib/browser-companion/module.ts",
        value: { stage: "stable", capabilityContributions: { load: { $lazy: "./agent-grant" } } },
      },
    ],
    ui: [],
  })
  const registry = files[GENERATED_CAPABILITIES]
  assert.match(
    registry,
    /export const MODULE_CAPABILITY_CONTRIBUTIONS: readonly ModuleCapabilityContributionsEntry\[\]/
  )
  assert.ok(registry.indexOf('module: "browser-companion"') < registry.indexOf('module: "goal"'))
  assert.ok(registry.includes('load: () => import("@/lib/goal/context-injector")'))
  assert.ok(registry.includes('load: () => import("@/lib/browser-companion/agent-grant")'))
  assert.ok(!registry.includes("crew"))
})

test("context contributions: a lazy load whose file exports `contributions`", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "lib/radar/module.ts": hostManifest("radar", 'context: { load: () => import("./context") }'),
    "lib/radar/context.ts": "export const contributions = []\n",
    "lib/pet/module.ts": hostManifest("pet", 'context: { load: () => import("./context") }'),
    "lib/pet/context.ts": "export const sections = []\n",
  })
  const errors = result.errors.filter((error) =>
    /^lib\/(pet|radar)\/module\.ts: context/.test(error)
  )
  assert.deepEqual(errors, [
    "lib/pet/module.ts: context: lib/pet/context.ts exports no `contributions`",
  ])
})

test("context contributions: one module at most places an identity section", () => {
  const identity = 'export const contributions = [{ id: "who", cache: "turn", slot: "identity" }]\n'
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "lib/radar/module.ts": hostManifest("radar", 'context: { load: () => import("./context") }'),
    "lib/radar/context.ts": identity,
    "lib/pet/module.ts": hostManifest("pet", 'context: { load: () => import("./context") }'),
    "lib/pet/context.ts": identity,
    "lib/goal/module.ts": hostManifest("goal", 'context: { load: () => import("./context") }'),
    "lib/goal/context.ts": 'export const contributions = [{ id: "g", slot: "memory" }]\n',
  })
  const errors = result.errors.filter((error) => error.includes("identity slot"))
  assert.equal(errors.length, 1)
  assert.match(errors[0], /declared by more than one module \((pet, radar|radar, pet)\)/)

  const single = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "lib/radar/module.ts": hostManifest("radar", 'context: { load: () => import("./context") }'),
    "lib/radar/context.ts": identity,
  })
  assert.deepEqual(
    single.errors.filter((error) => error.includes("identity slot")),
    []
  )
})

test("validateHostManifest wants context as { load } with a lazy entry", () => {
  const base = { id: "radar", kind: "module", stage: "beta" }
  assert.ok(
    validateHostManifest({ ...base, context: "./context" }, "radar").includes(
      'context.load is a lazy entry `() => import("…")`'
    )
  )
  assert.ok(
    validateHostManifest(
      { ...base, context: { load: { $lazy: "./context" }, slot: "memory" } },
      "radar"
    ).includes('context: unknown field "slot"')
  )
  assert.deepEqual(
    validateHostManifest({ ...base, context: { load: { $lazy: "./context" } } }, "radar"),
    []
  )
})

test("the context registry lazily imports each contributing module's file, by module id", () => {
  const files = renderRegistries({
    host: [
      {
        id: "radar",
        file: "lib/radar/module.ts",
        value: { stage: "stable", context: { load: { $lazy: "./context" } } },
      },
      { id: "crew", file: "lib/crew/module.ts", value: { stage: "beta" } },
      {
        id: "goal",
        file: "lib/goal/module.ts",
        value: { stage: "experimental", context: { load: { $lazy: "./turn-section" } } },
      },
    ],
    ui: [],
  })
  const registry = files[GENERATED_CONTEXT]
  assert.match(
    registry,
    /export const MODULE_CONTEXT_CONTRIBUTIONS: readonly ModuleContextEntry\[\]/
  )
  assert.ok(registry.indexOf('module: "goal"') < registry.indexOf('module: "radar"'))
  assert.ok(
    registry.includes(
      '    stage: "experimental",\n    load: () => import("@/lib/goal/turn-section"),'
    )
  )
  assert.ok(registry.includes('load: () => import("@/lib/radar/context")'))
  assert.ok(!registry.includes("crew"))
})

test("validateHostManifest wants workflowNodes as { load } with a lazy entry", () => {
  const base = { id: "sites", kind: "module", stage: "beta" }
  assert.ok(
    validateHostManifest({ ...base, workflowNodes: "./workflow-nodes" }, "sites").includes(
      'workflowNodes.load is a lazy entry `() => import("…")`'
    )
  )
  assert.ok(
    validateHostManifest(
      { ...base, workflowNodes: { load: { $lazy: "./workflow-nodes" }, kinds: [] } },
      "sites"
    ).includes('workflowNodes: unknown field "kinds"')
  )
  assert.deepEqual(
    validateHostManifest(
      { ...base, workflowNodes: { load: { $lazy: "./workflow-nodes" } } },
      "sites"
    ),
    []
  )
})

test("the workflow-node registry lazily imports each contributing module's file, by module id", () => {
  const files = renderRegistries({
    host: [
      {
        id: "sites",
        file: "lib/sites/module.ts",
        value: { stage: "stable", workflowNodes: { load: { $lazy: "./workflow-nodes" } } },
      },
      { id: "crew", file: "lib/crew/module.ts", value: { stage: "beta" } },
      {
        id: "goal",
        file: "lib/goal/module.ts",
        value: { stage: "experimental", workflowNodes: { load: { $lazy: "./workflow-nodes" } } },
      },
    ],
    ui: [],
  })
  const registry = files[GENERATED_WORKFLOW_NODES]
  assert.match(
    registry,
    /export const MODULE_WORKFLOW_NODES: readonly ModuleWorkflowNodesEntry\[\]/
  )
  assert.ok(registry.indexOf('module: "goal"') < registry.indexOf('module: "sites"'))
  assert.ok(registry.includes('load: () => import("@/lib/sites/workflow-nodes")'))
  assert.ok(!registry.includes("crew"))
})

test("validateHostManifest wants builtinSkills as { load } with a lazy entry", () => {
  const base = { id: "connectors", kind: "module", stage: "stable" }
  assert.ok(
    validateHostManifest({ ...base, builtinSkills: "./builtin-skills" }, "connectors").includes(
      'builtinSkills.load is a lazy entry `() => import("…")`'
    )
  )
  assert.ok(
    validateHostManifest(
      { ...base, builtinSkills: { load: { $lazy: "./builtin-skills" }, families: [] } },
      "connectors"
    ).includes('builtinSkills: unknown field "families"')
  )
  assert.deepEqual(
    validateHostManifest(
      { ...base, builtinSkills: { load: { $lazy: "./builtin-skills" } } },
      "connectors"
    ),
    []
  )
})

test("the built-in skill registry lazily imports each contributing module's file, by module id", () => {
  const files = renderRegistries({
    host: [
      {
        id: "connectors",
        file: "lib/connectors/module.ts",
        value: { stage: "stable", builtinSkills: { load: { $lazy: "./builtin-skills" } } },
      },
      { id: "crew", file: "lib/crew/module.ts", value: { stage: "beta" } },
      {
        id: "bot",
        file: "lib/bot/module.ts",
        value: { stage: "experimental", builtinSkills: { load: { $lazy: "./skills" } } },
      },
    ],
    ui: [],
  })
  const registry = files[GENERATED_BUILTIN_SKILLS]
  assert.match(
    registry,
    /export const MODULE_BUILTIN_SKILLS: readonly ModuleBuiltinSkillsEntry\[\]/
  )
  assert.ok(registry.indexOf('module: "bot"') < registry.indexOf('module: "connectors"'))
  assert.ok(registry.includes('load: () => import("@/lib/connectors/builtin-skills")'))
  assert.ok(!registry.includes("crew"))
})

test("validateHostManifest wants builtinSeeds as { load } with a lazy entry", () => {
  const base = { id: "goal", kind: "module", stage: "stable" }
  assert.ok(
    validateHostManifest({ ...base, builtinSeeds: "./seed-templates" }, "goal").includes(
      'builtinSeeds.load is a lazy entry `() => import("…")`'
    )
  )
  assert.ok(
    validateHostManifest(
      { ...base, builtinSeeds: { load: { $lazy: "./seed-templates" }, phase: "catalog" } },
      "goal"
    ).includes('builtinSeeds: unknown field "phase"')
  )
  assert.deepEqual(
    validateHostManifest(
      { ...base, builtinSeeds: { load: { $lazy: "./seed-templates" } } },
      "goal"
    ),
    []
  )
  // A kernel member seeds through a manifest of its own kind.
  assert.deepEqual(
    validateHostManifest(
      {
        id: "presets",
        kind: "kernel",
        stage: "kernel",
        builtinSeeds: { load: { $lazy: "./seed" } },
      },
      "presets"
    ),
    []
  )
})

test("the built-in seed registry lazily imports each seeding module's file, by module id", () => {
  const files = renderRegistries({
    host: [
      {
        id: "workflow",
        file: "lib/workflow/module.ts",
        value: { stage: "stable", builtinSeeds: { load: { $lazy: "./definition/seed" } } },
      },
      {
        id: "presets",
        file: "lib/presets/module.ts",
        value: { stage: "kernel", builtinSeeds: { load: { $lazy: "./seed" } } },
      },
      { id: "crew", file: "lib/crew/module.ts", value: { stage: "beta" } },
      {
        id: "bot",
        file: "lib/bot/module.ts",
        value: { stage: "experimental", builtinSeeds: { load: { $lazy: "./seed" } } },
      },
    ],
    ui: [],
  })
  const registry = files[GENERATED_BUILTIN_SEEDS]
  assert.match(registry, /export const MODULE_BUILTIN_SEEDS: readonly ModuleBuiltinSeedsEntry\[\]/)
  assert.ok(registry.indexOf('module: "bot"') < registry.indexOf('module: "presets"'))
  assert.ok(registry.indexOf('module: "presets"') < registry.indexOf('module: "workflow"'))
  // The loader skips an experimental module, so its stage travels with it.
  assert.ok(registry.includes('stage: "experimental"'))
  assert.ok(registry.includes('load: () => import("@/lib/presets/seed")'))
  assert.ok(registry.includes('load: () => import("@/lib/workflow/definition/seed")'))
  assert.ok(!registry.includes("crew"))
})

test("validateHostManifest wants taskExecutors as { types, load } with distinct task types", () => {
  const base = { id: "connectors", kind: "module", stage: "stable" }
  const errors = (taskExecutors) => validateHostManifest({ ...base, taskExecutors }, "connectors")
  assert.ok(
    errors("./scheduler/task-executors").includes(
      'taskExecutors.load is a lazy entry `() => import("…")`'
    )
  )
  assert.ok(
    errors({
      load: { $lazy: "./scheduler/task-executors" },
      types: ["im-push"],
      cron: "",
    }).includes('taskExecutors: unknown field "cron"')
  )
  for (const types of [undefined, [], ["Im Push"], [3]])
    assert.ok(
      errors({ load: { $lazy: "./scheduler/task-executors" }, types }).includes(
        "taskExecutors.types lists the scheduled task types the file exports"
      )
    )
  assert.ok(
    errors({
      load: { $lazy: "./scheduler/task-executors" },
      types: ["im-push", "im-push"],
    }).includes("taskExecutors.types names a task type twice")
  )
  assert.deepEqual(
    errors({ load: { $lazy: "./scheduler/task-executors" }, types: ["im-push", "connection:x"] }),
    []
  )
})

test("the task executor registry lists each owning module's types and lazy file, by module id", () => {
  const files = renderRegistries({
    host: [
      {
        id: "connectors",
        file: "lib/connectors/module.ts",
        value: {
          stage: "stable",
          taskExecutors: { types: ["im-push"], load: { $lazy: "./scheduler/task-executors" } },
        },
      },
      { id: "crew", file: "lib/crew/module.ts", value: { stage: "beta" } },
      {
        id: "bot",
        file: "lib/bot/module.ts",
        value: {
          stage: "experimental",
          taskExecutors: { types: ["bot-digest"], load: { $lazy: "./executors" } },
        },
      },
    ],
    ui: [],
  })
  const registry = files[GENERATED_TASK_EXECUTORS]
  assert.match(
    registry,
    /export const MODULE_TASK_EXECUTORS: readonly ModuleTaskExecutorsEntry\[\]/
  )
  assert.ok(registry.indexOf('module: "bot"') < registry.indexOf('module: "connectors"'))
  assert.ok(registry.includes('types: ["im-push"],'))
  assert.ok(registry.includes('stage: "experimental"'))
  assert.ok(registry.includes('load: () => import("@/lib/connectors/scheduler/task-executors")'))
  assert.ok(!registry.includes("crew"))
})

test("a task type has one owning module", () => {
  const executors = (type) =>
    `taskExecutors: { types: ["${type}"], load: () => import("./task-executors") }`
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "lib/crew/module.ts": hostManifest("crew", executors("im-push")),
    "lib/crew/task-executors.ts": "export const taskExecutors = {}\n",
    "lib/pet/module.ts": hostManifest("pet", executors("im-push")),
    "lib/pet/task-executors.ts": "export const taskExecutors = {}\n",
  })
  assert.deepEqual(
    result.errors.filter((error) => error.includes("task executor")),
    ['lib/pet/module.ts: task executor im-push is also contributed by "crew"']
  )
})

test("validateHostManifest wants syncHandlers as { tables, load } with distinct tables", () => {
  const base = { id: "pet", kind: "module", stage: "stable" }
  const errors = (syncHandlers) => validateHostManifest({ ...base, syncHandlers }, "pet")
  assert.ok(
    errors("./sync/sync-handlers").includes('syncHandlers.load is a lazy entry `() => import("…")`')
  )
  assert.ok(
    errors({
      load: { $lazy: "./sync/sync-handlers" },
      tables: ["petProfile"],
      stage: "background",
    }).includes('syncHandlers: unknown field "stage"')
  )
  for (const tables of [undefined, [], ["pet profile"], ["PetProfile"], [3]])
    assert.ok(
      errors({ load: { $lazy: "./sync/sync-handlers" }, tables }).includes(
        "syncHandlers.tables lists the companion sync tables the file exports"
      )
    )
  assert.ok(
    errors({
      load: { $lazy: "./sync/sync-handlers" },
      tables: ["petProfile", "petProfile"],
    }).includes("syncHandlers.tables names a table twice")
  )
  assert.deepEqual(
    errors({ load: { $lazy: "./sync/sync-handlers" }, tables: ["petProfile", "petActivityLog"] }),
    []
  )
})

test("the sync handler registry lists each owning module's tables and lazy file, by module id", () => {
  const files = renderRegistries({
    host: [
      {
        id: "pet",
        file: "lib/pet/module.ts",
        value: {
          stage: "stable",
          syncHandlers: { tables: ["petProfile"], load: { $lazy: "./sync/sync-handlers" } },
        },
      },
      { id: "crew", file: "lib/crew/module.ts", value: { stage: "beta" } },
      {
        id: "memory",
        file: "lib/memory/module.ts",
        value: {
          stage: "experimental",
          syncHandlers: { tables: ["memories"], load: { $lazy: "./sync/sync-handlers" } },
        },
      },
    ],
    ui: [],
  })
  const registry = files[GENERATED_SYNC_HANDLERS]
  assert.match(registry, /export const MODULE_SYNC_HANDLERS: readonly ModuleSyncHandlersEntry\[\]/)
  assert.ok(registry.indexOf('module: "memory"') < registry.indexOf('module: "pet"'))
  assert.ok(registry.includes('tables: ["petProfile"],'))
  assert.ok(registry.includes('stage: "experimental"'))
  assert.ok(registry.includes('load: () => import("@/lib/pet/sync/sync-handlers")'))
  assert.ok(!registry.includes("crew"))
})

test("a sync table has one owning module", () => {
  const handlers = (table) =>
    `syncHandlers: { tables: ["${table}"], load: () => import("./sync-handlers") }`
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "lib/crew/module.ts": hostManifest("crew", handlers("memories")),
    "lib/crew/sync-handlers.ts": "export const syncHandlers = {}\n",
    "lib/pet/module.ts": hostManifest("pet", handlers("memories")),
    "lib/pet/sync-handlers.ts": "export const syncHandlers = {}\n",
  })
  assert.deepEqual(
    result.errors.filter((error) => error.includes("sync table")),
    ['lib/pet/module.ts: sync table memories is also contributed by "crew"']
  )
})

test("validateHostManifest wants hostWriteCommands as { commands, load } with distinct commands", () => {
  const base = { id: "crew", kind: "module", stage: "stable" }
  const errors = (hostWriteCommands) => validateHostManifest({ ...base, hostWriteCommands }, "crew")
  assert.ok(
    errors("./host-writes").includes('hostWriteCommands.load is a lazy entry `() => import("…")`')
  )
  assert.ok(
    errors({ load: { $lazy: "./host-writes" }, commands: ["crew_send"], route: "x" }).includes(
      'hostWriteCommands: unknown field "route"'
    )
  )
  for (const commands of [undefined, [], ["crew-send"], ["CrewSend"], [3]])
    assert.ok(
      errors({ load: { $lazy: "./host-writes" }, commands }).includes(
        "hostWriteCommands.commands lists the write commands the file exports"
      )
    )
  assert.ok(
    errors({ load: { $lazy: "./host-writes" }, commands: ["crew_send", "crew_send"] }).includes(
      "hostWriteCommands.commands names a command twice"
    )
  )
  assert.deepEqual(errors({ load: { $lazy: "./host-writes" }, commands: ["crew_send"] }), [])
})

test("the host write command registry lists each module's commands and lazy file", () => {
  const files = renderRegistries({
    host: [
      {
        id: "crew",
        file: "lib/crew/module.ts",
        value: {
          stage: "stable",
          hostWriteCommands: { commands: ["crew_send"], load: { $lazy: "./host-writes" } },
        },
      },
      { id: "pet", file: "lib/pet/module.ts", value: { stage: "beta" } },
    ],
    ui: [],
  })
  const registry = files[GENERATED_HOST_WRITE_COMMANDS]
  assert.match(
    registry,
    /export const MODULE_HOST_WRITE_COMMANDS: readonly ModuleHostWriteCommandsEntry\[\]/
  )
  assert.ok(registry.includes('commands: ["crew_send"],'))
  assert.ok(registry.includes('load: () => import("@/lib/crew/host-writes")'))
  assert.ok(!registry.includes("pet"))
})

test("a host write command has one owning module", () => {
  const writes = `hostWriteCommands: { commands: ["crew_send"], load: () => import("./host-writes") }`
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "lib/crew/module.ts": hostManifest("crew", writes),
    "lib/crew/host-writes.ts": "export const hostWriteCommands = {}\n",
    "lib/pet/module.ts": hostManifest("pet", writes),
    "lib/pet/host-writes.ts": "export const hostWriteCommands = {}\n",
  })
  assert.deepEqual(
    result.errors.filter((error) => error.includes("host write command")),
    ['lib/pet/module.ts: host write command crew_send is also contributed by "crew"']
  )
})

test("validateHostManifest wants pluginApi as { namespaces, bridges?, load } in the contract's terms", () => {
  const base = { id: "crew", kind: "module", stage: "stable" }
  const vocabulary = {
    pluginApiNamespaces: new Set(["crew", "pet"]),
    pluginBridgeCapabilities: new Set(["crew"]),
  }
  const errors = (pluginApi, known = vocabulary) =>
    validateHostManifest({ ...base, pluginApi }, "crew", known)
  const load = { $lazy: "./plugin-api" }
  assert.ok(errors("./plugin-api").includes('pluginApi.load is a lazy entry `() => import("…")`'))
  assert.ok(
    errors({ load, namespaces: ["crew"], hooks: [] }).includes('pluginApi: unknown field "hooks"')
  )
  for (const namespaces of [undefined, ["Crew"], ["crew api"], [3]])
    assert.ok(
      errors({ load, namespaces }).includes(
        "pluginApi.namespaces lists the plugin API namespaces the file exports"
      )
    )
  assert.ok(
    errors({ load, namespaces: ["crew"], bridges: "crew" }).includes(
      "pluginApi.bridges lists the module bridge capabilities the file exports"
    )
  )
  assert.ok(
    errors({ load, namespaces: ["crew", "crew"] }).includes("pluginApi.namespaces names one twice")
  )
  assert.ok(
    errors({ load, namespaces: ["crews"] }).includes(
      'pluginApi.namespaces: "crews" is not one of the plugin contract\'s plugin API namespaces'
    )
  )
  assert.ok(
    errors({ load, namespaces: [], bridges: ["pet"] }).includes(
      'pluginApi.bridges: "pet" is not one of the plugin contract\'s module bridge capabilities'
    )
  )
  assert.ok(
    errors({ load, namespaces: [] }).includes(
      "pluginApi contributes at least one namespace or bridge"
    )
  )
  assert.deepEqual(errors({ load, namespaces: ["crew"], bridges: ["crew"] }), [])
  assert.deepEqual(errors({ load, namespaces: [], bridges: ["crew"] }), [])
  // Without the catalog (fixture trees) only the shape is checked.
  assert.deepEqual(errors({ load, namespaces: ["crews"] }, {}), [])
})

test("the plugin API registry lists each module's namespaces, bridges and lazy file", () => {
  const files = renderRegistries({
    host: [
      {
        id: "crew",
        file: "lib/crew/module.ts",
        value: {
          stage: "stable",
          pluginApi: { namespaces: ["crew"], bridges: ["crew"], load: { $lazy: "./plugin-api" } },
        },
      },
      {
        id: "a2ui",
        file: "lib/a2ui/module.ts",
        value: { stage: "stable", pluginApi: { namespaces: ["a2ui"], load: { $lazy: "./api" } } },
      },
      { id: "pet", file: "lib/pet/module.ts", value: { stage: "beta" } },
    ],
    ui: [],
  })
  const registry = files[GENERATED_PLUGIN_API]
  assert.match(registry, /export const MODULE_PLUGIN_API: readonly ModulePluginApiEntry\[\]/)
  assert.ok(registry.indexOf('module: "a2ui"') < registry.indexOf('module: "crew"'))
  assert.ok(registry.includes('namespaces: ["a2ui"],\n    bridges: [],'))
  assert.ok(registry.includes('namespaces: ["crew"],\n    bridges: ["crew"],'))
  assert.ok(registry.includes('load: () => import("@/lib/crew/plugin-api")'))
  assert.ok(!registry.includes("pet"))
})

test("a plugin API namespace and a module bridge each have one owning module", () => {
  const api = `pluginApi: { namespaces: ["crew"], bridges: ["crew"], load: () => import("./plugin-api") }`
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "lib/crew/module.ts": hostManifest("crew", api),
    "lib/crew/plugin-api.ts": "export const pluginApi = {}\n",
    "lib/pet/module.ts": hostManifest("pet", api),
    "lib/pet/plugin-api.ts": "export const pluginApi = {}\n",
  })
  assert.deepEqual(
    result.errors.filter(
      (error) => error.includes("plugin API namespace") || error.includes("plugin module bridge")
    ),
    [
      'lib/pet/module.ts: plugin API namespace crew is also contributed by "crew"',
      'lib/pet/module.ts: plugin module bridge crew is also contributed by "crew"',
    ]
  )
})

test("tools.when only accepts known conditions for loading a tool family", () => {
  const errors = (when) =>
    validateHostManifest(
      {
        id: "crate",
        kind: "module",
        stage: "beta",
        tools: {
          when,
          declare: { crate_list: { consent: "allow", effect: "read" } },
          load: { $lazy: "./agent-tools" },
        },
      },
      "crate"
    )
  assert.deepEqual(errors({ hosts: ["desktop"], requires: ["session"], selfInvoke: "pet" }), [])
  for (const when of [
    null,
    { platforms: [] },
    { hosts: ["server"] },
    { requires: ["missing"] },
    { selfInvoke: 1 },
  ]) {
    assert.ok(errors(when).some((message) => message.includes("tools.when")))
  }
})

test("validateHostManifest wants tools as { declare, load } with complete declarations", () => {
  const base = { id: "crate", kind: "module", stage: "beta" }
  const errors = (tools) => validateHostManifest({ ...base, tools }, "crate")
  assert.deepEqual(
    errors({
      declare: {
        crate_list: { consent: "allow", effect: "read" },
        crate_peek: { consent: "default", effect: "read", network: true },
        crate_send: { consent: "per-call", effect: "outbound", cancellable: false },
        crate_stand_in: { consent: "ask", effect: "write", secrets: true, precedence: "fallback" },
      },
      load: { $lazy: "./agent-tools" },
    }),
    []
  )
  assert.ok(errors("./agent-tools").includes("tools is { declare, load }"))
  const broken = errors({
    declare: {
      mcp__x__y: { consent: "allow", effect: "read" },
      "9lives": { consent: "allow", effect: "read" },
      crate_a: { consent: "maybe", effect: "send", order: 1 },
      crate_b: { consent: "allow", effect: "read", secrets: false, cancellable: true },
      crate_c: { consent: "allow", effect: "read", precedence: "first", network: false },
      crate_d: "allow",
    },
    load: "./agent-tools",
    rules: {},
  })
  for (const expected of [
    'tools: unknown field "rules"',
    'tools.load is a lazy entry `() => import("…")`',
    "tools.declare.mcp__x__y: a tool name is a letter then letters, digits or single underscores",
    "tools.declare.9lives: a tool name is a letter then letters, digits or single underscores",
    'tools.declare.crate_a: unknown field "order"',
    "tools.declare.crate_a.consent is one of allow, ask, per-call, default",
    "tools.declare.crate_a.effect is one of read, write, outbound",
    "tools.declare.crate_b.secrets is true or absent",
    "tools.declare.crate_b.cancellable is false or absent",
    'tools.declare.crate_c.precedence is "fallback" or absent',
    "tools.declare.crate_c.network is true or absent",
    "tools.declare.crate_d is { consent, effect }",
  ])
    assert.ok(broken.includes(expected), expected)
  assert.ok(
    errors({ declare: {}, load: { $lazy: "./t" } }).includes(
      "tools.declare names at least one tool"
    )
  )
})

test("tools: the family file exports `toolFamily`, a name has one module, and per-call names are on the sidecar's list", () => {
  const tools = (declare) =>
    `tools: { declare: ${JSON.stringify(declare)}, load: () => import("./agent-tools") }`
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "lib/crate/module.ts": hostManifest(
      "crate",
      tools({
        crate_list: { consent: "allow", effect: "read" },
        crate_send: { consent: "per-call", effect: "outbound" },
        crate_hand: { consent: "per-call", effect: "outbound" },
      })
    ),
    "lib/crate/agent-tools.ts": "export const toolFamily = {}\n",
    "lib/box/module.ts": hostManifest(
      "box",
      tools({ crate_list: { consent: "ask", effect: "read" } })
    ),
    "lib/box/agent-tools.ts": "export const family = {}\n",
    [SIDECAR_PER_CALL_FILE]:
      'export const PER_CALL_PLUGIN_TOOL_NAMES: ReadonlySet<string> = new Set([\n  "browser_fill_credential",\n  "crate_send",\n])\n',
  })
  const errors = result.errors.filter((error) => !error.startsWith("lib/modules/generated/"))
  assert.ok(
    errors.includes("lib/box/module.ts: tools: lib/box/agent-tools.ts exports no `toolFamily`")
  )
  assert.ok(
    errors.some((error) => /tool crate_list is also contributed by "(box|crate)"/.test(error))
  )
  assert.ok(
    errors.includes(
      `lib/crate/module.ts: per-call tool crate_hand is missing from PER_CALL_PLUGIN_TOOL_NAMES (${SIDECAR_PER_CALL_FILE})`
    )
  )
  assert.ok(!errors.some((error) => error.includes("crate_send is missing")))
})

test("tools: an unreadable sidecar list is an error, an absent one (a fixture) is not", () => {
  const files = (sidecar) => ({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "lib/crate/module.ts": hostManifest(
      "crate",
      'tools: { declare: { crate_send: { consent: "per-call", effect: "outbound" } }, load: () => import("./agent-tools") }'
    ),
    "lib/crate/agent-tools.ts": "export const toolFamily = {}\n",
    ...(sidecar ? { [SIDECAR_PER_CALL_FILE]: sidecar } : {}),
  })
  const own = (result) => result.errors.filter((error) => !/\/modules\/generated\//.test(error))
  assert.deepEqual(own(run(files())), [])
  assert.deepEqual(own(run(files("export const PER_CALL_PLUGIN_TOOL_NAMES = new Set(NAMES)\n"))), [
    `${SIDECAR_PER_CALL_FILE}: PER_CALL_PLUGIN_TOOL_NAMES is not a Set of string literals`,
  ])
})

test("the tool registry carries each module's declarations and lazily imports its family", () => {
  const files = renderRegistries({
    host: [
      {
        id: "filespace",
        file: "lib/filespace/module.ts",
        value: {
          stage: "stable",
          tools: {
            when: { requires: ["session"] },
            declare: { filespace_list: { consent: "allow", effect: "read" } },
            load: { $lazy: "./agent-tools" },
          },
        },
      },
      { id: "crew", file: "lib/crew/module.ts", value: { stage: "beta" } },
      {
        id: "coordinator",
        file: "lib/coordinator/module.ts",
        value: {
          stage: "beta",
          tools: {
            declare: { spawn_thread: { consent: "allow", effect: "write" } },
            load: { $lazy: "@/lib/coordinator/agent-tools" },
          },
        },
      },
    ],
    ui: [],
  })
  const registry = files[GENERATED_TOOLS]
  assert.match(registry, /export const MODULE_TOOLS: readonly ModuleToolsEntry\[\]/)
  assert.ok(registry.indexOf('module: "coordinator"') < registry.indexOf('module: "filespace"'))
  assert.ok(registry.includes('when: {"requires":["session"]},'))
  assert.ok(registry.includes('declare: {"filespace_list":{"consent":"allow","effect":"read"}},'))
  assert.ok(registry.includes('load: () => import("@/lib/filespace/agent-tools")'))
  assert.ok(registry.includes('load: () => import("@/lib/coordinator/agent-tools")'))
  assert.ok(!registry.includes("crew"))
  assert.ok(!files[GENERATED_HOST].includes("generated/tools"))
})

test("G3: a port provider file is never api, so no module imports the implementation", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "types/modules/ports/speech.ts": contract("speech"),
    "lib/speech/module.ts": hostManifest(
      "speech",
      'provides: [{ port: "speech", load: () => import("./port") }], api: ["lib/speech/port.ts", "lib/speech/voices.ts"]'
    ),
    "lib/speech/port.ts": "export const port = { say: () => undefined }\n",
    "lib/speech/voices.ts": "export const voices = []\n",
  })
  assert.deepEqual(declarationErrors(result), [
    'G3 lib/speech/module.ts: api lists lib/speech/port.ts, the provider of port "speech"; other modules ask the port for it',
  ])
})

test("ports: a collection port takes a member from every module, and its framework asks without requires", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel", docs: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "lib/modules/ports.ts": "export async function loadPortCollection(id) { return id }\n",
    "types/modules/ports/docs-provider.ts":
      'declare module "@/lib/modules/ports" {\n  interface PortCollectionMap { "docs-provider": D }\n}\n',
    "lib/gdocs/module.ts": hostManifest(
      "gdocs",
      'provides: [{ port: "docs-provider", load: () => import("./port") }]'
    ),
    "lib/gdocs/port.ts": "export const port = {}\n",
    "lib/ldocs/module.ts": hostManifest(
      "ldocs",
      'provides: [{ port: "docs-provider", load: () => import("./port") }]'
    ),
    "lib/ldocs/port.ts": "export const port = {}\n",
    // The kernel framework collects the members; it has no manifest to name them in.
    "lib/docs/registry.ts": `import { loadPortCollection } from "@/lib/modules/ports"
export const load = () => loadPortCollection("docs-provider")
`,
    // A module asking for the collection names it in requires like any port.
    "lib/pet/module.ts": hostManifest("pet"),
    "lib/pet/read.ts": `import { readPortCollection } from "@/lib/modules/ports"
export const read = () => readPortCollection("docs-provider")
`,
  })
  const errors = result.errors.filter((error) => /port/.test(error))
  assert.deepEqual(errors, [
    'G4 lib/pet/module.ts: lib/pet/read.ts asks for port "docs-provider" but "pet"\'s requires does not name it',
  ])
})

test("runtime adapters resolve from their manifest and export start; names are unique across modules", () => {
  const runtime = (name, adapters, absent) =>
    `runtimes: [{ name: "${name}", criticality: "optional", adapters: ${adapters}${absent ? `, absent: ${absent}` : ""} }]`
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": DEFINE,
    "lib/crew/module.ts": hostManifest(
      "crew",
      runtime(
        "crew-sync",
        '{ brain: { module: "./runtime/brain", hosts: ["brain"] }, desktop: "@/lib/crew/runtime/desktop", mobile: "./runtime/missing" }'
      )
    ),
    "lib/crew/runtime/brain.ts": "export async function start() {}\n",
    "lib/crew/runtime/desktop.ts": "export const begin = () => undefined\n",
    "lib/pet/module.ts": hostManifest(
      "pet",
      runtime(
        "crew-sync",
        '{ desktop: "./runtime/renderer" }',
        '{ brain: "No pet on a Host.", mobile: "No pet window on a phone." }'
      )
    ),
    "lib/pet/runtime/renderer.ts": "const start = () => undefined\nexport { start }\n",
  })
  const errors = result.errors.filter((error) => error.includes("runtime"))
  assert.deepEqual(errors.sort(), [
    "lib/crew/module.ts: runtimes[0].adapters.desktop: lib/crew/runtime/desktop.ts exports no `start`",
    'lib/crew/module.ts: runtimes[0].adapters.mobile: "./runtime/missing" does not resolve',
    'lib/pet/module.ts: runtime crew-sync is also contributed by "crew"',
  ])
})

test("validateUiManifest checks slots against the canonical points; nav is a host field", () => {
  assert.deepEqual(
    validateUiManifest(
      { id: "crew", slots: { "chat.header": { $lazy: "./x" } } },
      "crew",
      VOCABULARY
    ),
    []
  )
  const errors = validateUiManifest(
    { id: "crew", slots: { "chat.nowhere": { $lazy: "./x" }, "chat.header": "x" }, nav: [] },
    "crew",
    VOCABULARY
  )
  assert.ok(errors.includes('slots["chat.nowhere"] is not a CANONICAL_EXTENSION_POINTS entry'))
  assert.ok(errors.some((e) => e.startsWith('slots["chat.header"] is a lazy entry')))
  assert.ok(errors.includes('unknown field "nav"'))
})

test("the gate reads the spot icons and extension points from the tree, and nav ids clash", () => {
  const navManifest = (id) =>
    HOST_MANIFEST.replace('id: "crew",', `id: "${id}",`).replace(
      "  searchProviders:",
      `  nav: [{ id: "crew", route: "/${id}", label: "${id}.nav.label", icon: "Users", spotIcon: "nope", group: "feature", category: "agents", mobileShortcut: {} }],\n  searchProviders:`
    )
  const result = run(
    moduleTree({
      "components/mobile/mobile-spot-icon.tsx":
        'export const MOBILE_SPOT_ICON_NAMES = ["agent-teams", "fleet"] as const\n',
      "packages/plugin-contract/src/lib/plugin/contracts/plugin-points.ts": [
        "export const CANONICAL_EXTENSION_POINTS = [",
        "  // A comment between entries is skipped.",
        '  "chat.header",',
        "] as const",
        "",
      ].join("\n"),
      "components/crew/module.ui.ts": UI_MANIFEST.replace(
        "  settingsSections:",
        '  slots: { "chat.footer": () => import("./section") },\n  settingsSections:'
      ),
      "lib/crew/module.ts": navManifest("crew"),
      "lib/other/module.ts": navManifest("other"),
      "lib/other/search.ts": "export const searchProviders = []\n",
      "lib/other/slash.ts": "export const run = () => {}\n",
    })
  )
  assert.ok(
    result.errors.some((e) => e.includes('nav[0].spotIcon "nope" is not a MobileSpotIconName'))
  )
  assert.ok(
    result.errors.some((e) =>
      e.includes('slots["chat.footer"] is not a CANONICAL_EXTENSION_POINTS entry')
    )
  )
  assert.ok(
    result.errors.some((e) => e.includes('navigation entry crew is also contributed by "crew"'))
  )
})

test("G7: the registries load what the manifests import eagerly, nothing lazy", () => {
  const result = run(moduleTree())
  // lib/modules/define.ts only: not the manifests themselves, not the lazy
  // targets and not the type-only manifest-types.ts.
  assert.equal(result.measures.size.registryEagerFiles, 1)
})

test("G7: an import() that runs as the module loads is eager", () => {
  const tree = moduleTree()
  tree["lib/modules/define.ts"] = `void import("./eager")\n${tree["lib/modules/define.ts"]}`
  tree["lib/modules/eager.ts"] = "export const eager = 1\n"
  assert.equal(run(tree).measures.size.registryEagerFiles, 2)
})

test("runsAtLoad: top level, IIFEs and static initializers run; function bodies wait", () => {
  const source = [
    'void import("./top")',
    'await import("./awaited")',
    'const required = require("./required");',
    '(async () => { await import("./iife") })();',
    'void (function () { return import("./named-iife") })()',
    'export const later = () => import("./arrow")',
    'function hoisted() { return import("./declared") }',
    'setTimeout(() => import("./callback"), 0)',
    'class Holder { static field = import("./static"); instance = import("./instance"); static { void import("./block") } method() { return import("./method") } }',
    "",
  ].join("\n")
  const ast = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true)
  const calls = new Map()
  const walk = (node) => {
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    )
      calls.set(node.arguments[0].text, runsAtLoad(node))
    ts.forEachChild(node, walk)
  }
  walk(ast)
  assert.deepEqual(Object.fromEntries(calls), {
    "./top": true,
    "./awaited": true,
    "./required": true,
    "./iife": true,
    "./named-iife": true,
    "./arrow": false,
    "./declared": false,
    "./callback": false,
    "./static": true,
    "./instance": false,
    "./block": true,
    "./method": false,
  })
})

test("G7: another data-only module does not count as eager growth", () => {
  const tree = moduleTree()
  tree["lib/second/module.ts"] = [
    'import { defineHostModule } from "@/lib/modules/define"',
    'export default defineHostModule({ id: "second", kind: "module", stage: "stable" })',
    "",
  ].join("\n")
  tree["lib/second/index.ts"] = "export const second = 1\n"
  const result = run(tree)
  assert.equal(result.measures.size.registryEagerFiles, 1)
})

// ------------------------------------------------------------ cycles

test("G6: largestComponent finds the biggest strongly connected component", () => {
  const graph = new Map([
    ["a", new Set(["b"])],
    ["b", new Set(["c"])],
    ["c", new Set(["a"])],
    ["d", new Set(["a"])],
  ])
  assert.equal(largestComponent(graph).largest, 3)
})

test("G6: a dependsOn cycle is an error", () => {
  const manifest = (id, dep) => `import { defineHostModule } from "@/lib/modules/define"
export default defineHostModule({ id: "${id}", kind: "module", stage: "beta", dependsOn: ["${dep}"] })
`
  const result = run({
    [OWNERSHIP_FILE]: ownership({ modules: "kernel" }),
    "lib/modules/define.ts": "export const defineHostModule = (m) => m\n",
    "lib/one/module.ts": manifest("one", "two"),
    "lib/two/module.ts": manifest("two", "one"),
  })
  assert.ok(result.errors.some((e) => e.startsWith("dependsOn cycle: one → two")))
})

// ------------------------------------------------------------ size and vendors

test("G7: tables, SettingsState members and settings-store importers are counted", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({
      "data-governance": "foundation",
      "settings-store": "kernel",
      chat: "kernel",
    }),
    "lib/data-governance/table-catalog.ts": `export const CORE_TABLE_NAMES = ["a", "b", "c"] as const\n`,
    "stores/settings/settings-store.ts": `interface Base { x: 1 }\ninterface SettingsState extends Base { a: 1; b: 2 }\nexport const useSettingsStore = 1\n`,
    "stores/settings/index.ts": `export * from "./settings-store"\n`,
    "lib/chat/a.ts": `import { useSettingsStore } from "@/stores/settings"\nexport const a = useSettingsStore\n`,
  })
  assert.deepEqual(result.measures.size, {
    modules: 0,
    experimental: 0,
    tables: 3,
    unclaimedTables: 3,
    singleUserDataModules: 0,
    settingsStateMembers: 3,
    settingsStoreImporters: 1,
    registryEagerFiles: 0,
  })
})

test("G8: a framework comparing or importing a vendor is a violation; shared adapter plumbing is not", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ connectors: "module", github: "module" }),
    "lib/connectors/bus.ts": `import { lark } from "@/lib/connectors/adapters/lark/index"
import { mapper } from "@/lib/connectors/adapters/_shared/mapper"
import { gh } from "@/lib/github/client"
export const route = (p: string) => (p === "lark" ? lark : p === "permission-matrix-row" ? mapper : gh)
`,
    "lib/connectors/adapters/lark/index.ts": `export const lark = 1\nexport const isMe = (p: string) => p === "lark"\n`,
    "lib/connectors/adapters/_shared/mapper.ts": "export const mapper = 1\n",
    "lib/connectors/lark-helper.ts": "export const h = 1\n",
    "lib/github/client.ts": "export const gh = 1\n",
  })
  assert.deepEqual(result.measures.vendorNeutral, [
    'lib/connectors/bus.ts :: compares "lark"',
    "lib/connectors/bus.ts :: imports lib/connectors/adapters/lark/index.ts",
    "lib/connectors/bus.ts :: imports lib/github/client.ts",
    "lib/connectors/lark-helper.ts :: vendor file",
  ])
})

test("G8: a vendor catalog may import framework files and implementation entries only", () => {
  const result = run({
    [OWNERSHIP_FILE]: ownership({ connectors: "module" }),
    "lib/connectors/vendor-contribution.ts": `import { CONNECTOR_VENDORS } from "./adapters/_vendors"
export const all = () => CONNECTOR_VENDORS
`,
    "lib/connectors/adapters/_vendors.ts": `import type { Contribution } from "../types"
import { lark } from "./lark/contribution"
import { slack } from "./slack/index"
import { helper } from "./_shared/helper"
export const CONNECTOR_VENDORS: Contribution[] = [lark, slack, helper]
`,
    "lib/connectors/types.ts": "export type Contribution = number\n",
    "lib/connectors/adapters/lark/contribution.ts": "export const lark = 1\n",
    "lib/connectors/adapters/slack/index.ts": "export const slack = 2\n",
    "lib/connectors/adapters/_shared/helper.ts": "export const helper = 3\n",
  })
  assert.deepEqual(result.measures.vendorNeutral, [
    "lib/connectors/adapters/_vendors.ts :: catalog imports lib/connectors/adapters/_shared/helper.ts",
    "lib/connectors/adapters/_vendors.ts :: catalog imports lib/connectors/adapters/slack/index.ts",
  ])
})

// ------------------------------------------------------------ compare and main

const MEASURES = {
  direction: ["a -> b", "c -> d"],
  cycles: { largestLibComponent: 5 },
  cycleMembers: ["a", "b", "c", "d", "e"],
  size: {
    modules: 2,
    experimental: 0,
    tables: 3,
    unclaimedTables: 2,
    singleUserDataModules: 1,
    settingsStateMembers: 4,
    settingsStoreImporters: 5,
    registryEagerFiles: 3,
  },
  publicApi: ["lib/a/x.ts -> lib/b/y.ts"],
  tableAccess: ["lib/a/x.ts -> notes"],
  vendorNeutral: ["x :: vendor file"],
}

test("G2 fails on an edge the baseline does not have, since M1", () => {
  const { failures } = compare(MEASURES, { ...MEASURES, direction: ["a -> b"] })
  assert.equal(failures.length, 1)
  assert.ok(failures[0].startsWith("G2 direction: 1 new edge(s)"))
  assert.ok(failures[0].endsWith("\n  c -> d"))
  const paid = compare({ ...MEASURES, direction: ["a -> b"] }, MEASURES)
  assert.deepEqual(paid.failures, [])
  assert.ok(paid.hints.includes("direction: 1 baselined item(s) repaid"))
})

test("G3 fails on an import the baseline does not have and hints when one is repaid", () => {
  const grown = compare(
    { ...MEASURES, publicApi: [...MEASURES.publicApi, "lib/a/x.ts -> lib/c/z.ts"] },
    MEASURES
  )
  assert.equal(grown.failures.length, 1)
  assert.ok(grown.failures[0].startsWith("G3 public API: 1 new import(s)"))
  assert.ok(grown.failures[0].endsWith("\n  lib/a/x.ts -> lib/c/z.ts"))
  const paid = compare({ ...MEASURES, publicApi: [] }, MEASURES)
  assert.deepEqual(paid.failures, [])
  assert.ok(paid.hints.includes("publicApi: 1 baselined item(s) repaid"))
})

test("G4 fails on a settings access the baseline does not have and hints when one is repaid", () => {
  const known = { ...MEASURES, settingsAccess: ["lib/a/x.ts -> ttsRate"] }
  const grown = compare(
    { ...known, settingsAccess: [...known.settingsAccess, "lib/c/z.ts -> petSettings"] },
    known
  )
  assert.equal(grown.failures.length, 1)
  assert.ok(grown.failures[0].startsWith("G4 settings access: 1 new use(s)"))
  assert.ok(grown.failures[0].endsWith("\n  lib/c/z.ts -> petSettings"))
  const paid = compare({ ...known, settingsAccess: [] }, known)
  assert.deepEqual(paid.failures, [])
  assert.ok(paid.hints.includes("settingsAccess: 1 baselined item(s) repaid"))
})

test("G4 fails on a table access the baseline does not have and hints when one is repaid", () => {
  const grown = compare(
    { ...MEASURES, tableAccess: [...MEASURES.tableAccess, "lib/c/z.ts -> crews"] },
    MEASURES
  )
  assert.equal(grown.failures.length, 1)
  assert.ok(grown.failures[0].startsWith("G4 table access: 1 new direct access(es)"))
  assert.ok(grown.failures[0].endsWith("\n  lib/c/z.ts -> crews"))
  const paid = compare({ ...MEASURES, tableAccess: [] }, MEASURES)
  assert.deepEqual(paid.failures, [])
  assert.ok(paid.hints.includes("tableAccess: 1 baselined item(s) repaid"))
  const unclaimed = compare(
    { ...MEASURES, size: { ...MEASURES.size, unclaimedTables: 3, singleUserDataModules: 2 } },
    MEASURES
  )
  assert.deepEqual(unclaimed.failures, [
    "G7 size.unclaimedTables: 3 > baseline 2",
    "G7 size.singleUserDataModules: 2 > baseline 1",
  ])
})

test("G6, G7 and G8 fail on growth and hint when paid down", () => {
  const grown = compare(
    {
      ...MEASURES,
      cycles: { largestLibComponent: 6 },
      vendorNeutral: ["x :: vendor file", "y :: vendor file"],
    },
    MEASURES
  )
  assert.ok(
    grown.failures.some((f) => f.startsWith("G6 cycles.largestLibComponent: 6 > baseline 5"))
  )
  assert.ok(
    grown.failures.some((f) => f.startsWith("G8 vendor-neutral frameworks: 1 new violation"))
  )
  const paid = compare({ ...MEASURES, size: { ...MEASURES.size, tables: 2 } }, MEASURES)
  assert.deepEqual(paid.failures, [])
  assert.ok(paid.hints.includes("size.tables: 2 < baseline 3"))
})

test("G6: value imports through types/ and stores/ close a cycle as lib/ ones do", () => {
  // a's half of the cycle passes through types/b/ (b's) and stores/c/ (c's);
  // a type-only import adds no edge.
  const result = run({
    [OWNERSHIP_FILE]: ownership({ a: "kernel", b: "kernel", c: "kernel", d: "kernel" }),
    "lib/a/m.ts": `import { B } from "@/types/b/vocab"\nimport type { D } from "@/lib/d/m"\nexport const a = B\n`,
    "types/b/vocab.ts": `import { c } from "@/stores/c/store"\nexport const B = c\n`,
    "stores/c/store.ts": `import { a } from "@/lib/a/m"\nexport const c = a\n`,
    "lib/d/m.ts": `import { a } from "@/lib/a/m"\nexport type D = typeof a\nexport const d = a\n`,
  })
  assert.equal(result.measures.cycles.largestLibComponent, 3)
  assert.deepEqual(result.measures.cycleMembers, ["a", "b", "c"])
})

test("G6: a new cycle smaller than the largest fails; every member is recorded", () => {
  // An existing three-node cycle, and a new independent two-node one.
  const result = run({
    [OWNERSHIP_FILE]: ownership({
      a: "kernel",
      b: "kernel",
      c: "kernel",
      x: "kernel",
      y: "kernel",
    }),
    "lib/a/m.ts": `import { b } from "@/lib/b/m"\nexport const a = b\n`,
    "lib/b/m.ts": `import { c } from "@/lib/c/m"\nexport const b = c\n`,
    "lib/c/m.ts": `import { a } from "@/lib/a/m"\nexport const c = a\n`,
    "lib/x/m.ts": `import { y } from "@/lib/y/m"\nexport const x = y\n`,
    "lib/y/m.ts": `import { x } from "@/lib/x/m"\nexport const y = x\n`,
  })
  assert.equal(result.measures.cycles.largestLibComponent, 3)
  assert.deepEqual(result.measures.cycleMembers, ["a", "b", "c", "x", "y"])
  const before = { ...MEASURES, cycles: { largestLibComponent: 3 }, cycleMembers: ["a", "b", "c"] }
  const grown = compare({ ...MEASURES, ...pick(result.measures) }, before)
  assert.ok(
    grown.failures.some((f) => f.startsWith("G6 cycles: 2 node(s) joined a headless cycle")),
    grown.failures.join("\n")
  )
  assert.ok(!grown.failures.some((f) => f.startsWith("G6 cycles.largestLibComponent")))
  const paid = compare({ ...MEASURES, cycleMembers: ["a", "b"] }, MEASURES)
  assert.deepEqual(paid.failures, [])
  assert.ok(paid.hints.includes("cycleMembers: 3 baselined item(s) repaid"))
  // A node's self-import is not a cycle.
  assert.deepEqual(cycleMembers(new Map([["solo", new Set(["solo"])]])), [])
})

/** The G6 measures of a run, to lay over a baseline's. */
const pick = (measures) => ({ cycles: measures.cycles, cycleMembers: measures.cycleMembers })

test("main writes a baseline, then passes against it", () => {
  const root = fixture({
    [OWNERSHIP_FILE]: ownership({ chat: "kernel", pet: "module" }),
    "lib/chat/a.ts": `import { p } from "@/lib/pet/p"\nexport const a = p\n`,
    "lib/pet/p.ts": "export const p = 1\n",
  })
  try {
    assert.equal(main(["--root", root], silent), 1, "no baseline yet")
    assert.equal(main(["--root", root, "--write-baseline"], silent), 0)
    const baseline = JSON.parse(readFileSync(join(root, BASELINE_FILE), "utf8"))
    assert.deepEqual(baseline.direction, ["lib/chat/a.ts -> pet"])
    assert.deepEqual(baseline.publicApi, [])
    assert.equal(main(["--root", root], silent), 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("main refuses to write a baseline over ownership errors", () => {
  const root = fixture({
    [OWNERSHIP_FILE]: ownership({}),
    "lib/orphan/a.ts": "export const a = 1\n",
  })
  try {
    assert.equal(main(["--root", root, "--write-baseline"], silent), 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
