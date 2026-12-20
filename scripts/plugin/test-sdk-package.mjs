#!/usr/bin/env node

import { execFileSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { assertStandaloneDeclaration } from "./generate-author-types.mjs"
import { assertDeclaredArtifacts } from "../../packages/plugin-sdk/scripts/build-package.mjs"
import {
  assertIsolatedWorkspacePackages,
  installedWorkspacePackagePath,
  packWorkspaceClosure,
} from "./packed-workspace.mjs"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const rootManifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))
const packageRoot = join(repoRoot, "packages/plugin-sdk")
const catalog = JSON.parse(
  readFileSync(join(repoRoot, "packages/plugin-contract/contract/catalog.json"), "utf8")
)
const workDir = mkdtempSync(join(tmpdir(), "cognia-plugin-sdk-pack-"))

// Run identical behavior through the installed ESM and CJS SDK entry points.
// Source aliases must not hide a missing runtime-kit dependency or stale bundle.
const adapterRuntimeSmoke = `
  const timestamp = new Date("2026-10-30T00:00:00Z")
  class ProbeAdapter extends BaseProtocolAdapter {
    generateMessageId() { return "author-message" }
    async *prompt() {
      yield { type: "usage_update", timestamp, used: 50000, size: 200000,
        tokenUsage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, cacheReadTokens: 30 } }
      yield { type: "artifact_update", timestamp, artifactId: "a", complete: true,
        blocks: [{ type: "resource", resource: { uri: "probe:file", blob: "AAEC", mimeType: "application/octet-stream" } }] }
      yield { type: "done", timestamp, success: true }
    }
  }
  const result = await new ProbeAdapter().execute("s", { id: "m", role: "user", content: [], timestamp })
  if (!result.success || result.tokenUsage?.totalTokens !== 120 || result.tokenUsage?.cacheReadTokens !== 30)
    throw new Error("packed adapter lost detailed usage")
  const assistant = result.messages.at(-1)
  if (result.finalResponse !== "[file: probe:file]" || assistant?.id !== "author-message" || assistant.content[0]?.resource?.blob !== "AAEC")
    throw new Error("packed adapter lost artifacts or the author message-id override")
`

function installedVersion(packageName) {
  for (const root of [repoRoot, packageRoot]) {
    const manifestPath = join(root, "node_modules", packageName, "package.json")
    if (existsSync(manifestPath)) {
      return JSON.parse(readFileSync(manifestPath, "utf8")).version
    }
  }
  throw new Error(`cannot resolve installed version for ${packageName}`)
}

function run(command, args, cwd = repoRoot) {
  execFileSync(command, args, { cwd, stdio: "inherit" })
}

