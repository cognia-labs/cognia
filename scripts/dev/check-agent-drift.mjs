#!/usr/bin/env node
/**
 * Local read-only upstream drift report for Cognia's built-in agent runtimes,
 * SDKs, sandbox bundle pins, managed channels, and catalog supportedRanges.
 *
 * Queries public registries only (npm, PyPI, GitHub Releases, Kiro manifest).
 * Never mutates repository files and never runs as a blocking CI gate.
 *
 * Usage:
 *   pnpm agents:drift                  # print Markdown report to stdout
 *   pnpm agents:drift --json           # print JSON report to stdout
 *   pnpm agents:drift --write          # also save JSON under .cache/agents-drift/
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

const SYSTEM_UPSTREAM_SOURCES = Object.freeze({
  aider: { kind: "pypi", package: "aider-chat" },
  goose: { kind: "github-release", repo: "aaif-goose/goose" },
  "oh-my-pi": { kind: "npm", package: "@oh-my-pi/pi-coding-agent" },
  grok: { kind: "npm", package: "@xai-official/grok" },
  kimi: { kind: "npm", package: "@moonshot-ai/kimi-code" },
  openclaude: { kind: "npm", package: "@twigpine/openclaude" },
  crush: { kind: "github-release", repo: "charmbracelet/crush" },
  "continue-dev": { kind: "npm", package: "@continuedev/cli" },
  "codex-app-server": { kind: "npm", package: "@openai/codex" },
  pi: { kind: "npm", package: "@earendil-works/pi-coding-agent" },
  "opencode-acp": { kind: "npm", package: "@opencode/cli" },
})

function readJson(root, relPath) {
  return JSON.parse(readFileSync(join(root, relPath), "utf8"))
}

function readLockedVersion(root, lockfilePath, pkg) {
  try {
    const text = readFileSync(join(root, lockfilePath), "utf8")
    const escaped = pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const match = new RegExp(
      `['"]?${escaped}['"]?:\\n\\s+specifier:\\s+[^\\n]+\\n\\s+version:\\s+([^\\s(]+)`
    ).exec(text)
    return match?.[1] ?? null
  } catch {
    return null
  }
}

function resolvePinnedVersion(root, lockfilePath, pkg, specifier) {
  if (/^[~^]/.test(specifier.trim())) {
    const locked = readLockedVersion(root, lockfilePath, pkg)
    if (locked) return stripVersionPrefix(locked)
  }
  return stripVersionPrefix(specifier)
}

export function stripVersionPrefix(raw) {
  if (typeof raw !== "string") return ""
  return raw
    .trim()
    .replace(/^(?:rust-v|dsh-v|schema-v|v)/i, "")
    .replace(/^[~^=<>]+/, "")
    .trim()
}

export function parseSemver(raw) {
  const cleaned = stripVersionPrefix(raw)
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(cleaned)
  if (!match) return null
  return {
    raw: cleaned,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  }
}

export function compareSemver(a, b) {
  const pa = typeof a === "string" ? parseSemver(a) : a
  const pb = typeof b === "string" ? parseSemver(b) : b
  if (!pa || !pb) return null
  for (const field of ["major", "minor", "patch"]) {
    if (pa[field] !== pb[field]) return pa[field] - pb[field]
  }
  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1
  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    if (aPre[i] === undefined) return -1
    if (bPre[i] === undefined) return 1
    const aNum = /^\d+$/.test(aPre[i]) ? Number(aPre[i]) : null
    const bNum = /^\d+$/.test(bPre[i]) ? Number(bPre[i]) : null
    if (aNum !== null && bNum !== null && aNum !== bNum) return aNum - bNum
    if (aNum !== null && bNum === null) return -1
    if (aNum === null && bNum !== null) return 1
    if (aPre[i] !== bPre[i]) return aPre[i] < bPre[i] ? -1 : 1
  }
  return 0
}

/**
 * Evaluate a space-separated comparator range (e.g. `">=0.33.0 <0.40.0"`).
 * Returns `null` when the version or range cannot be parsed.
 */
export function satisfiesRange(version, range) {
  const parsed = parseSemver(version)
  if (!parsed || typeof range !== "string" || !range.trim()) return null
  const tokens = range.trim().split(/\s+/)
  for (const token of tokens) {
    const match = /^(>=|<=|>|<|=)?(.+)$/.exec(token)
    if (!match) return null
    const op = match[1] ?? "="
    const target = parseSemver(match[2])
    if (!target) return null
    const cmp = compareSemver(parsed, target)
    if (cmp === null) return null
    if (op === ">=" && cmp < 0) return false
    if (op === ">" && cmp <= 0) return false
    if (op === "<=" && cmp > 0) return false
    if (op === "<" && cmp >= 0) return false
    if (op === "=" && cmp !== 0) return false
  }
  return true
}

