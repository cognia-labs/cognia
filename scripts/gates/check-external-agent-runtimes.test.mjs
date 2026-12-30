import assert from "node:assert/strict"
import { readdirSync } from "node:fs"
import { test } from "node:test"

import {
  checkBundleClassification,
  checkCoverage,
  checkDocs,
  checkInstall,
  checkLaunchParity,
  checkPlatforms,
  checkProbes,
  checkSchema,
  checkWaivers,
  DOC_PAGES,
  runChecks,
  shippedPresetIds,
} from "./check-external-agent-runtimes.mjs"

const POLICY = {
  binaryAllowlist: { commands: ["codex", "droid"] },
  npxPackageAllowlist: { packages: ["@zed-industries/codex-acp"] },
}

const PRESETS_SOURCE = `
export type ExternalAgentPresetId =
  | "codex"
  | "droid"
  | "custom"

/** next block */
`

function runtime(overrides = {}) {
  return {
    runtimeId: "droid",
    presetIds: ["droid"],
    displayName: "Droid",
    ownership: "system",
    protocol: "acp",
    transport: "stdio",
    platforms: ["darwin", "linux"],
    systemCommand: "droid",
    launchArgs: [],
    versionProbe: { args: ["--version"], parser: "semver-anywhere", timeoutMs: 10000 },
    sandbox: { required: true, windowsExceptionEligible: false },
    docsUrl: "https://docs.example.test/droid",
    ...overrides,
  }
}

function catalog(runtimes, waivers = {}) {
  return { version: 1, runtimes, unpinnedLaunchWaivers: { runtimes: waivers } }
}

// ---------------------------------------------------------------------------

test("the real catalog passes every check", () => {
  assert.deepEqual(runChecks(), [])
})

test("shippedPresetIds reads the preset union and drops custom", () => {
  assert.deepEqual(shippedPresetIds(PRESETS_SOURCE), ["codex", "droid"])
})

test("shippedPresetIds reads TypeScript syntax without matching comments or trailing declarations", () => {
  const source = `export type ExternalAgentPresetId =
    | 'codex' // 'not-a-preset'
    | 'droid'
    | 'custom';
export const unrelated = "also-not-a-preset";`
  assert.deepEqual(shippedPresetIds(source), ["codex", "droid"])
})

test("shippedPresetIds refuses a relocated, missing or unexported declaration", () => {
  for (const source of [
    'export type { ExternalAgentPresetId } from "./contract"',
    'export type RenamedPresetId = "codex"',
    'type ExternalAgentPresetId = "codex"',
  ]) {
    assert.throws(() => shippedPresetIds(source), /exported ExternalAgentPresetId declaration/)
  }
})

test("shippedPresetIds refuses an open union instead of silently omitting its members", () => {
  for (const type of ['"codex" | string', '"codex" | OtherPresetId']) {
    assert.throws(
      () => shippedPresetIds(`export type ExternalAgentPresetId = ${type}`),
      /closed string-literal union/
    )
  }
})

test("shippedPresetIds refuses syntax errors and a declaration with no executable presets", () => {
  assert.throws(
    () => shippedPresetIds("export type ExternalAgentPresetId = |"),
    /cannot parse preset contract/
  )
  assert.throws(
    () => shippedPresetIds('export type ExternalAgentPresetId = "custom"'),
    /contains no executable preset ids/
  )
})

// --- schema ----------------------------------------------------------------

test("schema rejects a duplicate runtime id", () => {
  const errors = checkSchema(catalog([runtime(), runtime()]))
  assert.ok(errors.some((e) => e.includes("duplicate runtimeId")))
})

test("schema requires a system runtime to name its command", () => {
  const errors = checkSchema(catalog([runtime({ systemCommand: undefined })]))
  assert.ok(errors.some((e) => e.includes("must name the command it launches")))
})

test("schema rejects a remote runtime that claims a local command", () => {
  const errors = checkSchema(
    catalog([runtime({ ownership: "remote", versionProbe: undefined, systemCommand: "droid" })])
  )
  assert.ok(errors.some((e) => e.includes("launches nothing locally")))
})

test("schema requires a version probe for anything launched locally", () => {
  const errors = checkSchema(catalog([runtime({ versionProbe: undefined })]))
  assert.ok(errors.some((e) => e.includes("how to read its version")))
})

test("schema rejects an unbounded version probe", () => {
  const errors = checkSchema(
    catalog([runtime({ versionProbe: { args: [], parser: "semver-anywhere", timeoutMs: 0 } })])
  )
  assert.ok(errors.some((e) => e.includes("positive bound")))
})

