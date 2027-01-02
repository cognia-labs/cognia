#!/usr/bin/env node
/**
 * Meta-gate: every verification-shaped package.json script is either
 * registered in the gate registry (scripts/gates/check-all.mjs) or explicitly
 * exempted here WITH A REASON.
 *
 * Why this exists: this repo's most recurrent defect is fully-built code that
 * was never wired in. Gates are not exempt from it. Before this file, four
 * gates ran only locally and never in CI, nine ran only in CI and never
 * locally, and two — `build:packages` and `lint:claude-md`'s underlying
 * `check-claude-md.mjs` — were written, tested, committed, and then invoked
 * by nothing at all. `check-claude-md.mjs`'s own docstring said
 * "Usage: pnpm lint:claude-md" for a script that did not exist.
 *
 * A heuristic name check cannot prove a script is a gate, so it does not try
 * to. It proves something weaker but sufficient: no verification-shaped
 * script can enter the repo without someone deciding, in writing, where it
 * runs. Adding `foo:check` and forgetting to wire it now fails the build.
 *
 * Three invariants:
 *   1. Every verification-shaped script is registered or exempted.
 *   2. Every registry entry names a script that actually exists.
 *   3. Every exemption names a script that actually exists (no stale rows).
 *
 * Usage: pnpm gates:registry
 */

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { GATES } from "./check-all.mjs"

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..")

/**
 * Name shapes that mark a script as "this looks like it verifies something".
 * Matched against the script NAME, segment-wise, so `lint`, `foo:lint` and
 * `lint:bar` all match but `blueprint` does not.
 */
export const VERIFICATION_PATTERNS = [
  /(^|:)check(:|$)/,
  /(^|:)test(:|$)/,
  /(^|:)lint(:|$)/,
  /(^|:)audit(:|$)/,
  /(^|:)typecheck(:|$)/,
  /(^|:)verify(:|$)/,
  /(^|:)validate(:|$)/,
]

/** @param {string} name @returns {boolean} */
export function isVerificationScript(name) {
  return VERIFICATION_PATTERNS.some((re) => re.test(name))
}

/**
 * Scripts that look like gates but deliberately are not registered.
 * The value is the reason, and it is not decorative: it is what a future
 * reader needs in order to know whether the exemption is still true.
 *
 * @type {Record<string, string>}
 */