export function classifyVersionDelta(current, latest) {
  const a = parseSemver(current)
  const b = parseSemver(latest)
  if (!a || !b) return { status: "unknown", delta: "unparseable" }
  const cmp = compareSemver(a, b)
  if (cmp === 0) return { status: "up-to-date", delta: "0" }
  if (cmp > 0) return { status: "ahead", delta: `ahead (${a.raw} > ${b.raw})` }
  if (b.major > a.major) {
    return { status: "major-behind", delta: `+${b.major - a.major} major` }
  }
  if (b.minor > a.minor) {
    return { status: "minor-behind", delta: `+${b.minor - a.minor} minor` }
  }
  if (b.patch > a.patch) {
    return { status: "patch-behind", delta: `+${b.patch - a.patch} patch` }
  }
  return { status: "prerelease-behind", delta: `${a.raw} -> ${b.raw}` }
}

/** Collect every tracked built-in agent pin directly from repository sources. */
export function collectRepoPins(root = REPO_ROOT) {
  const entries = []
  const rootPkg = readJson(root, "package.json")
  const sidecarPkg = readJson(root, "sidecar/package.json")
  const bundle = readJson(root, "deploy/bundle/agent-versions.json")
  const bundleNpm = readJson(root, "deploy/bundle/npm/package.json")
  const dshPkg = readJson(root, "packages/agent-dsh/runtime/package.json")
  const codebuffPkg = readJson(root, "packages/agent-codebuff/package.json")
  const codexCatalog = readJson(root, "packages/agent-codex/catalog-data/codex-catalog.json")
  const agentDesktop = readJson(root, "integrations/agent-desktop.json")
  const runtimeCatalog = readJson(root, "protocol/external-agent-runtimes.json")

  // 1. First-party engines & core protocol SDKs
  const sdkPins = [
    ["engine", "@anthropic-ai/claude-agent-sdk", sidecarPkg.dependencies, "sidecar/package.json"],
    ["engine", "@anthropic-ai/sdk", sidecarPkg.dependencies, "sidecar/package.json"],
    ["engine", "ai", rootPkg.dependencies, "package.json"],
    ["engine", "@ai-sdk/anthropic", rootPkg.dependencies, "package.json"],
    ["engine", "@ai-sdk/openai", rootPkg.dependencies, "package.json"],
    ["engine", "@ai-sdk/google", rootPkg.dependencies, "package.json"],
    ["engine", "@ai-sdk/provider", rootPkg.dependencies, "package.json"],
    ["engine", "@ai-sdk/mcp", sidecarPkg.dependencies, "sidecar/package.json"],
    ["protocol", "@agentclientprotocol/sdk", rootPkg.dependencies, "package.json"],
    ["protocol", "@modelcontextprotocol/sdk", rootPkg.dependencies, "package.json"],
    ["protocol", "@modelcontextprotocol/client", rootPkg.dependencies, "package.json"],
    ["protocol", "@opencode-ai/sdk", rootPkg.dependencies, "package.json"],
    ["protocol", "@opencode/client", rootPkg.dependencies, "package.json"],
  ]
  for (const [group, pkg, deps, sourceFile] of sdkPins) {
    if (!deps?.[pkg]) continue
    const lockfilePath = sourceFile.startsWith("sidecar/")
      ? "sidecar/pnpm-lock.yaml"
      : "pnpm-lock.yaml"
    entries.push({
      id: pkg,
      group,
      sourceFile,
      current: resolvePinnedVersion(root, lockfilePath, pkg, deps[pkg]),
      upstream: { kind: "npm", package: pkg },
    })
  }

  // 2. Sandbox bundle runtimes
  const seenBundlePkgs = new Set()
  for (const runtime of bundle.runtimes ?? []) {
    if (runtime.unavailable) continue
    if (Array.isArray(runtime.commands)) {
      for (const cmd of runtime.commands) {
        if (seenBundlePkgs.has(cmd.package)) continue
        seenBundlePkgs.add(cmd.package)
        const pinned = bundleNpm.dependencies?.[cmd.package] ?? runtime.version
        entries.push({
          id: `${runtime.id}:${cmd.name}`,
          group: "bundle",
          sourceFile: "deploy/bundle/agent-versions.json",
          current: stripVersionPrefix(pinned),
          note: runtime.$comment ? "held" : undefined,
          upstream: { kind: "npm", package: cmd.package },
        })
      }
    } else if (runtime.id === "kiro-cli") {
      entries.push({
        id: "kiro-cli",
        group: "bundle",
        sourceFile: "deploy/bundle/agent-versions.json",
        current: stripVersionPrefix(runtime.version),
        upstream: { kind: "kiro-manifest" },
      })
    } else if (runtime.id === "droid") {
      entries.push({
        id: "droid",
        group: "bundle",
        sourceFile: "deploy/bundle/agent-versions.json",
        current: stripVersionPrefix(runtime.version),
        upstream: { kind: "npm", package: "droid" },
      })
    }
  }

  // 3. Managed / bridged / vendored catalogs / auxiliary runtimes
  entries.push(
    {
      id: "deepseek-harness (@deepseek-ai/dsh)",
      group: "managed",
      sourceFile: "packages/agent-dsh/runtime/package.json",
      current: stripVersionPrefix(dshPkg.dependencies?.["@deepseek-ai/dsh"] ?? ""),
      upstream: { kind: "npm", package: "@deepseek-ai/dsh" },
    },
    {
      id: "dsh-ops",
      group: "managed",
      sourceFile: "packages/agent-dsh/runtime/package.json",
      current: stripVersionPrefix(dshPkg.dependencies?.["dsh-ops"] ?? ""),
      upstream: { kind: "npm", package: "dsh-ops" },
    },
    {
      id: "@liustack/modlens",
      group: "managed",
      sourceFile: "packages/agent-dsh/runtime/package.json",
      current: stripVersionPrefix(dshPkg.dependencies?.["@liustack/modlens"] ?? ""),
      upstream: { kind: "npm", package: "@liustack/modlens" },
    },
    {
      id: "node-addon-require-builtin",
      group: "managed",
      sourceFile: "packages/agent-dsh/runtime/package.json",
      current: stripVersionPrefix(dshPkg.dependencies?.["node-addon-require-builtin"] ?? ""),
      upstream: { kind: "npm", package: "node-addon-require-builtin" },
    },
    {
      id: "codebuff (@codebuff/sdk)",
      group: "managed",
      sourceFile: "packages/agent-codebuff/package.json",
      current: stripVersionPrefix(codebuffPkg.dependencies?.["@codebuff/sdk"] ?? ""),
      upstream: { kind: "npm", package: "@codebuff/sdk" },
    },
    {
      id: "codex-catalog",
      group: "catalog",
      sourceFile: "packages/agent-codex/catalog-data/codex-catalog.json",
      current: stripVersionPrefix(codexCatalog.source?.tag ?? ""),
      upstream: { kind: "npm", package: "@openai/codex" },
    },
    {
      id: "agent-desktop",
      group: "auxiliary",
      sourceFile: "integrations/agent-desktop.json",
      current: stripVersionPrefix(agentDesktop.version ?? ""),
      upstream: { kind: "github-release", repo: agentDesktop.repository },
    }
  )

  // 4. External-agent catalog supportedRange / certifiedVersions
  for (const runtime of runtimeCatalog.runtimes ?? []) {
    if (!runtime.supportedRange && !(runtime.certifiedVersions?.length > 0)) continue
    const upstream = SYSTEM_UPSTREAM_SOURCES[runtime.runtimeId]
    if (!upstream) continue
    entries.push({
      id: `range:${runtime.runtimeId}`,
      group: "range",
      sourceFile: "protocol/external-agent-runtimes.json",
      current: runtime.certifiedVersions?.at(-1) ?? runtime.supportedRange,
      supportedRange: runtime.supportedRange,
      certifiedVersions: runtime.certifiedVersions ?? [],
      upstream,
    })
  }

  return entries
}