test("schema rejects certified versions with no range to sit inside", () => {
  const errors = checkSchema(catalog([runtime({ certifiedVersions: ["1.0.0"] })]))
  assert.ok(errors.some((e) => e.includes("without a supportedRange")))
})

test("schema rejects an inexact certified version", () => {
  const errors = checkSchema(
    catalog([runtime({ supportedRange: ">=1.0.0", certifiedVersions: ["^1.0.0"] })])
  )
  assert.ok(errors.some((e) => e.includes("not an exact version")))
})

test("schema accepts a well-formed entry", () => {
  assert.deepEqual(checkSchema(catalog([runtime()])), [])
})

// --- coverage --------------------------------------------------------------

test("coverage fails clearly when the owning preset declaration cannot be read", () => {
  const errors = checkCoverage(catalog([]), 'export type RenamedPresetId = "codex"')
  assert.equal(errors.length, 1)
  assert.match(errors[0], /cannot determine shipped presets/)
  assert.match(errors[0], /exported ExternalAgentPresetId declaration/)
})

test("coverage fails when a shipped preset has no runtime", () => {
  const errors = checkCoverage(catalog([runtime()]), PRESETS_SOURCE)
  assert.ok(errors.some((e) => e.includes('preset "codex" has no runtime catalog entry')))
})

test("coverage fails when a runtime names a preset the app does not ship", () => {
  const errors = checkCoverage(
    catalog([
      runtime({ presetIds: ["droid", "ghost"] }),
      runtime({ runtimeId: "c", presetIds: ["codex"] }),
    ]),
    PRESETS_SOURCE
  )
  assert.ok(errors.some((e) => e.includes('"ghost"')))
})

test("coverage fails when two runtimes claim the same preset", () => {
  const errors = checkCoverage(
    catalog([runtime(), runtime({ runtimeId: "other" })]),
    PRESETS_SOURCE
  )
  assert.ok(errors.some((e) => e.includes("claimed by both")))
})

// --- install ---------------------------------------------------------------

const installErrors = (...install) => checkInstall(catalog([runtime({ install })]))

test("install accepts every kind of method, and a runtime that has none", () => {
  assert.deepEqual(checkInstall(catalog([runtime()])), [])
  assert.deepEqual(
    installErrors(
      { kind: "npm", package: "@example/agent@1.2.3" },
      { kind: "brew", formula: "example/tap/agent", cask: true },
      { kind: "uv", package: "agent[acp]", args: ["--python", "python3.12"] },
      { kind: "script", url: "https://example.test/install", shell: "sh", env: { QUIET: "1" } }
    ),
    []
  )
})

test("install refuses anything a shell would read as syntax", () => {
  for (const method of [
    { kind: "npm", package: "agent; rm -rf ~" },
    { kind: "npm", package: undefined },
    { kind: "brew", formula: "$(whoami)" },
    { kind: "uv", package: "agent", args: ["--with", "a b"] },
    { kind: "script", url: "https://example.test/i|sh", shell: "sh" },
    { kind: "script", url: "https://example.test/i", shell: "sh", env: { QUIET: "`id`" } },
  ]) {
    assert.match(installErrors(method).join("\n"), /cannot be put on a command line/)
  }
})

test("install refuses an unknown kind, plain http and a shell that is not one", () => {
  assert.match(installErrors({ kind: "curl" }).join(), /unknown kind "curl"/)
  assert.match(
    installErrors({ kind: "script", url: "http://example.test/i", shell: "sh" }).join(),
    /not served over https/
  )
  assert.match(
    installErrors({ kind: "script", url: "https://example.test/i", shell: "zsh" }).join(),
    /shell must be sh or bash/
  )
  assert.match(
    installErrors({
      kind: "script",
      url: "https://example.test/i",
      shell: "sh",
      env: { "A B": "1" },
    }).join(),
    /"A B" is not a variable name/
  )
})

test("install belongs to runtimes the user installs, and names at least one way", () => {
  assert.match(installErrors().join(), /non-empty array/)
  assert.match(
    checkInstall(
      catalog([runtime({ ownership: "managed", install: [{ kind: "npm", package: "a" }] })])
    ).join(),
    /only a system runtime/
  )
})

test("a runtime the user installs links to the vendor's instructions", () => {
  assert.match(checkInstall(catalog([runtime({ docsUrl: undefined })])).join(), /https docsUrl/)
  assert.deepEqual(
    checkInstall(catalog([runtime({ ownership: "remote", docsUrl: undefined })])),
    []
  )
})

// --- waivers ---------------------------------------------------------------

