import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

// Exercise real Playwright collection before sharding, without launching browsers.
function discover(bench, ios = false) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith("PLAYWRIGHT_") || key.startsWith("CHAT_PERF_")) delete env[key]
  }
  const output = execFileSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve("@playwright/test/cli")),
      "test",
      "--list",
      "--reporter=json",
      ...(ios
        ? ["--project=mobile-iphone-13"]
        : ["--project=mobile-pixel-7", "--project=web-chat-perf"]),
      "tests/e2e/mobile/chat-render-perf.spec.ts",
      "tests/e2e/mobile/remote-session-control.spec.ts",
    ],
    {
      cwd: new URL("../../", import.meta.url),
      env: {
        ...env,
        CHAT_PERF_BENCH: bench,
        ...(ios ? { PLAYWRIGHT_MOBILE_IOS: "1" } : { CHAT_PERF_SHELL: "web" }),
      },
      encoding: "utf8",
      timeout: 60_000,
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

function assertFunctionalCases(cases, project = "mobile-pixel-7") {
  const functional = cases.filter(({ title }) => !title.includes("@perf"))
  assert.equal(functional.length, 2)
  assert.ok(
    functional.every((item) => item.project === project && item.title.includes("@critical"))
  )
  assert.ok(functional.some(({ title }) => title.includes("resolves approval")))
  assert.ok(
    functional.some(({ title }) => title.includes("notification opens the linked approval"))
  )
}

test("ordinary mobile shards collect notification and control journeys without benchmarks", () => {
  const ordinary = discover("0")
  assertFunctionalCases(ordinary)
  assert.ok(ordinary.every(({ title }) => !title.includes("@perf")))
})

test("WebKit collects the two renderer benchmarks and functional journeys without Chromium TaskDuration", () => {
  const cases = discover("1", true)
  assertFunctionalCases(cases, "mobile-iphone-13")
  assert.equal(cases.filter(({ title }) => title.includes("@perf")).length, 2)
  assert.ok(cases.every(({ title }) => !title.includes("@perf reads settled history")))
})

test("opt-in collection retains the functional case and all three benchmarks per shell", () => {
  const enabled = discover("1")
  assertFunctionalCases(enabled)
  for (const project of ["mobile-pixel-7", "web-chat-perf"]) {
    const titles = enabled
      .filter((item) => item.project === project && item.title.includes("@perf"))
      .map((item) => item.title)
    assert.equal(titles.length, 3)
    assert.ok(titles.some((title) => title.includes("@perf image- and chart-heavy")))
    assert.ok(titles.some((title) => title.includes("@perf streaming and typing")))
    assert.ok(titles.some((title) => title.includes("@perf reads settled history")))
  }
})