try {
  const archiveDirectory = join(workDir, "archives")
  mkdirSync(archiveDirectory)
  const tarballs = packWorkspaceClosure(repoRoot, "@cognia/plugin-sdk", archiveDirectory)
  const tarball = tarballs.get("@cognia/plugin-sdk")
  const peerOverrides = new Map()
  for (const name of tarballs.keys()) {
    const manifest = JSON.parse(
      readFileSync(
        join(repoRoot, "packages", name.slice("@cognia/".length), "package.json"),
        "utf8"
      )
    )
    for (const peer of Object.keys(manifest.peerDependencies ?? {})) {
      if (peer.startsWith("@cognia/") || peerOverrides.has(peer)) continue
      const source = rootManifest.dependencies?.[peer]
      if (typeof source === "string" && /^https?:/.test(source)) {
        // URL-only releases (SheetJS) are not served by the npm registry.
        // Repack the installed release into this consumer's artifacts instead
        // of linking it or depending on the upstream CDN during the test.
        const staging = join(workDir, `peer-${peer.replaceAll("/", "-")}`)
        cpSync(join(repoRoot, "node_modules", peer), staging, {
          recursive: true,
          dereference: true,
          filter: (file) =>
            file === join(repoRoot, "node_modules", peer) || !file.includes(`${peer}/node_modules`),
        })
        const before = new Set(readdirSync(archiveDirectory))
        execFileSync("pnpm", ["pack", "--pack-destination", archiveDirectory], {
          cwd: staging,
          stdio: "pipe",
        })
        const archive = readdirSync(archiveDirectory).find(
          (file) => file.endsWith(".tgz") && !before.has(file)
        )
        if (!archive) throw new Error(`No installed peer tarball produced for ${peer}`)
        peerOverrides.set(peer, `file:${join(archiveDirectory, archive)}`)
      } else {
        peerOverrides.set(peer, installedVersion(peer))
      }
    }
  }

  const unpacked = join(workDir, "unpacked")
  mkdirSync(unpacked)
  run("tar", ["-xzf", tarball, "-C", unpacked])
  const packedPackage = join(unpacked, "package")
  assertDeclaredArtifacts(packedPackage)
  const packedFiles = readdirSync(packedPackage)
  for (const expected of ["dist", "contract", "wit", "README.md", "LICENSE", "package.json"]) {
    if (!packedFiles.includes(expected)) throw new Error(`packed SDK is missing ${expected}`)
  }
  if (packedFiles.includes("src")) throw new Error("packed SDK must not contain host-linked source")

  const declarationText = readdirSync(join(packedPackage, "dist"))
    .filter((entry) => /\.d\.(?:c|m)?ts$/.test(entry))
    .map((entry) => readFileSync(join(packedPackage, "dist", entry), "utf8"))
    .join("\n")
  const declarationsWithoutComments = declarationText
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
  if (/\b(?:from|import)\s*\(?["']@\//.test(declarationsWithoutComments)) {
    throw new Error("packed declarations contain a monorepo @/ import")
  }
  assertStandaloneDeclaration(declarationsWithoutComments)
  const packedManifest = JSON.parse(readFileSync(join(packedPackage, "package.json"), "utf8"))
  const cogniaDependencies = Object.keys(packedManifest.dependencies || {}).filter((dependency) =>
    dependency.startsWith("@cognia/")
  )
  for (const expected of [
    "@cognia/provider-core",
    "@cognia/provider-routing",
    "@cognia/provider-types",
  ]) {
    if (!cogniaDependencies.includes(expected)) {
      throw new Error(`packed SDK is missing declared Cognia dependency ${expected}`)
    }
  }
  const declarationDependencies = new Set(
    Array.from(declarationsWithoutComments.matchAll(/["'](@cognia\/[^/"']+)/g), (match) => match[1])
  )
  for (const dependency of declarationDependencies) {
    if (!cogniaDependencies.includes(dependency)) {
      throw new Error(`packed declarations use undeclared Cognia dependency ${dependency}`)
    }
  }

  const consumer = join(workDir, "consumer")
  mkdirSync(consumer)
  writeFileSync(
    join(consumer, "package.json"),
    `${JSON.stringify(
      {
        type: "module",
        private: true,
        packageManager: JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))
          .packageManager,
        dependencies: {},
      },
      null,
      2
    )}\n`
  )
  // Unpublished workspace versions resolve only to packed artifacts. No
  // dependency may borrow source or node_modules from the repository.
  writeFileSync(
    join(consumer, "pnpm-workspace.yaml"),
    [
      "packages: []",
      "overrides:",
      ...[...peerOverrides].map(
        ([name, version]) => `  ${JSON.stringify(name)}: ${JSON.stringify(version)}`
      ),
      ...[...tarballs].map(
        ([name, archive]) => `  "${name}": ${JSON.stringify(`file:${archive}`)}`
      ),
      "",
    ].join("\n")
  )

  run(
    "pnpm",
    [
      "add",
      "--no-optional",
      "--ignore-scripts",
      "--prefer-offline",
      tarball,
      `react@${installedVersion("react")}`,
      `ai@${installedVersion("ai")}`,
      `dexie@${installedVersion("dexie")}`,
      `@types/react@${installedVersion("@types/react")}`,
      `@types/node@${installedVersion("@types/node")}`,
      `@types/json-schema@${installedVersion("@types/json-schema")}`,
      // The packed declarations import ACP types at the top level, so an author
      // cannot type-check ANY SDK import without this peer resolving.
      `@agentclientprotocol/sdk@${installedVersion("@agentclientprotocol/sdk")}`,
    ],
    consumer
  )
  assertIsolatedWorkspacePackages(consumer, tarballs.keys())
  writeFileSync(
    join(consumer, "esm.mjs"),
    [
      ...Object.entries(packedManifest.exports)
        .filter(([, conditions]) => typeof conditions === "object" && conditions.import)
        .map(
          ([subpath]) =>
            `await import(${JSON.stringify(`@cognia/plugin-sdk${subpath === "." ? "" : subpath.slice(1)}`)});`
        ),
      'import { definePlugin } from "@cognia/plugin-sdk";',
      'import { SystemEvents } from "@cognia/plugin-sdk/events";',
      'import { CANONICAL_EXTENSION_POINTS } from "@cognia/plugin-sdk/extensions";',
      'import { defineContextPanel } from "@cognia/plugin-sdk/api/context-panel";',
      'import { BaseProtocolAdapter } from "@cognia/plugin-sdk/api/external-agent-adapter";',
      'import { PLUGIN_CONTRACT_VERSION, PLUGIN_API_NAMESPACE_CONTRACTS, AUTHOR_PLUGIN_POINT_CONTRACTS } from "@cognia/plugin-sdk/contracts";',
      `if (PLUGIN_CONTRACT_VERSION !== ${JSON.stringify(catalog.contractVersion)}) process.exit(1);`,
      "if (!PLUGIN_API_NAMESPACE_CONTRACTS.length || !AUTHOR_PLUGIN_POINT_CONTRACTS.length) process.exit(1);",
      "if (definePlugin({ manifest: {} }).manifest == null) process.exit(1);",
      'if (SystemEvents.PLUGIN_LOADED !== "system:plugin:loaded") process.exit(1);',
      'if (!CANONICAL_EXTENSION_POINTS.includes("chat.input.above")) process.exit(1);',
      'if (defineContextPanel({ id: "panel", entry: "panel.js", export: "Panel", resourceKinds: ["project-file"], activity: "inspect", labelKey: "panel", label: "Panel" }).id !== "panel") process.exit(1);',
      adapterRuntimeSmoke,
      "",
    ].join("\n")
  )
  writeFileSync(
    join(consumer, "cjs.cjs"),
    [
      ...Object.entries(packedManifest.exports)
        .filter(([, conditions]) => typeof conditions === "object" && conditions.require)
        .map(
          ([subpath]) =>
            `require(${JSON.stringify(`@cognia/plugin-sdk${subpath === "." ? "" : subpath.slice(1)}`)});`
        ),
      'const { defineTool } = require("@cognia/plugin-sdk/api/tool"); const probe = { name: "x" }; if (defineTool(probe) !== probe) process.exit(1);',
      'const { PLUGIN_CONTRACT_VERSION, PLUGIN_API_NAMESPACE_CONTRACTS, AUTHOR_PLUGIN_POINT_CONTRACTS } = require("@cognia/plugin-sdk/contracts");',
      'const { BaseProtocolAdapter } = require("@cognia/plugin-sdk/api/external-agent-adapter");',
      `if (PLUGIN_CONTRACT_VERSION !== ${JSON.stringify(catalog.contractVersion)} || !PLUGIN_API_NAMESPACE_CONTRACTS.length || !AUTHOR_PLUGIN_POINT_CONTRACTS.length) process.exit(1);`,
      "async function verifyAdapter() {",
      adapterRuntimeSmoke,
      "}",
      "verifyAdapter().catch((error) => { console.error(error); process.exitCode = 1 });",
      "",
    ].join("\n")
  )
  writeFileSync(
    join(consumer, "index.ts"),
    [
      ...Object.entries(packedManifest.exports)
        .filter(([, conditions]) => typeof conditions === "object" && conditions.types)
        .map(
          ([subpath], index) =>
            `import type * as SdkSubpath${index} from "@cognia/plugin-sdk${subpath === "." ? "" : subpath.slice(1)}";`
        ),
      'import type { PluginPetView } from "@cognia/plugin-sdk/api/pet";',
      'import { registerPluginI18n, type PluginI18nBundle } from "@cognia/plugin-sdk/api/i18n";',
      'import { PluginAgentTurnError, type PluginAgentTurnRequest } from "@cognia/plugin-sdk/api/agent-turn";',
      'import { BaseProtocolAdapter, foldUsageUpdate, type ProtocolAdapter, type SessionCreateOptions, type ExternalAgentSession } from "@cognia/plugin-sdk/api/external-agent-adapter";',
      "abstract class AuthorAdapter extends BaseProtocolAdapter {",
      "  abstract createSession(options?: SessionCreateOptions): Promise<ExternalAgentSession>;",
      "  abstract cancel(sessionId: string): Promise<void>;",
      '  protected override generateMessageId(): string { return "author-message"; }',
      "}",
      "declare const authorAdapter: AuthorAdapter;",
      "const adapterContract: ProtocolAdapter = authorAdapter;",
      'const cancellation: Promise<void> = authorAdapter.cancel("s");',
      "foldUsageUpdate(undefined, { used: 50000, size: 200000, tokenUsage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 } });",
      "void adapterContract; void cancellation;",
      "const petView: PluginPetView = { enabled: true, figureVisible: true, doNotDisturb: false };",
      'const i18nBundle: PluginI18nBundle = { pluginId: "test", messages: { en: { hello: "Hello" } } };',
      "const i18nResult: { replaced: boolean } = registerPluginI18n(i18nBundle);",
      'const turnRequest: PluginAgentTurnRequest = { characterId: "test", prompt: "Test", cwd: "/tmp" };',
      'const turnError: Error = new PluginAgentTurnError("test");',
      "// @ts-expect-error subpath declarations must preserve real property types",
      'const invalidPetView: PluginPetView = { enabled: "yes", figureVisible: true, doNotDisturb: false };',
      "// @ts-expect-error registerPluginI18n requires a message bundle",
      'registerPluginI18n("test");',
      "void petView; void invalidPetView; void i18nResult; void turnRequest; void turnError;",
      'import { defineContextPanel, type PluginManifest } from "@cognia/plugin-sdk";',
      'import type { ModelStreamProjection, AgentTurnDecisionInput, PluginSurfaceProjection } from "@cognia/plugin-sdk";',
      'const streamProjection: ModelStreamProjection = { operationId: "run", identity: { type: "text-delta" }, text: "safe" };',
      'const stepDecision: AgentTurnDecisionInput = { sessionId: "session", step: 1 };',
      'const surfaceProjection: PluginSurfaceProjection = { point: "toolbar", pluginId: "owner", extensionId: "entry", context: undefined, presentation: { hidden: false } };',
      "// @ts-expect-error semantic stream projections preserve their text contract",
      'const invalidStreamProjection: ModelStreamProjection = { operationId: "run", identity: {}, text: 1 };',
      "void streamProjection; void stepDecision; void surfaceProjection; void invalidStreamProjection;",
      'import { PLUGIN_CONTRACT_VERSION, PLUGIN_GATEWAY_CLIENT_VERSION, type PluginApiNamespaceContract } from "@cognia/plugin-sdk/contracts";',
      'import type { EventFilter } from "@cognia/plugin-sdk/events";',
      'import type { PluginHooks } from "@cognia/plugin-sdk/hooks";',
      'import type { PluginPermission } from "@cognia/plugin-sdk/permissions";',
      'import type { ExtensionPoint } from "@cognia/plugin-sdk/extensions";',
      "// @ts-expect-error definePlugin is not part of the hooks subpath",
      'import { definePlugin as invalidHookExport } from "@cognia/plugin-sdk/hooks";',
      'const manifest: PluginManifest = { id: "x", name: "X", description: "X", version: "0.1.0", type: "frontend", capabilities: [], main: "index.js" };',
      "const probe: [EventFilter?, PluginHooks?, PluginPermission?, ExtensionPoint?] = [];",
      `const contractProbe: [${JSON.stringify(catalog.contractVersion)}, ${JSON.stringify(catalog.protocol.gatewayClientVersion)}, PluginApiNamespaceContract?] = [PLUGIN_CONTRACT_VERSION, PLUGIN_GATEWAY_CLIENT_VERSION];`,
      'defineContextPanel({ id: "x", entry: "panel.js", export: "Panel", resourceKinds: ["project-file"], activity: "inspect", labelKey: "x", label: "X" });',
      "void manifest; void probe; void contractProbe; void invalidHookExport;",
      "",
    ].join("\n")
  )

  run("node", ["esm.mjs"], consumer)
  run("node", ["cjs.cjs"], consumer)
  run(
    "node",
    [
      "--input-type=module",
      "--eval",
      'try { await import("@cognia/plugin-sdk/api/not-real"); process.exit(1) } catch {}',
    ],
    consumer
  )
  run(
    join(repoRoot, "node_modules/.bin/tsc"),
    [
      "--noEmit",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--target",
      "ES2022",
      // Peer graphs can contain a second physical copy of a declaration-only
      // dependency (notably ai's global telemetry type).
      // Check author code against the packed surface without re-validating
      // third-party declaration internals; the real reference-plugin compile
      // below uses the same boundary.
      "--skipLibCheck",
      "--types",
      "node,react",
      "index.ts",
    ],
    consumer
  )

  // ── Reference-plugin isolation ───────────────────────────────────────────
  // Type-check a REAL in-tree plugin against the packed SDK alone, in a
  // directory that inherits none of the repo's `@/*` path aliases.
  //
  // The import gate (`check-author-imports.mjs`) can only see the specifiers a
  // file writes. This proves the stronger property: that the SDK's published
  // types actually CARRY everything Deep Research needs. A type the SDK forgot
  // to export still resolves inside the monorepo — tsconfig maps it straight to
  // the host source — and would only fail for the first outside author to try.
  const providerTypePaths = {}
  for (const [name, dist] of [
    [
      "@cognia/provider-types",
      join(installedWorkspacePackagePath(consumer, "@cognia/provider-types"), "dist"),
    ],
    [
      "@cognia/provider-core",
      join(installedWorkspacePackagePath(consumer, "@cognia/provider-core"), "dist"),
    ],
  ]) {
    if (!existsSync(join(dist, "index.d.ts"))) {
      throw new Error(`${name} has no built declarations at ${dist} — run its build first`)
    }
    providerTypePaths[name] = [join(dist, "index.d.ts")]
    providerTypePaths[`${name}/*`] = [join(dist, "*.d.ts")]
  }

  const pluginSource = join(repoRoot, "plugins/deep-research")
  const pluginDir = join(consumer, "deep-research")
  cpSync(pluginSource, pluginDir, {
    recursive: true,
    filter: (entry) => !/\.(test|spec)\.tsx?$/.test(entry),
  })
  writeFileSync(
    join(consumer, "tsconfig.plugin.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          noEmit: true,
          strict: true,
          exactOptionalPropertyTypes: true,
          target: "ES2022",
          module: "ESNext",
          // Bundler resolution, matching how the host compiles plugin sources:
          // extensionless relative imports, package `exports` respected.
          moduleResolution: "Bundler",
          resolveJsonModule: true,
          esModuleInterop: true,
          skipLibCheck: true,
          lib: ["ES2022", "DOM"],
          types: ["node"],
          // No `@/*` host aliases — an author's project has none, so neither
          // does this. The two entries below are NOT host aliases. The packed
          // declarations deliberately keep `@cognia/provider-types` (five
          // subpaths) and `@cognia/provider-core/core/client` as bare imports,
          // and `generate-author-types.mjs` vendors those two packages' BUILT
          // `.d.ts` trees into the CLI's author-types asset — so a scaffolded
          // project resolves them to declarations, which `skipLibCheck` then
          // skips. Without these, the workspace `link:` routes them to
          // `src/*.ts` instead (their `exports` map has no dist entry at all,
          // every condition points at source) and tsc type-checks HOST code
          // under the plugin's stricter flags. That is not what an author
          // gets, and not what this test is for.
          paths: providerTypePaths,
        },
        include: ["deep-research/**/*.ts"],
      },
      null,
      2
    )}\n`
  )
  run(join(repoRoot, "node_modules/.bin/tsc"), ["-p", "tsconfig.plugin.json"], consumer)
  const typedExportCount = Object.values(packedManifest.exports).filter(
    (entry) => typeof entry === "object" && entry.types
  ).length
  console.log(
    `Packed SDK verified: ${typedExportCount} typed exports, ESM/CJS execution, API type contracts, and isolated deep-research compile`
  )
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