const unpinned = runtime({
  runtimeId: "codex-acp",
  presetIds: ["codex"],
  systemCommand: "npx",
  launchArgs: ["-y", "@zed-industries/codex-acp"],
})

test("waivers fail an unpinned launch with no reason recorded", () => {
  const errors = checkWaivers(catalog([unpinned]))
  assert.ok(errors.some((e) => e.includes("no waiver")))
})

test("waivers fail a reason too short to be a reason", () => {
  const errors = checkWaivers(catalog([unpinned], { "codex-acp": "todo" }))
  assert.ok(errors.some((e) => e.includes("too short")))
})

test("waivers accept an unpinned launch with a written reason", () => {
  const errors = checkWaivers(
    catalog([unpinned], {
      "codex-acp": "No vetted lock asset has been curated for a pinned version yet.",
    })
  )
  assert.deepEqual(errors, [])
})

test("waivers reject a stale row, so the list can only shrink", () => {
  const errors = checkWaivers(
    catalog([runtime()], { droid: "This runtime was pinned last release but the row stayed." })
  )
  assert.ok(errors.some((e) => e.includes("remove the waiver")))
})

test("waivers detect a package runner behind a Windows suffix", () => {
  const errors = checkWaivers(catalog([runtime({ systemCommand: "npx.cmd" })]))
  assert.ok(errors.some((e) => e.includes("no waiver")))
})

test("waivers require the block to exist at all", () => {
  const errors = checkWaivers({ version: 1, runtimes: [] })
  assert.ok(errors.some((e) => e.includes("missing unpinnedLaunchWaivers")))
})

// --- launch parity ---------------------------------------------------------

test("launch parity fails a command outside the security policy allowlist", () => {
  const errors = checkLaunchParity(catalog([runtime({ systemCommand: "rogue" })]), POLICY)
  assert.ok(errors.some((e) => e.includes("binary allowlist")))
})

test("launch parity fails a package outside the npx allowlist", () => {
  const errors = checkLaunchParity(
    catalog([runtime({ systemCommand: "npx", launchArgs: ["-y", "@evil/pkg"] })]),
    POLICY
  )
  assert.ok(errors.some((e) => e.includes("npx allowlist")))
})

test("launch parity fails a package runner that names no package", () => {
  const errors = checkLaunchParity(
    catalog([runtime({ systemCommand: "npx", launchArgs: ["-y"] })]),
    POLICY
  )
  assert.ok(errors.some((e) => e.includes("names no package")))
})

test("launch parity accepts allowlisted commands and packages", () => {
  assert.deepEqual(checkLaunchParity(catalog([runtime(), unpinned]), POLICY), [])
})

test("launch parity ignores a remote runtime with no command", () => {
  assert.deepEqual(
    checkLaunchParity(
      catalog([runtime({ ownership: "remote", systemCommand: undefined })]),
      POLICY
    ),
    []
  )
})

// --- platforms -------------------------------------------------------------

test("platforms reject an unknown platform id", () => {
  const errors = checkPlatforms(catalog([runtime({ platforms: ["darwin", "solaris"] })]))
  assert.ok(errors.some((e) => e.includes('unknown platform "solaris"')))
})

test("platforms reject a runtime that supports nothing", () => {
  const errors = checkPlatforms(catalog([runtime({ platforms: [] })]))
  assert.ok(errors.some((e) => e.includes("supports no platform")))
})

test("platforms reject a Windows-eligible runtime that does not support Windows", () => {
  const errors = checkPlatforms(
    catalog([
      runtime({
        platforms: ["darwin"],
        sandbox: { required: true, windowsExceptionEligible: true },
      }),
    ])
  )
  assert.ok(errors.some((e) => e.includes("does not support win32")))
})

// --- probes ----------------------------------------------------------------

test("probes reject a package runner that probes a different package than it launches", () => {
  // The shape the catalog shipped with: `args: ["--version"]` alone, which
  // resolves to `npx --version` — the runner's own version, not the runtime's.
  const errors = checkProbes(
    catalog([
      runtime({
        systemCommand: "npx",
        launchArgs: ["-y", "@zed-industries/codex-acp"],
        versionProbe: { args: ["--version"], parser: "semver-anywhere", timeoutMs: 20000 },
      }),
    ])
  )
  assert.ok(errors.some((e) => e.includes("would not be the version that runs")))
})

test("probes accept a package runner that names the launched package", () => {
  assert.deepEqual(
    checkProbes(
      catalog([
        runtime({
          systemCommand: "npx",
          launchArgs: ["-y", "@zed-industries/codex-acp", "--acp"],
          versionProbe: {
            args: ["-y", "@zed-industries/codex-acp", "--version"],
            parser: "semver-anywhere",
            timeoutMs: 20000,
          },
        }),
      ])
    ),
    []
  )
})