export const EXEMPTIONS = {
  "sidecar:packages:typecheck":
    "nested sidecar source/test contracts — invoked by registered sidecar:typecheck and each package test command",
  // --- the runner itself ---
  "check:all": "the gate runner; running it as a gate would recurse",

  // --- writers / fixers: they mutate, so they can never be gates ---
  "lint:fix": "writer — the gate is `lint`",
  "lint:i18n:baseline": "writer — regenerates the i18n baseline",
  "audit:colocated-tests:baseline": "writer — regenerates the co-located-test baseline",
  "audit:identity-vocabulary:baseline": "writer — regenerates the identity-vocabulary baseline",
  "audit:network-egress:baseline": "writer — regenerates the network-egress allowlist",
  "audit:loading-states:baseline": "writer — regenerates the loading-state baseline",
  "audit:unreachable-components:baseline":
    "writer — regenerates the unreachable-component baseline",
  "audit:rpc-semantic-parity:baseline": "writer — regenerates the RPC semantic-parity baseline",
  "audit:rpc-semantic-parity:report":
    "reporter — prints every finding including the ungated ones (opaque response schemas, desktop-dead arms); the gated half is `audit:rpc-semantic-parity`",
  "audit:host-parity:baseline": "writer — regenerates the host-parity baseline",
  "audit:convergence:baseline": "writer — regenerates the ADR-0250 member inventories",
  "audit:convergence:report":
    "reporter — prints inventory metrics and unresolved rows; the gate is audit:convergence",
  // The ADR-0250 A6 plugin API matrix is a one-time input to the plugin-contract
  // ADR, pinned in docs/research/plugin-api-matrix-2026-11-01.md. As a gate it would
  // fail unrelated PRs that touch the catalog or a plugin call site, and that
  // contract is about to be replaced, so all three commands stay on demand.
  "plugin:api-matrix": "on-demand generator for the pinned ADR-0250 A6 research snapshot",
  "plugin:api-matrix:check": "on-demand freshness check of that snapshot; deliberately not a gate",
  "plugin:api-matrix:test": "on-demand fixtures of that generator; deliberately not a gate",
  "audit:host-parity:report":
    "reporter — prints the full headless↔desktop inventory including the ungated class-D subsystem census; the gated half is `audit:host-parity`",
  "rust:clippy:baseline": "writer — regenerates the clippy baseline",
  "audit:rust-architecture:baseline": "writer — regenerates the Rust layer-map baseline",
  "audit:sidecar-architecture:baseline": "writer — regenerates the sidecar layer-map baseline",
  "check:sdk-surface:write": "writer — re-triages the Agent SDK surface manifest after a bump",
  "i18n:sort": "writer — the check half is i18n:sort:check",

  // --- deliberately unregistered checks ---
  "agent-desktop:test:native":
    "manual qualification of a macOS arm64 desktop candidate with explicit binary and artifact paths",
  "cli:test:api:host": "manual integration test with a built Host and JavaScript CLI",
  "plugin:authoring:test": "manual acceptance of a published authoring kit candidate",
  "test:perf-gate": "performance checks run by test.yml before building the web export",
  "im:test:browser": "bot-e2e.yml browser verification",
  "im:test:loopback": "bot-e2e.yml connector loopback tests",
  "im:test:native": "bot-e2e.yml native Host verification",
  "im:test:qq": "bot-e2e.yml QQ adapter and delivery checks",
  "im:test:tauri": "bot-e2e.yml Tauri verification",
  "im:test:tauri:ui": "bot-e2e.yml desktop UI verification",
  "im:test:contract":
    "jest subset over the connector transport/contract/dedup/rate-limit suites — owned by test.yml, which already runs every one of them as part of `test`",
  "im:test:target":
    "launcher, not a check — boots the desktop app with its model endpoint pointed at a deterministic fixture and blocks until the operator stops it",
  "im:test:doctor":
    "live IM preflight — needs real Telegram/Slack/Discord/Lark/Matrix sandbox credentials AND a running desktop app, so it can never run inside the fast gate matrix",
  "im:test:live":
    "live IM P0 scenario — posts real messages into real conversations from real sandbox credentials against a running desktop app; can never run inside the fast gate matrix",

  "test:conformance":
    "ADR-0090 conformance suite — drives the real sidecar + Agent SDK + claude-code subprocess and runs in test.yml's dedicated conformance job",
  "i18n:validate": "subsumed by the i18n:build:check gate, which runs it",
  "lint:i18n:staged": "husky pre-commit hook variant of the lint:i18n gate",

  // --- test runners owned by .github/workflows/test.yml, not by this registry ---
  test: "jest suite — owned by test.yml",
  "test:unit": "jest lane helper — its node/jsdom projects are covered by test.yml's full plan",
  "test:heavy":
    "jest lane helper — its heavy/build/pty projects are covered by test.yml's full plan",
  "test:build": "jest lane helper — its build project is covered by test.yml's full plan",
  "test:pty": "jest lane helper — its pty project is covered by test.yml's full plan",
  "test:changed": "jest dev helper — owned by test.yml",
  "test:watch": "interactive jest — never runs unattended",
  "storybook:config:test": "Storybook infrastructure contracts — owned by storybook.yml",
  "storybook:test": "dedicated static Storybook Playwright quality lane — owned by storybook.yml",
  "test:coverage": "jest coverage — owned by test.yml",
  "test:coverage:changed": "incremental coverage — owned by test.yml",
  "tauri:frontend:check":
    "requires the Next.js static export and runs immediately after pnpm build in test.yml",
  "pet:corpus:test": "subset of pet:compat:test, which also runs the Live2D fixture test",
  "audit:workspace-attribution:baseline":
    "writer — updates the ratchet baseline; audit:workspace-attribution is the blocking check",
  "test:coverage:merge":
    "shard-coverage merge tool — owned by test.yml, which runs its `--check` half as the real threshold gate",
  "test:evals": "eval suite — owned by test.yml",
  "cli:test": "jest project for cli/ — owned by test.yml",
  "cli:test:conversation:real":
    "opt-in live model/PTY smoke — requires an explicit backend, a built CLI, and real provider credentials; spends tokens, so cannot run in the unattended gate matrix. Its deterministic harness tests run in scripts:test:ci",
  "cli:test:conversation": "Jest CLI conversation subset — included by test.yml in the cli project",
  "cognia-services:check":
    "pinned external service contract — owned by test.yml's cognia-services job",
  "cognia-services:test":
    "service extraction contract tests — owned by test.yml's cognia-services job",
  "test:e2e": "playwright — owned by test.yml",
  "test:e2e:build": "playwright fixture build — owned by test.yml",
  "test:e2e:changed": "playwright dev helper — owned by test.yml",
  "test:e2e:quick": "local subset of the Chromium and Pixel critical journeys in test.yml",
  "test:e2e:install": "playwright browser install — setup, not a gate",
  "test:e2e:bots": "bot-e2e.yml runs the prepared Headless browser suite",
  "test:e2e:bots:harness": "bot-e2e.yml checks the harness before preparing its services",
  "test:e2e:bots:prepare": "bot-e2e.yml prepares the Headless browser suite",
  "test:e2e:bots:report": "opens the interactive local bot report",
  "test:e2e:desktop:smoke":
    "manual desktop acceptance requires an exclusive Tauri sandbox and development port",
  "test:e2e:static": "playwright against the static export — owned by test.yml",
  "test:e2e:report": "opens the local HTML report — interactive",
  "test:e2e:mobile": "playwright mobile project — owned by test.yml",
  "test:e2e:mobile:ios": "Playwright WebKit phone project in test.yml's e2e-ios-weekly job",
  "test:e2e:tauri": "WebView2 project in test.yml's e2e-tauri job",
  "test:e2e:dual-host:desktop":
    "dual-host desktop behaviour — owned by test.yml's Windows e2e-tauri job, using its built app",
  "test:e2e:dual-host:web-headless":
    "dual-host Web + Headless behaviour — owned by dual-host.yml's blocking Compose lane; requires a live stack",
  "test:e2e:workflows": "playwright subset helper — owned by test.yml",
  "test:e2e:workflows:editor": "playwright subset helper — owned by test.yml",
  "test:e2e:workflows:nodes": "playwright subset helper — owned by test.yml",
  "test:e2e:workflows:runs": "playwright subset helper — owned by test.yml",
  "test:pro-ide:e2e":
    "real code-server E2E — owned by test.yml's pro-ide-e2e job, which runs the launcher with --perf",
  "audit:pro-ide-perf":
    "requires the real code-server measurement artifact; run by test.yml's pro-ide-e2e launcher with --perf",
  "bootstrap-agent:scripts:test":
    "real Bash/PowerShell contract tests — owned by bootstrap-scripts.yml's runtime matrix",
  "test:e2e:web-headless":
    "real-service playwright lane — owned by compose-e2e.yml, which brings the server/tls/web-headless-e2e compose profiles up before running it. Needs a live stack, so it can never run inside the fast gate matrix",
  "sidecar:test": "sidecar node --test suites — owned by test.yml via sidecars:test",
  "sidecar:test:live":
    "sidecar suites that spawn the real host + Agent SDK subprocess against a mock server — owned by test.yml's sidecar job, after sidecars:test",
  "sidecar:vscode:test": "vscode ext host suite — owned by test.yml via sidecars:test",
  "sidecar:webclone:test": "webclone suite — owned by test.yml via sidecars:test",
  "sidecars:test": "aggregate sidecar suite — owned by test.yml",

  // --- per-script self-tests, all covered by a scripts:test:* aggregate ---
  "host:archive:test":
    "covered by scripts:test:build via scripts/build/package-host-archive.test.mjs",
  "update:catalog:test": "covered by scripts:test:ci via scripts/release/update-catalog.test.mjs",
  "test:config": "covered by scripts:test:ci via scripts/test/jest-config.test.mjs",
  "check:all:test": "covered by scripts:test:gates",
  "audit:command-parity:test": "covered by scripts:test:gates",
  "audit:plugin-externals:test": "covered by scripts:test:gates",
  "audit:pro-ide-perf:test": "covered by scripts:test:gates and scripts:test:ci",
  "audit:companion-command-manifest:test": "covered by scripts:test:gates",
  "audit:multi-user-command-policy:test": "covered by scripts:test:gates",
  "audit:command-grammar:test": "covered by scripts:test:gates",
  "audit:rpc-semantic-parity:test": "covered by scripts:test:gates",
  "audit:invoke-arg-parity:test": "covered by scripts:test:gates",
  "audit:host-parity:test": "covered by scripts:test:gates",
  "audit:headless-registry:test": "covered by scripts:test:gates",
  "audit:e2e-governance:test": "covered by scripts:test:gates",
  "audit:pii-boundaries:test": "covered by scripts:test:gates",
  "audit:network-egress:test": "covered by scripts:test:gates",
  "audit:silent-flags:test": "covered by scripts:test:gates",
  "audit:loading-states:test": "covered by scripts:test:gates",
  "audit:unreachable-components:test": "covered by scripts:test:gates",
  "audit:ai-elements:test": "covered by scripts:test:gates",
  "audit:hooks:test": "covered by scripts:test:gates",
  "audit:data-governance:test": "covered by scripts:test:gates",
  "audit:identity-vocabulary:test": "covered by scripts:test:gates",
  "lint:static-export:test": "covered by scripts:test:gates",
  "clean:cache:test": "covered by scripts:test:build",
  "terminal-host:prepare:test": "covered by scripts:test:build",
  "sidecar:tauri:stage:test": "covered by scripts:test:build",
  "tauri:frontend:stage:test": "covered by scripts:test:build",
  "clean:webpack-cache:test": "covered by scripts:test:build",
  "share:wallpapers:test": "covered by scripts:test:build",
  "skills:build:test": "covered by scripts:test:build",
  "config:sync:test": "covered by scripts:test:sync",
  "i18n:sort:test": "covered by scripts:test:sync (sort-i18n lives in scripts/sync/)",
  "version:sync:test": "covered by scripts:test:sync",
  "i18n:build:test": "covered by scripts:test:i18n",
  "i18n:validate:test": "covered by scripts:test:i18n",
  "plugin-convert:check:test": "covered by scripts:test:plugin",
  "plugin:scaffold:test": "covered by scripts:test:plugin",
  "agents:drift:test": "scripts:test:ci runs scripts/dev/check-agent-drift.test.mjs",
  "entry-launcher:prepare:test":
    "scripts:test:build runs scripts/build/build-entry-launcher.test.mjs",
  "clean:db:test": "covered by scripts:test:ci",
  "playground:test": "covered by scripts:test:ci",
  // scripts:test:ci globs scripts/dev/*.test.mjs, and now does the same cargo
  // build this script does. It has to: without the launcher bin, five of the
  // suite's assertions end as a usage error instead of a test, so the aggregate
  // was reporting coverage it did not have.
  "agent:proxy:test": "covered by scripts:test:ci",
  "e2e:serve:test": "covered by scripts:test:ci",
  "test:coverage:changed:test": "covered by scripts:test:ci",
  "test:coverage:merge:test": "covered by scripts:test:ci",

  // --- db-fixture audit (scripts/test/audit-db-fixtures.mjs) ---
  "test:db-fixture:audit:strict":
    "zero-tolerance variant — passes only when every suite has adopted the fast fixture; the ratchet half is `test:db-fixture:audit`",
  "test:db-fixture:candidates":
    "reporter — lists suites that could adopt the fast fixture; asserts nothing",
  "test:db-fixture:audit:test": "covered by scripts:test:ci",

  // --- agent host packaging (scripts/build/verify-agent-host-package.mjs) ---
  // A real closure gate — it fails on a changed digest and on any packaged
  // file the integrity manifest does not declare — but it can only run
  // against a populated `packages/agent-host-*/bin/`, which comes from a
  // local `pnpm cli:build:binary` and is never present in CI. It is wired
  // where it can actually fire: each platform package's `prepack`, so a
  // stray or mutated artifact fails the pack instead of shipping.
  "agent:host:verify":
    "needs a built packages/agent-host-*/bin/ that CI does not have; enforced at each platform package's prepack",
}

