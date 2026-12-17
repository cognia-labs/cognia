import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"

import {
  GENERATED_HOST,
  GENERATED_DEV_IMPORTS,
  GENERATED_TABLE_OWNERS,
  GENERATED_UI,
  findManifestFiles,
  manifestKind,
  renderRegistries,
  validateHostManifest,
  validateUiManifest,
} from "./module-manifests.mjs"

const lazy = (spec) => ({ $lazy: spec })

test("manifestKind recognises the two manifest paths and nothing else", () => {
  assert.deepEqual(manifestKind("lib/pet/module.ts"), {
    layer: "host",
    id: "pet",
    helper: "defineHostModule",
  })
  assert.deepEqual(manifestKind("components/pet/module.ui.ts"), {
    layer: "ui",
    id: "pet",
    helper: "defineUiModule",
  })
  assert.equal(manifestKind("lib/pet/sub/module.ts"), null)
  assert.equal(manifestKind("components/pet/module.ts"), null)
})

test("manifestKind gives a manifest in an aliased plural directory its subsystem's id", () => {
  assert.equal(manifestKind("lib/artifacts/module.ts").id, "artifact")
  assert.equal(manifestKind("components/artifacts/module.ui.ts").id, "artifact")
  assert.equal(manifestKind("lib/media/module.ts").id, "media")
})