test("probes reject one that repeats a launch mode flag", () => {
  const errors = checkProbes(
    catalog([
      runtime({
        systemCommand: "copilot",
        launchArgs: ["--acp"],
        versionProbe: { args: ["--acp", "--version"], parser: "semver-anywhere", timeoutMs: 10000 },
      }),
    ])
  )
  assert.ok(errors.some((e) => e.includes('repeats the launch flag "--acp"')))
})

test("probes tolerate the runner's own -y, which is not a launch mode", () => {
  assert.deepEqual(
    checkProbes(
      catalog([
        runtime({
          systemCommand: "npx",
          launchArgs: ["-y", "pi-acp"],
          versionProbe: {
            args: ["-y", "pi-acp", "--version"],
            parser: "semver-anywhere",
            timeoutMs: 20000,
          },
        }),
      ])
    ),
    []
  )
})

test("probes reject an empty argument vector", () => {
  const errors = checkProbes(
    catalog([runtime({ versionProbe: { args: [], parser: "semver-anywhere", timeoutMs: 10000 } })])
  )
  assert.ok(errors.some((e) => e.includes("starts the agent")))
})

test("probes allow a managed runtime with no command, and reject a system one", () => {
  const managed = checkProbes(
    catalog([runtime({ ownership: "managed", systemCommand: undefined })])
  )
  assert.deepEqual(managed, [])

  const system = checkProbes(catalog([runtime({ systemCommand: undefined })]))
  assert.ok(system.some((e) => e.includes("names no command to run it against")))
})

// --- bundle classification -------------------------------------------------

test("a catalog runtime the bundle pins do not classify fails the catalog gate", () => {
  // The 2026-10-27 catalog commit added 18 runtimes without bundle entries;
  // only the Runner and bundle image builds noticed, at release time.
  const pins = {
    runtimes: [
      { id: "codex", version: "1.0.0" },
      { id: "kimi", unavailable: "A system runtime with no distribution." },
    ],
  }
  const entries = [
    runtime({ runtimeId: "codex", presetIds: ["codex"] }),
    runtime({ runtimeId: "kimi", presetIds: ["kimi"] }),
  ]
  assert.deepEqual(checkBundleClassification(catalog(entries), pins), [])

  const errors = checkBundleClassification(
    catalog([...entries, runtime({ runtimeId: "auggie", presetIds: ["auggie"] })]),
    pins
  )
  assert.equal(errors.length, 1)
  assert.match(
    errors[0],
    /^auggie: neither bundled nor marked unavailable in deploy\/bundle\/agent-versions\.json/
  )
})

// --- orchestration ---------------------------------------------------------

test("a schema failure short-circuits instead of cascading", () => {
  const errors = runChecks({
    catalog: catalog([{ runtimeId: "broken" }]),
    policy: POLICY,
    presetsSource: PRESETS_SOURCE,
  })
  assert.ok(errors.length > 0)
  assert.ok(errors.every((e) => e.startsWith("broken:") || e.includes("external-agent-runtimes")))
})

test("only a declared fixed Codebuff bundle can use Node without broad interpreter authority", () => {
  const policy = {
    ...POLICY,
    bundledNodeBridges: { codebuff: { file: "codebuff.cjs", args: ["--cognia-codebuff-bridge"] } },
  }
  const entry = runtime({
    runtimeId: "codebuff",
    presetIds: ["codebuff"],
    protocol: "codebuff-sdk",
    systemCommand: "node",
    bundledBridgeId: "codebuff",
  })
  assert.deepEqual(checkLaunchParity(catalog([entry]), policy), [])
  for (const bad of [
    { ...entry, bundledBridgeId: undefined },
    { ...entry, bundledBridgeId: "unknown" },
    { ...entry, launchArgs: ["--eval", "arbitrary()"] },
    { ...entry, protocol: "acp" },
    { ...entry, systemCommand: "/untrusted/node" },
    { ...entry, presetIds: ["droid"] },
  ])
    assert.ok(checkLaunchParity(catalog([bad]), policy).length > 0)
  assert.ok(
    checkLaunchParity(catalog([entry]), {
      ...policy,
      bundledNodeBridges: { codebuff: { file: "other.cjs", args: ["--cognia-codebuff-bridge"] } },
    }).length > 0
  )
})