/**
 * Audit a set of script names against the registry + exemptions. Pure.
 *
 * @param {string[]} scriptNames
 * @param {{ gates?: typeof GATES, exemptions?: Record<string, string> }} [deps]
 * @returns {{ unregistered: string[], staleExemptions: string[], missingScripts: string[], emptyReasons: string[] }}
 */
export function auditRegistry(scriptNames, deps = {}) {
  const gates = deps.gates ?? GATES
  const exemptions = deps.exemptions ?? EXEMPTIONS

  const names = new Set(scriptNames)
  const registered = new Set(gates.map((g) => g.script))

  const unregistered = scriptNames
    .filter(isVerificationScript)
    .filter((n) => !registered.has(n) && !(n in exemptions))
    .sort()

  const missingScripts = gates
    .map((g) => g.script)
    .filter((s) => !names.has(s))
    .sort()

  const staleExemptions = Object.keys(exemptions)
    .filter((s) => !names.has(s))
    .sort()

  const emptyReasons = Object.entries(exemptions)
    .filter(([, reason]) => !reason || !reason.trim())
    .map(([s]) => s)
    .sort()

  return { unregistered, staleExemptions, missingScripts, emptyReasons }
}

export function main() {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"))
  const scriptNames = Object.keys(pkg.scripts ?? {})
  const { unregistered, staleExemptions, missingScripts, emptyReasons } = auditRegistry(scriptNames)

  let failed = false

  if (unregistered.length) {
    failed = true
    console.error(
      `[gate-registry] ${unregistered.length} verification script(s) are wired to nothing:`
    )
    for (const s of unregistered) console.error(`  ${s}`)
    console.error(
      "\n  Fix: add it to REGISTRY in scripts/gates/check-all.mjs (so it runs\n" +
        "  locally AND in CI), or add it to EXEMPTIONS in this file with a reason."
    )
  }

  if (missingScripts.length) {
    failed = true
    console.error(
      `\n[gate-registry] ${missingScripts.length} registry entr(ies) name a script that does not exist:`
    )
    for (const s of missingScripts) console.error(`  ${s}`)
  }

  if (staleExemptions.length) {
    failed = true
    console.error(
      `\n[gate-registry] ${staleExemptions.length} stale exemption(s) — the script is gone:`
    )
    for (const s of staleExemptions) console.error(`  ${s}`)
  }

  if (emptyReasons.length) {
    failed = true
    console.error(`\n[gate-registry] ${emptyReasons.length} exemption(s) have an empty reason:`)
    for (const s of emptyReasons) console.error(`  ${s}`)
  }

  if (failed) return 1

  const verificationCount = scriptNames.filter(isVerificationScript).length
  console.log(
    `[gate-registry] OK: ${GATES.length} registered gate(s), ` +
      `${Object.keys(EXEMPTIONS).length} exemption(s), ` +
      `${verificationCount} verification-shaped script(s) all accounted for.`
  )
  return 0
}

if (
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("check-gate-registry.mjs")
) {
  process.exit(main())
}