test("findManifestFiles lists manifests one directory deep, sorted", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "module-manifests-")))
  try {
    for (const file of [
      "lib/b/module.ts",
      "lib/a/module.ts",
      "lib/a/deep/module.ts",
      "components/a/module.ui.ts",
      "components/a/module.ts",
    ]) {
      mkdirSync(join(root, dirname(file)), { recursive: true })
      writeFileSync(join(root, file), "")
    }
    assert.deepEqual(findManifestFiles(root), [
      "components/a/module.ui.ts",
      "lib/a/module.ts",
      "lib/b/module.ts",
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a slash command is a named, described, lazily loaded descriptor", () => {
  const base = { id: "crew", kind: "module", stage: "beta" }
  assert.deepEqual(
    validateHostManifest(
      {
        ...base,
        searchProviders: lazy("./search"),
        slashCommands: [
          {
            name: "crew",
            description: "Talk.",
            category: "goal",
            argumentHint: "<x>",
            argumentOptions: ["x"],
            load: lazy("./slash"),
          },
        ],
        messages: "crew",
      },
      "crew"
    ),
    []
  )
  const errors = validateHostManifest(
    {
      ...base,
      searchProviders: "./search",
      slashCommands: [
        { name: "/Crew", load: () => 0, extra: 1 },
        { name: "dup", description: "a", load: lazy("./a") },
        { name: "dup", description: "b", load: lazy("./b") },
      ],
    },
    "crew"
  )
  for (const expected of [
    "searchProviders is a lazy entry",
    'slashCommands[0]: unknown field "extra"',
    "slashCommands[0].name is lower-case kebab",
    "slashCommands[0].description is required",
    "slashCommands[0].load is a lazy entry",
    'slashCommands[2].name "dup" is listed twice',
  ])
    assert.ok(
      errors.some((e) => e.startsWith(expected)),
      `${expected} in ${errors}`
    )
})

test("a settings section names its group, a catalog icon, full keys and a lazy load", () => {
  const section = {
    id: "crew",
    group: "agents",
    icon: "Users",
    label: "crew.settingsSection.label",
    description: "crew.settingsSection.description",
    after: "subagents",
    requires: ["keyring"],
    profiles: ["desktop"],
    hostOperation: "crew_get",
    layout: "fill",
    keywords: ["crew"],
    load: lazy("./section"),
  }
  const icons = { iconNames: new Set(["Users"]) }
  assert.deepEqual(
    validateUiManifest({ id: "crew", settingsSections: [section] }, "crew", icons),
    []
  )
  const errors = validateUiManifest(
    {
      id: "crew",
      settingsSections: [
        {
          ...section,
          icon: "Nope",
          label: "plain",
          layout: "wide",
          keywords: "crew",
          hostOperation: "Crew Get",
        },
        { ...section, group: "" },
        section,
      ],
    },
    "crew",
    icons
  )
  for (const expected of [
    'settingsSections[0].icon "Nope" is not a Lucide icon name',
    "settingsSections[0].label is a full i18n key",
    'settingsSections[0].layout is "fill" or absent',
    "settingsSections[0].keywords is a list of strings",
    "settingsSections[0].hostOperation is a host operation name",
    "settingsSections[1].group is required",
    'settingsSections[1].id "crew" is listed twice',
  ])
    assert.ok(
      errors.some((e) => e.startsWith(expected)),
      `${expected} in ${errors}`
    )
})

test("a welcome notice source is a kebab id, a module-range priority and a lazy load", () => {
  const notice = { id: "review-waiting", priority: 40, load: lazy("./notice") }
  assert.deepEqual(validateUiManifest({ id: "delivery", welcomeNotices: [notice] }, "delivery"), [])
  assert.deepEqual(
    validateUiManifest(
      { id: "delivery", welcomeNotices: [{ ...notice, priority: 899 }] },
      "delivery"
    ),
    []
  )
  const errors = validateUiManifest(
    {
      id: "delivery",
      welcomeNotices: [
        { ...notice, id: "Review", priority: 900, load: "./notice", tone: "warning" },
        { ...notice, priority: 0 },
        { ...notice, priority: 1.5 },
        notice,
        "notice",
      ],
    },
    "delivery"
  )
  for (const expected of [
    "welcomeNotices[0].id is lower-case kebab",
    "welcomeNotices[0].priority is an integer from 1 to 899",
    "welcomeNotices[0].load is a lazy entry",
    "welcomeNotices[1].priority is an integer from 1 to 899",
    "welcomeNotices[2].priority is an integer from 1 to 899",
    'welcomeNotices[3].id "review-waiting" is listed twice',
    "welcomeNotices[4] is not an object",
  ])
    assert.ok(
      errors.some((e) => e.startsWith(expected)),
      `${expected} in ${errors}`
    )
  assert.ok(
    errors.some((e) => e.includes("tone")),
    `unknown field reported in ${errors}`
  )
  assert.deepEqual(validateUiManifest({ id: "delivery", welcomeNotices: { notice } }, "delivery"), [
    "welcomeNotices is a list of notice sources",
  ])
})

test("a welcome starter is data: a kebab id, a catalog icon, full keys, a context and an order", () => {
  const starter = {
    id: "tool",
    icon: "Wrench",
    title: "artifacts.welcomeStarters.tool.title",
    prompt: "artifacts.welcomeStarters.tool.prompt",
    context: "any",
    order: 35,
  }
  const vocabulary = {
    iconNames: new Set(["Wrench"]),
    messages: {
      en: { artifacts: { welcomeStarters: { tool: { title: "Build a tool", prompt: "Make…" } } } },
      "zh-CN": { artifacts: { welcomeStarters: { tool: { title: "做个小工具" } } } },
    },
  }
  const ui = (starters, vocab = {}) =>
    validateUiManifest({ id: "artifact", welcomeStarters: starters }, "artifact", vocab)
  assert.deepEqual(ui([starter]), [])
  for (const context of ["workspace", "general"])
    assert.deepEqual(ui([{ ...starter, context }]), [])
  const errors = ui(
    [
      { ...starter, id: "Tool", icon: "wrench-x", load: "./tool" },
      { ...starter, title: "toolTitle", prompt: "" },
      { ...starter, id: "plain", context: "coding", order: 0 },
      { ...starter, id: "half", order: 2.5 },
      starter,
      starter,
      "starter",
    ],
    vocabulary
  )
  for (const expected of [
    "welcomeStarters[0].id is lower-case kebab",
    'welcomeStarters[0].icon "wrench-x" is not a Lucide icon name',
    'welcomeStarters[1].title is a full i18n key ("<namespace>.<key>")',
    "welcomeStarters[1].prompt is required",
    "welcomeStarters[2].context is one of workspace, general, any",
    "welcomeStarters[2].order is a positive integer",
    "welcomeStarters[3].order is a positive integer",
    'welcomeStarters[4].prompt "artifacts.welcomeStarters.tool.prompt" has no zh-CN message',
    'welcomeStarters[5].id "tool" is listed twice',
    "welcomeStarters[6] is not an object",
  ])
    assert.ok(
      errors.some((e) => e.startsWith(expected)),
      `${expected} in ${errors}`
    )
  assert.ok(
    errors.some((e) => e.startsWith("welcomeStarters[0]") && e.includes("load")),
    `unknown field reported in ${errors}`
  )
  assert.ok(
    !errors.some((e) => e.includes("has no en message")),
    `every en key resolves in ${errors}`
  )
  assert.deepEqual(ui({ starter }), ["welcomeStarters is a list of starters"])
})

test("a welcome starter's setting is a dotted path from an AppSettings key", () => {
  const starter = {
    id: "tool",
    icon: "Wrench",
    title: "artifacts.welcomeStarters.tool.title",
    prompt: "artifacts.welcomeStarters.tool.prompt",
    context: "any",
    order: 35,
  }
  const vocabulary = {
    appSettingsKeys: new Set(["artifacts"]),
    appSettingsPaths: new Set(["artifacts", "artifacts.agentAuthoring", "artifacts.agent_mode"]),
  }
  const ui = (setting) =>
    validateUiManifest(
      { id: "artifact", welcomeStarters: [{ ...starter, setting }] },
      "artifact",
      vocabulary
    )
  assert.deepEqual(ui("artifacts.agentAuthoring"), [])
  assert.deepEqual(ui("artifacts.agent_mode"), [])
  assert.deepEqual(ui("artifacts"), [])
  assert.deepEqual(ui("artifacts.agentAuthorng"), [
    'welcomeStarters[0].setting "artifacts.agentAuthorng" is not an AppSettings path',
  ])
  assert.deepEqual(ui("canvas.enabled"), [
    'welcomeStarters[0].setting "canvas.enabled" does not start at an AppSettings key',
  ])
  for (const bad of ["artifacts..agentAuthoring", "artifacts.agent-authoring", "", 3])
    assert.deepEqual(ui(bad), [
      'welcomeStarters[0].setting is a dotted path into AppSettings (e.g. "artifacts.agentAuthoring")',
    ])
  // Blank or whitespace-only i18n messages count as missing.
  assert.deepEqual(
    validateUiManifest({ id: "artifact", welcomeStarters: [starter] }, "artifact", {
      messages: {
        en: { artifacts: { welcomeStarters: { tool: { title: "   ", prompt: "Do it" } } } },
      },
    }),
    ['welcomeStarters[0].title "artifacts.welcomeStarters.tool.title" has no en message']
  )
})

test("renderRegistries imports every manifest in id order and lists it", () => {
  const files = renderRegistries({
    host: [
      { id: "web-reader", file: "lib/web-reader/module.ts" },
      { id: "crew", file: "lib/crew/module.ts" },
    ],
    ui: [],
  })
  const host = files[GENERATED_HOST]
  assert.ok(host.startsWith("// Generated by scripts/build/gen-module-registry.mjs"))
  assert.ok(
    host.includes(
      'import crewModule from "@/lib/crew/module"\nimport webReaderModule from "@/lib/web-reader/module"\n'
    )
  )
  assert.ok(host.endsWith("export const HOST_MODULES = [crewModule, webReaderModule] as const\n"))
  assert.ok(files[GENERATED_UI].endsWith("\n\nexport const UI_MODULES = [] as const\n"))
})

test("web dev defers only optional implementations, keeping shared boot targets eager", () => {
  const files = renderRegistries({
    host: [
      {
        id: "crew",
        file: "lib/crew/module.ts",
        value: {
          searchProviders: lazy("./search"),
          slashCommands: [{ load: lazy("@/lib/crew/command") }, { load: lazy("./desktop") }],
          runtimes: [{ adapters: { desktop: "./desktop" } }],
          tools: { declare: { crew_read: { effect: "read" } }, load: lazy("./tools") },
          builtinSeeds: { load: lazy("./seed") },
          workflowNodes: { load: lazy("./nodes") },
          provides: [{ port: "team-files", load: lazy("./port") }],
        },
      },
    ],
    ui: [
      {
        id: "crew",
        file: "components/crew/module.ui.ts",
        value: {
          slots: { badge: lazy("./badge"), shared: lazy("./dialog") },
          settingsSections: [{ load: lazy("./settings") }],
          effects: [{ load: lazy("./dialog") }],
        },
      },
    ],
  })
  assert.deepEqual(JSON.parse(files[GENERATED_DEV_IMPORTS]), [
    "components/crew/badge",
    "components/crew/settings",
    "lib/crew/command",
    "lib/crew/tools",
  ])
  assert.match(files["lib/modules/generated/tools.ts"], /"crew_read"/)
})

test("the catalog gets only top-level table claims in host order, without any imports", () => {
  const files = renderRegistries({
    host: [
      { id: "pet", file: "lib/pet/module.ts", value: { tables: ["petProfile"] } },
      {
        id: "crew",
        file: "lib/crew/module.ts",
        value: {
          stage: "experimental",
          tables: ["members", "rooms"],
          syncHandlers: { tables: ["syncOnly"], load: lazy("./sync") },
        },
      },
      { id: "empty", file: "lib/empty/module.ts", value: {} },
    ],
    ui: [],
  })
  const owners = files[GENERATED_TABLE_OWNERS]
  assert.ok(owners)
  assert.doesNotMatch(owners, /\bimport\b|syncOnly/)
  assert.ok(owners.includes('[["members","crew"],["rooms","crew"],["petProfile","pet"]]'))
})