test("an empty certification list does not invent a supported version range", () => {
  assert.deepEqual(
    checkSchema(catalog([runtime({ certifiedVersions: [], supportedRange: undefined })])),
    []
  )
  assert.ok(
    checkSchema(
      catalog([runtime({ certifiedVersions: ["1.0.0"], supportedRange: undefined })])
    ).some((error) => error.includes("supportedRange"))
  )
})

// --- documentation ---------------------------------------------------------

const EN_INDEX = "docs/content/docs/en/chat/external-agents/index.mdx"
const ZH_INDEX = "docs/content/docs/zh/chat/external-agents/index.mdx"
const DOC_CATALOG = catalog([
  runtime(),
  runtime({ runtimeId: "codex", presetIds: ["codex", "codex-b"], protocol: "codex-app-server" }),
])
const EN_PAGE =
  "1 of the 2 runtimes speak ACP. The catalog has 3 presets. See `lib/a.ts` and `plugins/x/`."
const ZH_PAGE = "2 个运行时中的 1 个走 ACP。共 3 个预设。见 `lib/a.ts`。"
const everyPath = { pathExists: () => true }

test("docs accept counts and paths that match, in both languages", () => {
  assert.deepEqual(
    checkDocs(DOC_CATALOG, { [EN_INDEX]: EN_PAGE, [ZH_INDEX]: ZH_PAGE }, everyPath),
    []
  )
})

test("docs reject each wrong count", () => {
  for (const [page, source, kind] of [
    [EN_INDEX, EN_PAGE.replace("2 runtimes", "9 runtimes"), "runtimes"],
    [EN_INDEX, EN_PAGE.replace("3 presets", "9 presets"), "presets"],
    [EN_INDEX, EN_PAGE.replace("1 of the", "9 of the"), "ACP runtimes"],
    [EN_INDEX, `${EN_PAGE} <Stat label="Presets" value="9" />`, "presets"],
    [EN_INDEX, `${EN_PAGE} 9 runtimes on ACP`, "ACP runtimes"],
    [ZH_INDEX, ZH_PAGE.replace("2 个运行时", "9 个运行时"), "runtimes"],
    [ZH_INDEX, ZH_PAGE.replace("3 个预设", "9 个预设"), "presets"],
    [ZH_INDEX, ZH_PAGE.replace("中的 1 个", "中的 9 个"), "ACP runtimes"],
  ]) {
    const errors = checkDocs(DOC_CATALOG, { [page]: source }, everyPath)
    assert.equal(errors.length, 1, errors.join("\n"))
    assert.ok(errors[0].includes(`states 9 ${kind},`), errors[0])
  }
})

test("docs fail when a page stops stating a count the gate expects", () => {
  const errors = checkDocs(
    DOC_CATALOG,
    { [EN_INDEX]: EN_PAGE.replace("3 presets", "several presets") },
    everyPath
  )
  assert.equal(errors.length, 1)
  assert.match(errors[0], /no longer states the number of presets/)
})

test("docs reject a repository path that does not exist", () => {
  const errors = checkDocs(
    DOC_CATALOG,
    {
      [EN_INDEX]: `${EN_PAGE} \`hooks/gone.ts\` \`manager.ts\`\n\`\`\`\nx \`lib/fenced.ts\`\n\`\`\``,
    },
    { pathExists: (path) => path !== "hooks/gone.ts" && path !== "lib/fenced.ts" }
  )
  assert.deepEqual(errors, [`${EN_INDEX}: \`hooks/gone.ts\` does not exist`])
})

test("every external-agent page is held to the path rule, in both languages", () => {
  for (const lang of ["en", "zh"]) {
    const dir = `docs/content/docs/${lang}/chat/external-agents`
    const pages = readdirSync(new URL(`../../${dir}/`, import.meta.url))
      .filter((name) => name.endsWith(".mdx"))
      .map((name) => `${dir}/${name}`)
    assert.ok(pages.length > 0)
    for (const page of pages) {
      assert.ok(DOC_PAGES.includes(page), page)
      const errors = checkDocs(
        DOC_CATALOG,
        { [page]: "`lib/gone.ts`" },
        { pathExists: () => false }
      )
      assert.ok(errors.includes(`${page}: \`lib/gone.ts\` does not exist`), page)
    }
  }
})

test("runChecks reports documentation drift", () => {
  const errors = runChecks({
    catalog: DOC_CATALOG,
    policy: POLICY,
    presetsSource: PRESETS_SOURCE,
    pins: {},
    docPages: { [EN_INDEX]: EN_PAGE.replace("3 presets", "9 presets") },
    ...everyPath,
  })
  assert.ok(errors.includes(`${EN_INDEX}: states 9 presets, the catalog has 3`))
})
