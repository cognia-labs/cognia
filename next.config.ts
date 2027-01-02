import { execSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"

import createBundleAnalyzer from "@next/bundle-analyzer"
import createNextIntlPlugin from "next-intl/plugin"
import withSerwistInit from "@serwist/next"
import type { NextConfig } from "next"
import type { webpack as Webpack } from "next/dist/compiled/webpack/webpack"
import {
  devAsyncChunks,
  devRetiredBuild,
  devWebviewCss,
} from "./scripts/build/dev-async-chunks.mjs"
import { createDevLazyCompilation } from "./scripts/build/dev-lazy-compilation.mjs"
import { NextMinifyPlugin } from "./scripts/build/next-minify-plugin.mjs"
import { publicPrecacheEntries } from "./scripts/build/sw-precache-policy.mjs"

const withNextIntl = createNextIntlPlugin("./i18n/request.ts")
const withBundleAnalyzer = createBundleAnalyzer({
  enabled: process.env.ANALYZE === "true",
  openAnalyzer: false,
})

const isProd = process.env.NODE_ENV === "production"

/**
 * Is this the Capacitor build or Live Reload server? Mobile commands set
 * this flag, which also decides Serwist below — one signal, so a target
 * swap can never disagree with the platform the bundle declares.
 *
 * There is deliberately no `tauri` target: the desktop shell consumes the very
 * same `out/` the browser build produces (`tauri.conf.json` → `frontendDist`),
 * so anything compiled out for the web would be missing on the desktop too.
 * Web/desktop differences stay where they have always been — runtime gates on
 * `usePlatform()` / `isTauri()`, which also keep working under `pnpm tauri
 * dev`, where the frontend is just `pnpm dev`.
 */
const isMobileBuild = process.env.NEXT_PUBLIC_PLATFORM === "mobile"
// These are imported on intent and share a directory with always-mounted
// controls. Give each its own async chunk so the controls do not download it.
const devInteractionChunks = new Set([
  "components/agent/external-agent/manager.tsx",
  "components/artifact-app/publish-dialog.tsx",
  "components/chat/composer/attachment-preview.tsx",
  "components/chat/session-settings-sheet.tsx",
  "components/global-search/global-search-dialog-content.tsx",
  "components/settings/project-environment-manager.tsx",
])

// `next dev` and `next build` without a compiler flag mark TURBOPACK=auto until
// next-rspack replaces the mark with NEXT_RSPACK. The dev launcher names its
// choice instead. Mobile builds pass --webpack.
const bundlerLeftOpen = process.env.TURBOPACK === "auto" || process.env.NEXT_RSPACK === "true"
const useRspack =
  process.env.NODE_ENV === "development" &&
  !isMobileBuild &&
  (process.env.COGNIA_DEV_BUNDLER ? process.env.COGNIA_DEV_BUNDLER === "rspack" : bundlerLeftOpen)
const buildWithRspack = isProd && !isMobileBuild && bundlerLeftOpen

// Local desktop WebViews share the browser's same-origin Next HMR connection.
// Keep remote dev hosts, static exports and eager test runs independent of it.
const lazyClient =
  useRspack &&
  !process.env.TAURI_DEV_HOST &&
  process.env.NEXT_PUBLIC_E2E !== "1" &&
  (process.env.NEXT_PUBLIC_COGNIA_BOOT_PROFILE ?? "main") === "main"
    ? createDevLazyCompilation()
    : undefined

/**
 * Platform extensions, the React Native / metro convention applied to webpack:
 * with `.mobile.tsx` ahead of `.tsx` in `resolve.extensions`, an import of
 * `@/components/shell/platform-shell` picks up `platform-shell.mobile.tsx`
 * when that file exists and falls back to `platform-shell.tsx` when it does
 * not. That is how the Capacitor bundle drops module graphs it can never run
 * (see `components/shell/platform-shell.tsx` for the seam's contract).
 *
 * It has to be `resolve.extensions` rather than `resolve.alias`: Next unshifts
 * its own `JsConfigPathsPlugin` into `resolve.plugins`, and that plugin
 * resolves every `@/…` specifier itself before webpack's alias plugin is
 * consulted — an alias keyed on a `@/…` request is silently ignored. Extension
 * order applies inside the plugin's own resolution pass, so it survives.
 *
 * Mobile Live Reload uses the same extension order with either bundler.
 * Ordinary web/desktop development keeps the default responsive variants.
 */
const MOBILE_PLATFORM_EXTENSIONS = [".mobile.tsx", ".mobile.ts"]
const distDir = process.env.COGNIA_NEXT_DIST_DIR ?? ".next"
if (![".next", ".next-mobile-dev"].includes(distDir) || (isProd && distDir !== ".next")) {
  // Next's static exporter treats a custom distDir as the export destination
  // and still uses .next internally. Keep the shared production out contract.
  throw new Error(
    "COGNIA_NEXT_DIST_DIR must be .next (production) or .next-mobile-dev (development)"
  )
}

// Build-time metadata surfaced on the About page (components/settings/about/*).
// Resolved here in Node at config-eval time and inlined into the client bundle
// as `process.env.NEXT_PUBLIC_*`. Both reads are failure-tolerant: a tarball /
// CI checkout without git, or a frozen clock, must never break the build.
const gitCommit = (() => {
  if (process.env.NEXT_PUBLIC_GIT_COMMIT) return process.env.NEXT_PUBLIC_GIT_COMMIT
  try {
    return execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim()
  } catch {
    return ""
  }
})()
const buildTime = process.env.NEXT_PUBLIC_BUILD_TIME || new Date().toISOString()
const rustWorkspaceCrates = (() => {
  if (process.env.NEXT_PUBLIC_RUST_WORKSPACE_CRATES) {
    return process.env.NEXT_PUBLIC_RUST_WORKSPACE_CRATES
  }
  try {
    const cargoToml = readFileSync(path.join(__dirname, "Cargo.toml"), "utf8")
    const workspaceStart = cargoToml.indexOf("[workspace]")
    const workspaceSection = workspaceStart >= 0 ? cargoToml.slice(workspaceStart) : cargoToml
    // Strip TOML `# ...` line comments before matching `members = [...]` so
    // commented quotes or closing brackets never truncate or inject fake crates.
    const uncommented = workspaceSection
      .split(/\r?\n/)
      .map((line) => line.replace(/#.*$/, ""))
      .join("\n")
    const membersBlock = uncommented.match(/\bmembers\s*=\s*\[([\s\S]*?)\]/)
    const members = membersBlock
      ? (membersBlock[1].match(/"([^"]+)"/g) ?? []).map((entry) => entry.slice(1, -1))
      : []
    return JSON.stringify(members)
  } catch {
    return "[]"
  }
})()

// Wave 4 / ADR-0026 — Serwist PWA.
//
// Generated in the shared web/Tauri export, but registered only by the web
// runtime. Desktop assets come from Tauri's local protocol; a network service
// worker cannot fetch those assets reliably inside WebView2.
// Disabled on Capacitor mobile because the
// iOS WKWebView serves content from the `capacitor://localhost` custom
// scheme, which standard ServiceWorker registration rejects. The mobile
// shell relies on the Dexie-first SyncOrchestrator (lib/sync/companion-sync.ts)
// for offline tolerance instead — no SW required.
//
// Also disabled in development so HMR works without precache stale-while-revalidate
// interference.
const disableSerwist = isMobileBuild || process.env.NODE_ENV !== "production"

// The precache is the offline shell only (scripts/build/sw-precache-policy.mjs):
// `offline.html`, the image it shows and the manifest icons, revisioned by
// content and held to the 2 MiB cap there. Passing the list explicitly
// replaces `@serwist/next`'s default of every `public/` file, which it appends
// after its own size filter. Build output stays out of the precache too:
// chunks are content-addressed and `app/sw.ts` caches them cache-first as
// pages load them, so a visited route keeps working offline without every
// install downloading the whole app.
const withSerwist = withSerwistInit({
  swSrc: "app/sw.ts",
  swDest: "public/sw.js",
  register: false,
  // Navigation requests are already handled by app/sw.ts on the web.
  cacheOnNavigation: false,
  reloadOnOnline: false,
  disable: disableSerwist,
  additionalPrecacheEntries: disableSerwist
    ? []
    : publicPrecacheEntries(path.join(process.cwd(), "public")),
  exclude: [() => true],
})

const internalHost = process.env.TAURI_DEV_HOST

// Relative path: Turbopack on Windows rejects absolute paths in resolveAlias.
const browserStub = "./lib/browser-stubs/empty.js"
const browserStubAbs = path.resolve(process.cwd(), "lib/browser-stubs/empty.js")

// `os` is the one Node built-in that gets a non-empty browser stub. Unlike the
// rest of NODE_ONLY_MODULES (read by nobody in the browser), some third-party
// deps call `os` at *module eval* — notably `@vercel/oidc` (dragged in by `ai`
// → `@ai-sdk/gateway`) computes a User-Agent constant from `os.platform()` /
// `os.arch()` / `os.hostname()`. Against the empty `{}` stub those throw
// `TypeError: os.platform is not a function` and crash any bundle that merely
// evaluates a module importing `"ai"`. The shim returns inert browser values.
const osShimStubRel = "./lib/browser-stubs/os-shim.js"
const osShimStubAbs = path.resolve(process.cwd(), "lib/browser-stubs/os-shim.js")

// pixi.js's package entry (`lib/index.mjs`) is an un-bundled barrel that
// re-exports from hundreds of `lib/**` source modules. The Live2D pet pulls the
// whole graph in (the canvas `import("pixi.js")`s it and
// `untitled-pixi-live2d-engine` imports it as a peer), and compiling those
// hundreds of modules on-demand overwhelms the dev compiler — under Turbopack
// with the 4 GB dev heap it never settles, so selecting the Live2D skin spins
// "compiling" forever (and can OOM the dev server outright). pixi ships a
// pre-bundled, fully self-contained single-file ESM (`dist/pixi.mjs`, no inner
// imports) exporting the same surface; aliasing to it collapses pixi to ONE
// module for both bundlers. Both importers (our canvas + the engine) resolve to
// the same file, so there is still exactly one pixi instance.
//
// The alias MUST target a filesystem path, not the package subpath
// `pixi.js/dist/pixi.mjs`: pixi's `exports` map only lists `.` and a few init
// entries, so a bare subpath is rejected (ERR_PACKAGE_PATH_NOT_EXPORTED). A
// filesystem path bypasses `exports`. Turbopack rejects absolute paths in
// `resolveAlias` on Windows (same reason `browserStub` is relative), so dev
// uses a repo-relative path; webpack wants an absolute one.
const PIXI_PREBUNDLED_REL = "./node_modules/pixi.js/dist/pixi.mjs"
const PIXI_PREBUNDLED_ABS = path.resolve(process.cwd(), "node_modules/pixi.js/dist/pixi.mjs")

// Deduplicate `katex`: root + `@cognia/latex` use katex@0.19.x while
// `@streamdown/math` -> `rehype-katex` resolves katex@0.18.x, shipping two
// full copies (~1.55 MB each) in the chat bundle. Pin bare `"katex"` to the
// single root ESM entry so both consumers share one instance (CSS subpath
// `katex/dist/katex.min.css` stays untouched).
const KATEX_SINGLE_REL = "./node_modules/katex/dist/katex.mjs"
const KATEX_SINGLE_ABS = path.resolve(process.cwd(), "node_modules/katex/dist/katex.mjs")

// Audio decoder barrels export worker classes during SSR as well as in browsers.
// The transitive package's Node entry contains an unbundleable dynamic import;
// its browser entry eagerly reads Worker, which is absent during SSR.
const WEB_WORKER_SHIM_REL = "./lib/browser-stubs/web-worker.ts"
const WEB_WORKER_SHIM_ABS = path.resolve(process.cwd(), WEB_WORKER_SHIM_REL)

// `@huggingface/transformers` exports a Node build whenever webpack evaluates
// the worker import from the server compilation. That build pulls native
// `onnxruntime-node` binaries into the static export and webpack tries to parse
// every platform's `.node` file as JavaScript. This package is browser-only by
// contract, so pin its worker dependency to the web export in every webpack
// compilation context.
const TRANSFORMERS_WEB_ABS = path.resolve(
  process.cwd(),
  "packages/transformers-runtime/node_modules/@huggingface/transformers/dist/transformers.web.js"
)

// `y-monaco` imports Monaco as a value through the legacy deep path
// `monaco-editor/esm/vs/editor/editor.api.js`. monaco-editor 0.56 added an
// `exports` map whose subpath patterns are already rooted at `esm/vs`
// (`"./*": "./esm/vs/*.js"`), so that request resolves to
// `esm/vs/esm/vs/editor/editor.api.js` and both bundlers fail with
// MODULE_NOT_FOUND. y-monaco has shipped no release using the new path.
//
// The alias does NOT point at the real ESM file. Monaco is never bundled here:
// `copy-monaco-assets.mjs` stages the `min/vs` AMD build into `public/monaco/vs`
// and `@monaco-editor/react` loads it at runtime. Resolving to the ESM tree
// would pull several megabytes into the canvas chunk and leave a second Monaco
// instance whose `Range`/`Selection` are different classes from the ones every
// editor model belongs to. The shim forwards to the already-loaded instance.
const MONACO_API_SHIM_REL = "./lib/browser-stubs/monaco-editor-api.ts"
const MONACO_API_SHIM_ABS = path.resolve(process.cwd(), "lib/browser-stubs/monaco-editor-api.ts")
const MONACO_API_LEGACY_SPECIFIER = "monaco-editor/esm/vs/editor/editor.api.js"

// Node.js built-ins that third-party deps reach for. Our first-party code no
// longer touches any of these (the two surviving Node-leaning modules,
// `lib/retrieval/ingest/importers/code-repo/git-repo.ts` and `lib/github/workspace.ts`,
// now invoke Tauri Rust commands instead of `simple-git` / `node:fs/promises`),
// so the previous `SERVER_ONLY_PACKAGES = ["simple-git"]` entry is gone for
// good. The list below still exists because the Next.js bundle pulls in
// third-party libraries we don't control whose transitive deps reach for
// Node built-ins — e.g. `@modelcontextprotocol/sdk/client/stdio` (workflow
// MCP node) hops through `cross-spawn` → `which` → `isexe/windows.js`, which
// statically requires `fs` and `child_process`. The MCP node only ever runs
// in the Tauri main process, but webpack still has to resolve the dynamic
// chunk targets, so we substitute an empty stub for the client bundle.
//
// Both bare (`fs`) and `node:`-prefixed (`node:fs`) forms must be listed:
// Turbopack matches `resolveAlias` keys against the literal request string
// and does NOT strip the `node:` protocol, so `import "node:fs/promises"`
// bypasses an alias keyed only on `"fs/promises"`.
const NODE_ONLY_MODULES = [
  "dns",
  "node:dns",
  "net",
  "node:net",
  "tls",
  "node:tls",
  "fs",
  "node:fs",
  "fs/promises",
  "node:fs/promises",
  "child_process",
  "node:child_process",
  "http2",
  "node:http2",
  "stream/promises",
  "node:stream/promises",
  // Webpack 5 with Next.js 16 doesn't auto-polyfill `node:events` for
  // ESM deps that import it explicitly. Aliasing to the stub keeps the
  // mobile bundle from blowing up the moment any transitive dep
  // (cross-spawn → ... → events, etc.) reaches for it.
  "events",
  "node:events",
  // First-party node-only helper that is statically reachable from the client
  // module graph but only ever executes in the Node sidecar / Tauri main
  // process — never in the WebView: `lib/auth-providers/feishu/cli/exec-lark-cli`
  // spawns the lark-cli binary and pulls in `util`/`os`/`path` alongside the
  // already-listed `child_process`/`fs`. Webpack tolerates the omission via its
  // default client fallbacks, but Turbopack's `resolveAlias` only stubs modules
  // named here, so all three must be listed for the dev bundle to stay clean.
  "util",
  "node:util",
  "os",
  "node:os",
  "path",
  "node:path",
  // Same shape, second offender: `@cognia/agent`'s host launcher
  // (`packages/agent/src/host.ts`) calls `createRequire` to locate the bundled
  // platform host binary. It is a value import — `WorkerRuntimeInitializer` →
  // `tauri-worker-runtime` → `worker-rpc-pool` → `@cognia/agent` — so the
  // browser chunking context has to resolve it even though `resolveBundledHost`
  // returns `null` in the WebView (no matching `process.platform`/`arch` entry,
  // and the `createRequire` call sits inside a `try/catch` besides). Its
  // sibling imports (`node:child_process` / `node:fs` / `node:path`) are
  // already listed above; `node:module` was the one gap, and Turbopack's
  // `resolveAlias` panics on an unstubbed external instead of degrading.
  "module",
  "node:module",
  "sqlite",
  "node:sqlite",
]

// Enable static export for Tauri production builds.
// This makes `pnpm build` generate the `out/` directory that Tauri loads from `src-tauri/tauri.conf.json` (frontendDist: "../out").
// In dev, leave `output` undefined so Next.js 16's strict static-export checks
// don't reject runtime navigation to dynamic routes whose params aren't pre-listed
// (see vercel/next.js#56477). Production export behavior is unchanged.
const nextConfig: NextConfig = {
  ...(lazyClient && { rewrites: lazyClient.rewrites }),
  // The dev indicator intercepts clicks on the Settings button in the bottom-left rail.
  ...(!isProd &&
    (process.env.NEXT_PUBLIC_E2E === "1" || process.env.COGNIA_AGENT_DEBUG_SANDBOX) && {
      devIndicators: false as const,
    }),
  // In export mode Next uses a custom distDir as the output and locks .next internally.
  distDir: isProd && process.env.COGNIA_PROFILE_EXPORT === "1" ? "out-profile" : distDir,
  output: isProd ? "export" : undefined,
  // Next 16.3's Turbopack dev runtime can attach more than ten `drain`
  // listeners to one Gzip stream while concurrent RSC responses are under
  // backpressure, producing MaxListenersExceededWarning. Production emits a
  // static export and is unaffected; disable only the development server's
  // built-in compression so each response streams directly to the browser.
  compress: isProd,
  // AI SDK 7 is ESM-only (`"type": "module"`, no CJS dist). Listing the packages
  // here is what lets `next/jest` transform them under Jest's CommonJS runtime:
  // next/jest PREPENDS its own `transformIgnorePatterns` built from this list,
  // and its `.pnpm` rule excludes every virtual-store path that isn't named
  // here — so a hand-written entry in `jest.config.ts` can never win (patterns
  // are OR'd, and next/jest's rule matches first). `ai` really does reach the
  // browser bundle via the standalone/BYOK chat engine, so transpiling it is
  // correct for the static export too, not a test-only concession.
  transpilePackages: [
    // Source-only TypeScript contracts from cognia-labs/cognia-services,
    // installed at the pinned revision (integrations/cognia-services.json).
    "@cognia/status-contract",
    "@cognia/sync-protocol",
    "@noble/hashes",
    // ESM-only; the account sync recovery key derives its P-256 keys with it.
    "@noble/curves",
    "@babel/parser",
    "@babel/types",
    "@agentclientprotocol/sdk",
    "ai",
    "@ai-sdk/alibaba",
    "@ai-sdk/amazon-bedrock",
    "@ai-sdk/anthropic",
    "@ai-sdk/azure",
    "@ai-sdk/bytedance",
    "@ai-sdk/cohere",
    "@ai-sdk/deepinfra",
    // Not a direct dependency — pulled in transitively, and ESM-only like the
    // rest. Every installed `@ai-sdk/*` is listed here on purpose: next/jest
    // matches exact package names, so one missing entry fails the whole suite.
    "@ai-sdk/deepseek",
    "@ai-sdk/fal",
    "@ai-sdk/fireworks",
    "@ai-sdk/gateway",
    "@ai-sdk/google",
    "@ai-sdk/mcp",
    "@ai-sdk/mistral",
    "@ai-sdk/openai",
    "@ai-sdk/typesafe-ai",
    "@ai-sdk/openai-compatible",
    "@ai-sdk/provider",
    "@ai-sdk/provider-utils",
    "@ai-sdk/replicate",
    "@ai-sdk/togetherai",
    "@ai-sdk/xai",
    // ESM-only transitive deps of `@ai-sdk/provider-utils@5`. next/jest builds
    // its allowlist from exact package names, so a transitive dep the SDK pulls
    // in has to be named too or the CJS runtime trips on its `export` keyword.
    "@standard-schema/spec",
    "@workflow/serde",
    "@jitl/quickjs-singlefile-browser-release-sync",
  ],
  // Tauri and local browser tooling may address the same dev server through
  // the IPv4 loopback alias while Next starts it as `localhost`. Allow only
  // that additional loopback host so HMR and generated font resources remain
  // available without widening dev-resource access to the LAN.
  allowedDevOrigins: ["127.0.0.1"],
  // Build-time type checking uses a stories-free program. Storybook
  // `*.stories.tsx` and their `lib/storybook/**` fixtures are dev-only preview
  // artifacts that never enter the static export, so a broken story must not
  // fail the production build. `pnpm typecheck` still uses the root tsconfig and
  // type-checks stories. See `tsconfig.build.json`.
  //
  // ADR-0068 C1 — `ignoreBuildErrors` skips the in-build tsc pass entirely.
  // `next build` used to full-check the ~9k-file program cold on every build,
  // duplicating the `pnpm typecheck` gate that CI's quality job and the local
  // workflow already run. SWC does the actual compilation either way, so this
  // changes build time only, never the emitted `out/` that Tauri and
  // Capacitor consume. The type gate stays enforced by
  // `.github/workflows/quality.yml` → `pnpm typecheck`.
  typescript: {
    tsconfigPath: "tsconfig.build.json",
    ignoreBuildErrors: true,
  },
  // Barrel-import optimization. These packages re-export hundreds of symbols
  // from a single entry; without this, both Turbopack (dev) and webpack
  // (build) pull the whole barrel into every importer's module graph. Given
  // `motion` (75 files), `radix-ui` (34) and `recharts` (17) are imported
  // across the app — and the root layout transitively reaches most of them —
  // rewriting `import { X } from "pkg"` to the concrete submodule sharply cuts
  // the dev compile graph (a primary driver of dev-server memory) without any
  // runtime/output change, so it is safe for the static-export bundle that
  // both Tauri and Capacitor consume. `lucide-react`/`date-fns` are already in
  // Next's built-in default list, so they are intentionally omitted here.
  experimental: {
    // Building the Pages → App navigation filter on the initial route scan
    // invalidates all three dev compilers while the first App entry is added.
    // Keep Next's normal filter if a Pages Router tree is ever introduced.
    ...(useRspack &&
    !existsSync(path.join(__dirname, "pages")) &&
    !existsSync(path.join(__dirname, "src/pages"))
      ? { clientRouterFilter: false }
      : {}),
    // Release each mobile compiler's graph before the next one starts. Keeping
    // all graphs in the main process pushed iOS exports past 18 GiB locally.
    ...(isMobileBuild ? { webpackBuildWorker: true, webpackMemoryOptimizations: true } : {}),
    // Hosted builds repeatedly lost their runner at static generation with
    // three workers. Each loads the full client graph, including in local E2E exports.
    ...(process.env.CI === "true" || (isProd && process.env.NEXT_PUBLIC_E2E === "1")
      ? { cpus: 1, staticGenerationMaxConcurrency: 1 }
      : {}),
    optimizePackageImports: ["radix-ui", "motion", "recharts"],
    // Disable Turbopack's persistent FileSystem dev cache (default-on since
    // Next 16.1). Its LSM store (`.next/dev/cache/turbopack/`) has an upstream
    // single-writer race where a background compaction and a persist write
    // batch collide, spamming `Persisting failed: Another write batch or
    // compaction is already active` / `Compaction failed: ...` and often
    // corrupting the `.sst` files (vercel/next.js#90691). The store is compiled
    // into the SWC binary and can't be patched here. Turning it off removes the
    // race entirely and also defuses the unbounded cache-growth/OOM problems
    // this repo has fought before; the trade-off is slower cold starts (no
    // cross-session cache restore), which also makes the predev
    // `clean-stale-turbopack-cache.mjs` purge largely redundant for dev.
    // Cached mode applies to the selected compiler. Keep the legacy override.
    turbopackFileSystemCacheForDev:
      process.env.COGNIA_DEV_CACHE === "1" || process.env.COGNIA_TURBOPACK_CACHE === "1",
    // Emitted chunks are independent of the compiler cache. On an explicit
    // Turbopack run, expire old outputs under Next's own startup lock.
    ...(!isProd ? { turbopackStaleOutputMaxAge: 0 } : {}),
  },
  // Build-time metadata for the About page. Inlined as NEXT_PUBLIC_* envs.
  env: {
    NEXT_PUBLIC_GIT_COMMIT: gitCommit,
    NEXT_PUBLIC_BUILD_TIME: buildTime,
    NEXT_PUBLIC_RUST_WORKSPACE_CRATES: rustWorkspaceCrates,
    // Always defined so the E2E gates (`lib/dev/expose-test-globals.tsx` and
    // friends) compile to a constant. Next only inlines NEXT_PUBLIC_* vars that
    // are set at build time; an unset one stays a runtime read of the empty
    // `process.env` polyfill, and the whole test bridge ships in every build.
    NEXT_PUBLIC_E2E: process.env.NEXT_PUBLIC_E2E ?? "",
    NEXT_PUBLIC_COGNIA_LAZY_COMPILATION: lazyClient ? "1" : "0",
    NEXT_PUBLIC_COGNIA_SAME_ORIGIN_HOST: process.env.NEXT_PUBLIC_COGNIA_SAME_ORIGIN_HOST ?? "",
  },
  // Note: This feature is required to use the Next.js Image component in SSG mode.
  // See https://nextjs.org/docs/messages/export-image-api for different workarounds.
  images: {
    unoptimized: true,
  },
  // Ordinary browser development must keep lazy chunks on the page origin so
  // `next dev --port <port>` continues to work when 3000 is unavailable.
  // Tauri sets TAURI_DEV_HOST when its WebView needs an explicit cross-origin
  // asset host; preserve that path without forcing every dev session to :3000.
  assetPrefix:
    !isProd && !isMobileBuild && internalHost ? `http://${internalHost}:3000` : undefined,
  // Turbopack (pnpm dev --turbopack): alias Node.js built-ins to the empty stub so none of
  // their (third-party) callers enter the browser bundle.
  turbopack: {
    // Pin the workspace root to this project. Without it, Next.js infers the
    // root by walking up for lockfiles and picks the stray
    // `/Users/bytedance/Project/package-lock.json` over our own
    // `pnpm-workspace.yaml`, emitting a "multiple lockfiles" warning and
    // potentially resolving modules from the wrong tree.
    root: __dirname,
    // A custom list replaces Turbopack defaults, so retain every default suffix.
    ...(isMobileBuild
      ? {
          resolveExtensions: [
            ...MOBILE_PLATFORM_EXTENSIONS,
            ".mdx",
            ".tsx",
            ".ts",
            ".jsx",
            ".js",
            ".mjs",
            ".json",
          ],
        }
      : {}),
    resolveAlias: {
      // `{ browser: … }` conditional form, NOT a bare string: unlike the
      // webpack branch below (gated on `!isServer`), Turbopack applies
      // `resolveAlias` to EVERY compile context — including the app-rsc
      // server bundle, where Next's own `shared/lib/isomorphic/path.js` →
      // `lib/metadata/get-metadata-route.js` needs the real `path` on every
      // route render (`path.parse` on the empty stub crashed `/` in dev).
      // The condition scopes the stubs to the browser bundle only.
      ...Object.fromEntries(NODE_ONLY_MODULES.map((m) => [m, { browser: browserStub }])),
      // `os` gets the non-empty shim instead of the empty stub (see above). The
      // spread above already mapped both forms; these keys win.
      os: { browser: osShimStubRel },
      "node:os": { browser: osShimStubRel },
      // Collapse pixi.js to its pre-bundled single file (see above). Applies
      // in every context on purpose — the barrel is the problem everywhere.
      "pixi.js": PIXI_PREBUNDLED_REL,
      katex: KATEX_SINGLE_REL,
      "@eshaz/web-worker": WEB_WORKER_SHIM_REL,
      // See MONACO_API_SHIM_REL above. Keyed on the literal request string,
      // which is what Turbopack matches against.
      [MONACO_API_LEGACY_SPECIFIER]: MONACO_API_SHIM_REL,
    },
  },
  // Rspack and Webpack share platform aliases and client-side Node fallbacks.
  webpack: (config, { dev, isServer, webpack }) => {
    const webpackDev = process.env.COGNIA_DEV_BUNDLER === "webpack" && !isMobileBuild
    if (dev && isServer && (useRspack || webpackDev)) {
      // Only the app layout imports the development frame. Its own
      // browser import still resolves to the original AppFrame.
      config.module.rules.push({
        test: /[\\/]app[\\/]\(app\)[\\/]layout\.tsx$/,
        resolve: {
          alias: { "./app-frame$": path.resolve(__dirname, "app/(app)/app-frame.dev.tsx") },
        },
      })
      // The development frame renders the account gate until hydration.
      // Next also creates an SSR entry per client page under that gate,
      // including route-body.tsx when page.tsx re-exports a client page.
      // Keep the original page for the Flight manifest and browser build.
      config.module.rules.push({
        enforce: "pre",
        issuerLayer: "ssr",
        include: path.resolve(__dirname, "app/(app)") + path.sep,
        test: /[\\/](?:page|route-body)\.tsx$/,
        loader: path.resolve(__dirname, "scripts/build/dev-page-ssr-loader.mjs"),
      })
      // Transparent windows wait for client settings and messages. Avoid
      // compiling their browser-only dependency trees a second time in SSR.
      config.module.rules.push({
        enforce: "pre",
        issuerLayer: "ssr",
        test: /[\\/](?:app[\\/]\(window\)[\\/].+[\\/]page|components[\\/]providers[\\/]lightweight-providers)\.tsx$/,
        loader: path.resolve(__dirname, "scripts/build/dev-page-ssr-loader.mjs"),
      })
    }
    // Next disables client splitting in Webpack dev. With thousands of
    // import() sites the async request cap also prevents shared code and
    // inline source maps from being extracted. Keep the initial request cap.
    if (dev && useRspack) {
      config.plugins.push(devRetiredBuild)
      // Work on compiled JS so TS, React Refresh and Next's dynamic import
      // analysis still see the original source. Server imports stay native.
      if (!isServer) {
        lazyClient?.configure(config)
        if (process.env.TAURI_ENV_PLATFORM && !process.env.TAURI_DEV_HOST) {
          // Next's insert callback hands React a queryless URL and leaves the
          // replacement link detached. Rspack then removes the active sheet
          // during HMR. Let its runtime insert the new link next to the old one.
          const css = config.plugins.find(
            (plugin: { constructor?: { pluginName?: string } }) =>
              plugin?.constructor?.pluginName === "css-extract-rspack-plugin"
          )
          if (css) {
            delete css.options.insert
            config.plugins.push(devWebviewCss)
          }
        }
        // An open page can receive a new route's import list before its
        // runtime knows the chunk names. Every runtime knows the IDs.
        if (config.output.chunkFilename === "static/chunks/[name].js") {
          config.output.chunkFilename = "static/chunks/[id].js"
        }
        config.module.rules.push({
          enforce: "post",
          test: /\.[jt]sx?$/,
          exclude: /[\\/]node_modules[\\/]/,
          loader: path.resolve(__dirname, "scripts/build/dev-import-loader.mjs"),
          options: { catalog: Boolean(lazyClient) },
        })
        // Keep full source maps available to debuggers without shipping each
        // module's source and base64 mappings inside every browser response.
        const maps = config.plugins.findIndex(
          (plugin: { name?: string }) => plugin?.name === "EvalSourceMapDevToolPlugin"
        )
        if (maps !== -1) {
          config.plugins[maps] = new webpack.SourceMapDevToolPlugin({
            filename: "[file].map",
            moduleFilenameTemplate: config.output.devtoolModuleFilenameTemplate,
          })
        }
        // Keep module identities stable across hot updates. Only shorten
        // the chunk lists repeated at thousands of import sites.
        config.optimization.chunkIds = "deterministic"
        // The packaged UMD build includes the audio context implementation.
        // Treat it as UMD even though Tone's package declares ESM.
        config.resolve.alias = {
          ...config.resolve.alias,
          tone$: path.resolve(__dirname, "node_modules/tone/build/Tone.js"),
        }
        config.module.rules.push({
          test: /[\\/]tone[\\/]build[\\/]Tone\.js$/,
          type: "javascript/auto",
        })
        // Preserve static imports for offline use. Redirect only the owning
        // component's imports so each dev wrapper can load its real peers.
        if (lazyClient) {
          // In web dev there is no tree shaking. The packages' own CJS
          // entries provide the same exports without hundreds of ESM files.
          const resolve = createRequire(path.resolve(__dirname, "next.config.ts")).resolve
          config.resolve.alias["motion/react$"] = resolve("motion/react")
          config.resolve.alias.culori$ = resolve("culori")
          config.module.rules.push({
            enforce: "post",
            test: /[\\/]next[\\/]dist[\\/]client[\\/]dev[\\/]hot-reloader[\\/]app[\\/](web-socket|hot-reloader-app)\.js$/,
            loader: path.resolve(__dirname, "scripts/build/dev-import-loader.mjs"),
          })
          const transcripts = path.resolve(__dirname, "components/chat/transcripts.dev.ts")
          const platformControls = path.resolve(
            __dirname,
            "components/inbox/platform-controls.dev.ts"
          )
          config.module.rules.push({
            test: /[\\/]components[\\/]chat[\\/]chat-view\.tsx$/,
            resolve: {
              alias: {
                "./message-list$": transcripts,
                "./companion-transcript-messages$": transcripts,
              },
            },
          })
          config.module.rules.push({
            test: /[\\/]components[\\/]a2ui[\\/]a2ui-surface\.tsx$/,
            resolve: {
              alias: {
                "./a2ui-renderer$": path.resolve(
                  __dirname,
                  "components/a2ui/a2ui-renderer.dev.tsx"
                ),
              },
            },
          })
          config.module.rules.push({
            test: /[\\/]components[\\/]inbox[\\/]platform-conversation-context\.tsx$/,
            resolve: {
              alias: {
                "./conversation-header$": platformControls,
                "./history-load-earlier$": platformControls,
                "./notices/notice-area$": platformControls,
              },
            },
          })
          config.module.rules.push({
            test: /[\\/](?:lib[\\/]icons[\\/]lucide-catalog\.generated|protocol[\\/]companion-commands)\.json$/,
            issuer:
              /[\\/]lib[\\/](?:icons[\\/]lucide-catalog\.tsx|tauri[\\/]command-descriptors\.ts)$/,
            type: "javascript/auto",
            loader: path.resolve(__dirname, "scripts/build/dev-catalog-loader.mjs"),
          })
          const chips = path.resolve(__dirname, "components/chat/composer/context-chips.dev.tsx")
          config.module.rules.push({
            test: /[\\/]components[\\/]chat[\\/]composer[\\/]context-chip-bar\.tsx$/,
            resolve: {
              alias: {
                "./attachment-preview$": chips,
                "./artifact-selection-chips$": chips,
              },
            },
          })
        }
      }
      config.optimization.splitChunks = {
        chunks: isServer ? "all" : "async",
        cacheGroups: {
          default: false,
          defaultVendors: false,
          shared: { minChunks: 2, enforce: true, reuseExistingChunk: true },
          // A new consumer changes Rspack's automatic shared chunk IDs.
          // Keep the async groups stable across lazy builds so another tab
          // opening mid-build can still use the original import lists.
          ...(!isServer &&
            lazyClient && {
              // Root-alias import helpers all use the loader as their resource.
              // Share their tiny HMR boundaries across async chunks.
              // The imported features keep their own on-demand entries.
              importHelpers: {
                test: /[\\/]scripts[\\/]build[\\/]dev-import-loader\.mjs$/,
                name: "dev-import-helpers",
                priority: 20,
                enforce: true,
              },
              // The loading entry and async routes both use the lightweight
              // shell. Moving its dependencies during route discovery forces
              // a full reload in the other tabs. Keep one stable chunk.
              routeShell: {
                test: /[\\/](?:node_modules[\\/]next-themes[\\/]|lib[\\/]platform[\\/]window-routes\.ts$)/,
                chunks: "all",
                name: "dev-route-shell",
                priority: 20,
                enforce: true,
              },
              // Error and loading entries also render icons. Share their
              // data without moving the React entrypoints across chunks.
              icons: {
                test: /[\\/]icons[\\/]lucide-(?:catalog|icon-names)\.generated\.json$/,
                chunks: "all",
                name: "dev-icons",
                priority: 20,
                enforce: true,
              },
              common: {
                test: /^(?!.*[\\/]node_modules[\\/]).*[\\/](lib|components|hooks|stores|packages)[\\/]/,
                minChunks: 1,
                name(module: Webpack.Module) {
                  const file = path.relative(__dirname, module.nameForCondition())
                  if (devInteractionChunks.has(file.split(path.sep).join("/"))) {
                    return `dev-panel-${path.basename(file, ".tsx")}`
                  }
                  // Placement must not depend on the current set of routes.
                  // Keep chat renderers and plugin implementations separate
                  // from their shell controls even in a single-route session.
                  const parts = path.dirname(file).split(path.sep)
                  const separate =
                    (parts[0] === "components" && parts[1] === "chat") ||
                    (parts[0] === "lib" && parts[1] === "plugin")
                  const group = parts.slice(0, separate ? 3 : 2)
                  return `dev-${group.join("-")}`
                },
                priority: 10,
                enforce: true,
              },
              vendor: {
                test: /[\\/]node_modules[\\/]/,
                minChunks: 12,
                name: "dev-vendor",
                priority: 10,
                enforce: true,
              },
            }),
        },
      }
    } else if (dev) {
      config.optimization = config.optimization ?? {}
      // Even a small helper can have hundreds of async consumers. Webpack's
      // size estimate excludes the inline source map repeated in each copy.
      const sharedAsyncLocal = {
        chunks: "async" as const,
        minChunks: 2,
        minSize: 0,
        priority: -10,
        reuseExistingChunk: true,
      }
      if (!isServer) {
        // Next adds and evicts route entries on demand. Keep each module's
        // placement stable during this compiler's lifetime so those changes
        // don't turn a live standalone import into a different shared chunk.
        const placements = new Map<string, boolean>()
        type SplitContext = {
          moduleGraph: {
            getIncomingConnections(
              module: Webpack.Module
            ): Iterable<{ dependency: { type: string } | null }>
          }
        }
        config.plugins.push(devAsyncChunks)
        config.optimization.splitChunks = {
          chunks: "async",
          maxInitialRequests: 12,
          maxAsyncRequests: Infinity,
          cacheGroups: {
            ideValidator: {
              test: /ide-manifest-validator\.generated\.cjs$/,
              name: "dev-ide-manifest-validator",
              chunks: "all",
              priority: 30,
              enforce: true,
              reuseExistingChunk: true,
            },
            default: false,
            defaultVendors: false,
            // Webpack's ignored Node built-ins have no source path. Without
            // their own group they get copied into hundreds of chunks, and
            // a newly compiled route can invalidate the running app via fs.
            browserStubs: {
              test: (module: Webpack.Module) => module.identifier().startsWith("ignored|"),
              chunks: "all",
              name: "dev-browser-stubs",
              enforce: true,
            },
            // Group async dependencies by source directory from the first
            // consumer. Regrouping by the currently open routes invalidates
            // live importers and forces a full page reload on navigation.
            sharedAsyncLocal: {
              ...sharedAsyncLocal,
              minChunks: 1,
              test(module: Webpack.Module, { moduleGraph }: SplitContext) {
                if (!module.nameForCondition()) return false
                const key = module.identifier()
                const previous = placements.get(key)
                if (previous !== undefined) return previous
                // Keep the standalone import() targets independently lazy.
                for (const { dependency } of moduleGraph.getIncomingConnections(module)) {
                  if (dependency && dependency.type !== "import()") {
                    placements.set(key, true)
                    return true
                  }
                }
                placements.set(key, false)
                return false
              },
              name(module: Webpack.Module) {
                const directory = path.dirname(module.nameForCondition())
                return `dev-shared-${createHash("sha256").update(directory).digest("hex").slice(0, 16)}`
              },
            },
          },
        }
      } else if (
        config.optimization.splitChunks &&
        typeof config.optimization.splitChunks === "object"
      ) {
        // Next.js server dev splitChunks extracts only `node_modules` and sets
        // `default: false`, so large workspace files like
        // `ide-manifest-validator.generated.cjs` (10 MB raw) still duplicate
        // across every async SSR chunk. Extract shared async local code once.
        config.optimization.splitChunks.maxAsyncRequests = Infinity
        config.optimization.splitChunks.cacheGroups = {
          ...config.optimization.splitChunks.cacheGroups,
          ideValidator: {
            chunks: "async",
            test: /ide-manifest-validator\.generated\.cjs$/,
            name: "chunks/dev-ide-manifest-validator",
            priority: 20,
            enforce: true,
            reuseExistingChunk: true,
          },
          sharedAsyncLocal,
          // Each compiled route includes the app layout on the server.
          // Extract the common layout even when it has many vendor chunks.
          sharedServerEntries: {
            ...sharedAsyncLocal,
            chunks: "initial",
            maxInitialRequests: Infinity,
          },
        }
      }
    }
    if (buildWithRspack) config.optimization.minimizer[0] = new NextMinifyPlugin({ isServer })
    if (buildWithRspack && !isServer) {
      // Next's Rspack rules match chunks by name, so unnamed async chunks
      // never share code, and put all of node_modules in one chunk that every
      // page loads. Use the rules Next has for Webpack instead.
      const { splitChunks } = config.optimization
      splitChunks.chunks = (chunk: { name?: string }) =>
        !/^(polyfills|main|pages\/_app)$/.test(chunk.name ?? "")
      // At Next's 20 KB Rspack nearly doubles the scripts of a page.
      splitChunks.minSize = 50_000
      splitChunks.cacheGroups.lib = {
        test: (module: Webpack.Module) =>
          !module.type.startsWith("css") &&
          module.size() > 160_000 &&
          /[\\/]node_modules[\\/]/.test(module.nameForCondition() ?? ""),
        name: (module: Webpack.Module) =>
          createHash("sha1")
            .update(module.libIdent({ context: __dirname }) + (module.layer ?? ""))
            .digest("hex")
            .slice(0, 8),
        priority: 30,
        minChunks: 1,
        reuseExistingChunk: true,
      }
    }
    // Next already installs MemoryWithGcCachePlugin for incremental dev builds.
    // Avoid a second compiler cache unless disk persistence was requested.
    if (dev && useRspack) {
      config.cache = true // Rspack's in-memory incremental cache
    } else if (
      // Rspack's disk cache takes 4.5 GB for one build.
      buildWithRspack ||
      process.env.COGNIA_DISABLE_WEBPACK_CACHE === "1" ||
      (dev && process.env.COGNIA_DEV_CACHE !== "1")
    ) {
      config.cache = false
    }
    // Platform extensions ahead of the plain ones, so `foo.mobile.tsx` wins
    // over `foo.tsx` on the Capacitor build only. Prepended (not replaced) so
    // Next's own extension list — including the server/client variants it adds
    // — keeps working underneath.
    if (isMobileBuild) {
      config.resolve.extensions = [
        ...MOBILE_PLATFORM_EXTENSIONS,
        ...(config.resolve.extensions ?? []),
      ]
    }
    if (!isServer) {
      config.resolve.fallback = {
        ...config.resolve.fallback,
        ...Object.fromEntries(NODE_ONLY_MODULES.map((m) => [m, false])),
        // `os` resolves to the non-empty shim on the client, not the empty
        // `false` fallback: deps like `@vercel/oidc` (via `ai`) probe it at
        // eval and would otherwise crash the WebView/Capacitor bundle. The
        // server keeps the real Node `os` (this branch is client-only).
        os: osShimStubAbs,
        "node:os": osShimStubAbs,
      }
      // Webpack's fallback table only handles ordinary package requests; the
      // `node:` URI scheme is rejected earlier by its module reader. Replace
      // those browser-incompatible requests before resolution, matching the
      // Turbopack aliases above.
      config.plugins.push(
        new webpack.NormalModuleReplacementPlugin(/^node:/, (resource: { request: string }) => {
          resource.request = resource.request === "node:os" ? osShimStubAbs : browserStubAbs
        })
      )
    }
    // Same pixi collapse for the production export consumed by Tauri/Capacitor,
    // so the Live2D lazy chunk pulls one pre-bundled file instead of the barrel.
    config.resolve.alias = {
      ...config.resolve.alias,
      "pixi.js$": PIXI_PREBUNDLED_ABS,
      katex$: KATEX_SINGLE_ABS,
      "@eshaz/web-worker$": WEB_WORKER_SHIM_ABS,
      "@huggingface/transformers$": TRANSFORMERS_WEB_ABS,
      // Exact-match (`$`): only y-monaco's own specifier is redirected, never
      // some other `monaco-editor/...` subpath that resolves correctly.
      [`${MONACO_API_LEGACY_SPECIFIER}$`]: MONACO_API_SHIM_ABS,
    }
    return config
  },
}

// Select the bundler before next-intl reads TURBOPACK to choose its alias API.
// Loading next-rspack mutates the process-wide stack trace limit, so keep
// even its module initialization out of mobile and Webpack sessions.
const withRspack: typeof import("next-rspack") | undefined =
  useRspack || buildWithRspack
    ? createRequire(path.resolve(__dirname, "next.config.ts"))("next-rspack")
    : undefined
const selected = withRspack ? withRspack(nextConfig) : nextConfig
export default withBundleAnalyzer(withNextIntl(withSerwist(selected)))