export async function lookupUpstreamVersion(upstream, fetchImpl = fetch) {
  const headers = { "User-Agent": "cognia-agents-drift" }
  if (upstream.kind === "npm") {
    const url = `https://registry.npmjs.org/-/package/${upstream.package}/dist-tags`
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) })
    if (!res.ok) throw new Error(`npm HTTP ${res.status} for ${upstream.package}`)
    const tags = await res.json()
    const latest = tags.latest ?? tags.next
    if (!latest) throw new Error(`no dist-tag for ${upstream.package}`)
    return { latest, stable: tags.stable }
  }
  if (upstream.kind === "pypi") {
    const url = `https://pypi.org/pypi/${upstream.package}/json`
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) })
    if (!res.ok) throw new Error(`PyPI HTTP ${res.status} for ${upstream.package}`)
    const data = await res.json()
    const latest = data.info?.version
    if (!latest) throw new Error(`no PyPI version for ${upstream.package}`)
    return { latest }
  }
  if (upstream.kind === "github-release") {
    const res = await fetchImpl(`https://github.com/${upstream.repo}/releases/latest`, {
      redirect: "manual",
      headers,
      signal: AbortSignal.timeout(15_000),
    })
    const location = res.headers?.get?.("location") ?? ""
    if (location.includes("/releases/tag/")) {
      return { latest: stripVersionPrefix(decodeURIComponent(location.split("/releases/tag/")[1])) }
    }
    const atomRes = await fetchImpl(`https://github.com/${upstream.repo}/releases.atom`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    })
    if (!atomRes.ok) throw new Error(`GitHub HTTP ${atomRes.status} for ${upstream.repo}`)
    const xml = await atomRes.text()
    const match = /<id>tag:github\.com,2008:Repository\/\d+\/([^<]+)<\/id>/.exec(xml)
    if (!match) throw new Error(`no GitHub release tag for ${upstream.repo}`)
    return { latest: stripVersionPrefix(match[1]) }
  }
  if (upstream.kind === "kiro-manifest") {
    const res = await fetchImpl("https://prod.download.cli.kiro.dev/stable/latest/manifest.json", {
      headers,
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) throw new Error(`Kiro manifest HTTP ${res.status}`)
    const data = await res.json()
    if (!data.version) throw new Error("Kiro manifest missing version")
    return { latest: stripVersionPrefix(data.version) }
  }
  throw new Error(`Unsupported upstream kind: ${upstream.kind}`)
}

