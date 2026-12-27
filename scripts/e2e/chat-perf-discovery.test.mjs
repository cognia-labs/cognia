import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

// Exercise real Playwright collection before sharding, without launching browsers.
function discover(bench) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith("PLAYWRIGHT_JSON_OUTPUT_") || key.startsWith("CHAT_PERF_")) delete env[key]
  }
  const output = execFileSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve("@playwright/test/cli")),
      "test",
      "--list",
      "--reporter=json",
      "--project=mobile-pixel-7",
      "--project=web-chat-perf",
      "tests/e2e/mobile/chat-render-perf.spec.ts",
      "tests/e2e/mobile/remote-session-control.spec.ts",
    ],
    {
      cwd: new URL("../../", import.meta.url),
      env: { ...env, CHAT_PERF_BENCH: bench, CHAT_PERF_SHELL: "web" },
      encoding: "utf8",
    }
  )
  const cases = []
  function visit(suite) {
    for (const spec of suite.specs ?? []) {
      for (const run of spec.tests) cases.push({ project: run.projectName, title: spec.title })
    }
    for (const child of suite.suites ?? []) visit(child)
  }
  visit(JSON.parse(output))
  return cases
}

test("ordinary mobile shards collect the remote controls without any chat benchmarks", () => {
  const ordinary = discover("0")
  assert.equal(ordinary.length, 1)
  assert.equal(ordinary[0].project, "mobile-pixel-7")
  assert.match(ordinary[0].title, /resolves approval/)
})

test("opt-in collection retains the functional case and all three benchmarks per shell", () => {
  const enabled = discover("1")
  assert.equal(enabled.length, 7)
  for (const project of ["mobile-pixel-7", "web-chat-perf"]) {
    const titles = enabled.filter((item) => item.project === project).map((item) => item.title)
    assert.equal(
      titles.some((title) => title.includes("resolves approval")),
      project === "mobile-pixel-7"
    )
    assert.ok(titles.some((title) => title.includes("@perf image- and chart-heavy")))
    assert.ok(titles.some((title) => title.includes("@perf streaming and typing")))
    assert.ok(titles.some((title) => title.includes("@perf reads settled history")))
  }
})
