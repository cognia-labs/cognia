import assert from "node:assert/strict"
import { test } from "node:test"
import {
  classifyVersionDelta,
  collectRepoPins,
  compareSemver,
  evaluateDrift,
  formatMarkdownReport,
  satisfiesRange,
} from "./check-agent-drift.mjs"

test("compareSemver and satisfiesRange handle stable, prerelease, and multi-comparator ranges", () => {
  assert.equal(compareSemver("0.3.348", "0.3.348"), 0)
  assert.ok(compareSemver("0.3.336", "0.3.348") < 0)
  assert.ok(compareSemver("0.3.0-rc.1", "0.3.0-rc.2") < 0)
  assert.ok(compareSemver("0.3.0-rc.2", "0.3.0") < 0)
  assert.equal(satisfiesRange("0.39.0", ">=0.33.0 <0.40.0"), true)
  assert.equal(satisfiesRange("0.40.0", ">=0.33.0 <0.40.0"), false)
  assert.equal(satisfiesRange("1.0.0", ">=0.98.2 <1.1.0"), true)
  assert.equal(satisfiesRange("1.0.0", ">=0.98.2 <0.99.0"), false)
})

test("classifyVersionDelta distinguishes up-to-date, patch, minor, major, and prerelease drift", () => {
  assert.equal(classifyVersionDelta("7.1.7", "7.1.7").status, "up-to-date")
  assert.equal(classifyVersionDelta("1.0.84", "1.0.127").status, "patch-behind")
  assert.equal(classifyVersionDelta("0.61.0", "0.74.0").status, "minor-behind")
  assert.equal(classifyVersionDelta("1.5.0", "2.15.0").status, "major-behind")
  assert.equal(classifyVersionDelta("0.3.0-rc.1", "0.3.0-rc.2").status, "prerelease-behind")
})

test("collectRepoPins reads every real built-in engine, bundle, managed, and range source", () => {
  const pins = collectRepoPins()
  const byId = new Map(pins.map((p) => [p.id, p]))
  assert.ok(byId.has("@anthropic-ai/claude-agent-sdk"))
  assert.ok(byId.has("ai"))
  assert.ok(byId.has("@agentclientprotocol/sdk"))
  assert.ok(byId.has("codex-app-server:codex"))
  assert.ok(byId.has("kiro-cli"))
  assert.ok(byId.has("droid"))
  assert.ok(byId.has("deepseek-harness (@deepseek-ai/dsh)"))
  assert.ok(byId.has("codebuff (@codebuff/sdk)"))
  assert.ok(byId.has("codex-catalog"))
  assert.ok(byId.has("agent-desktop"))
  assert.ok(byId.has("range:openclaude"))
  assert.ok(byId.has("range:crush"))
  // Caret specifiers (like @modelcontextprotocol/sdk ^1.32.1) resolve to the lockfile version.
  assert.equal(byId.get("@modelcontextprotocol/sdk")?.current, "1.32.2")
})

test("evaluateDrift isolates individual registry failures and flags out-of-range upstreams", async () => {
  const entries = [
    {
      id: "ai",
      group: "engine",
      sourceFile: "package.json",
      current: "7.1.7",
      upstream: { kind: "npm", package: "ai" },
    },
    {
      id: "broken-pkg",
      group: "bundle",
      sourceFile: "deploy/bundle/agent-versions.json",
      current: "1.0.0",
      upstream: { kind: "npm", package: "broken-pkg" },
    },
    {
      id: "range:crush",
      group: "range",
      sourceFile: "protocol/external-agent-runtimes.json",
      current: ">=0.98.2 <0.99.0",
      supportedRange: ">=0.98.2 <0.99.0",
      certifiedVersions: [],
      upstream: { kind: "github-release", repo: "charmbracelet/crush" },
    },
    {
      id: "range:aider",
      group: "range",
      sourceFile: "protocol/external-agent-runtimes.json",
      current: "0.86.2",
      supportedRange: ">=0.86.2 <0.87.0",
      certifiedVersions: ["0.86.2"],
      upstream: { kind: "pypi", package: "aider-chat" },
    },
    {
      id: "kiro-cli",
      group: "bundle",
      sourceFile: "deploy/bundle/agent-versions.json",
      current: "3.11.0",
      upstream: { kind: "kiro-manifest" },
    },
  ]

  const fakeFetch = async (url) => {
    if (url.includes("/ai/dist-tags")) {
      return { ok: true, status: 200, json: async () => ({ latest: "7.1.7" }) }
    }
    if (url.includes("/broken-pkg/dist-tags")) {
      return { ok: false, status: 503 }
    }
    if (url.includes("charmbracelet/crush/releases/latest")) {
      return {
        ok: false,
        status: 302,
        headers: new Map([
          ["location", "https://github.com/charmbracelet/crush/releases/tag/v1.0.0"],
        ]),
      }
    }
    if (url.includes("pypi.org/pypi/aider-chat/json")) {
      return { ok: true, status: 200, json: async () => ({ info: { version: "0.86.2" } }) }
    }
    if (url.includes("kiro.dev/stable/latest/manifest.json")) {
      return { ok: true, status: 200, json: async () => ({ version: "3.11.0" }) }
    }
    throw new Error(`unexpected URL ${url}`)
  }

  const rows = await evaluateDrift(entries, { fetchImpl: fakeFetch, concurrency: 2 })
  assert.equal(rows[0].status, "up-to-date")
  assert.equal(rows[1].status, "error")
  assert.match(rows[1].error, /503/)
  assert.equal(rows[2].status, "out-of-range")
  assert.equal(rows[2].latest, "1.0.0")
  assert.equal(rows[3].status, "certified")
  assert.equal(rows[4].status, "up-to-date")

  const md = formatMarkdownReport(rows, "2026-12-16T00:00:00Z")
  assert.match(md, /\| engine \| `ai` \| `7\.1\.7` \| `7\.1\.7` \| up-to-date \|/)
  assert.match(md, /out-of-range/)
  assert.match(md, /ERROR: npm HTTP 503/)
})