export async function evaluateDrift(entries, { fetchImpl = fetch, concurrency = 8 } = {}) {
  const results = new Array(entries.length)
  // Deduplicate identical upstream lookups within one run.
  const inflight = new Map()
  const lookup = (upstream) => {
    const key = JSON.stringify(upstream)
    if (!inflight.has(key)) {
      inflight.set(
        key,
        lookupUpstreamVersion(upstream, fetchImpl).then(
          (value) => ({ ok: true, value }),
          (error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) })
        )
      )
    }
    return inflight.get(key)
  }

  let cursor = 0
  async function worker() {
    while (cursor < entries.length) {
      const idx = cursor++
      const entry = entries[idx]
      const outcome = await lookup(entry.upstream)
      if (!outcome.ok) {
        results[idx] = { ...entry, status: "error", error: outcome.error }
        continue
      }
      const { latest, stable } = outcome.value
      if (entry.group === "range") {
        const inRange = entry.supportedRange ? satisfiesRange(latest, entry.supportedRange) : null
        const certified = entry.certifiedVersions?.includes(latest) ?? false
        const status =
          inRange === false ? "out-of-range" : certified ? "certified" : "in-range-uncertified"
        results[idx] = {
          ...entry,
          latest,
          ...(stable ? { stable } : {}),
          inRange,
          certified,
          status,
        }
      } else {
        const classified = classifyVersionDelta(entry.current, latest)
        results[idx] = {
          ...entry,
          latest,
          ...(stable ? { stable } : {}),
          ...classified,
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, () => worker()))
  return results
}

export function formatMarkdownReport(rows, generatedAt = new Date().toISOString()) {
  const lines = [
    `# Cognia Built-in Agent Drift Report (${generatedAt.slice(0, 10)})`,
    "",
    "| Group | ID | Current / Range | Upstream Latest | Status | Source |",
    "| --- | --- | --- | --- | --- | --- |",
  ]
  for (const row of rows) {
    const current =
      row.group === "range"
        ? `${row.supportedRange ?? "-"}${row.certifiedVersions?.length ? ` (cert: ${row.certifiedVersions.join(",")})` : ""}`
        : `${row.current}${row.note ? ` (${row.note})` : ""}`
    const latest =
      row.status === "error"
        ? `ERROR: ${row.error}`
        : row.stable && row.stable !== row.latest
          ? `${row.latest} (stable: ${row.stable})`
          : (row.latest ?? "-")
    const status =
      row.delta && row.status !== "up-to-date" ? `${row.status} (${row.delta})` : row.status
    lines.push(
      `| ${row.group} | \`${row.id}\` | \`${current}\` | \`${latest}\` | ${status} | \`${row.sourceFile}\` |`
    )
  }
  const counts = rows.reduce((acc, r) => {
    acc[r.status] = (acc[r.status] ?? 0) + 1
    return acc
  }, {})
  lines.push(
    "",
    `Summary: ${rows.length} tracked pins — ${Object.entries(counts)
      .map(([k, v]) => `${k}: ${v}`)
      .join(", ")}`
  )
  return lines.join("\n")
}

async function main() {
  const args = new Set(process.argv.slice(2))
  const entries = collectRepoPins(REPO_ROOT)
  const generatedAt = new Date().toISOString()
  const rows = await evaluateDrift(entries)
  const report = { generatedAt, count: rows.length, rows }

  if (args.has("--write")) {
    const outDir = join(REPO_ROOT, ".cache", "agents-drift")
    mkdirSync(outDir, { recursive: true })
    writeFileSync(join(outDir, "latest.json"), JSON.stringify(report, null, 2) + "\n")
  }

  if (args.has("--json")) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n")
  } else {
    process.stdout.write(formatMarkdownReport(rows, generatedAt) + "\n")
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[agents:drift] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
