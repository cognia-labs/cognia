import assert from "node:assert/strict"
import { execFileSync, execSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

function localEnvironment() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key === "CI" || key === "PWDEBUG" || key.startsWith("PLAYWRIGHT_")) delete env[key]
  }
  return env
}

function launchProfiles(flags = {}) {
  const env = localEnvironment()
  const profiles = execFileSync(
    process.execPath,
    [
      "--require",
      "tsx/cjs",
      "-e",
      `
        const profiles = {}
        for (const variant of ["", "web-headless.", "playground.", "storybook.", "external-services."]) {
          const { projects, workers, use, webServer } = require("./playwright." + variant + "config.ts").default
          for (const project of projects ?? [{ name: variant.slice(0, -1) }]) {
            const { headless, trace, video, screenshot, serviceWorkers } = { ...use, ...project.use }
            profiles[variant + project.name] = { runner: String(process.pid), workers, headless, trace, video, screenshot, serviceWorkers, baseURL: use.baseURL, webServer }
          }
        }
        process.stdout.write(JSON.stringify(profiles))
      `,
    ],
    {
      cwd: new URL("../../", import.meta.url),
      env: { ...env, PLAYWRIGHT_CROSS_BROWSER: "1", PLAYWRIGHT_MOBILE_IOS: "1", ...flags },
      encoding: "utf8",
      timeout: 20_000,
    }
  )
  return JSON.parse(profiles)
}

test("managed servers track the Playwright runner and let the dev launcher reap Next", () => {
  const { chromium: dev } = launchProfiles()
  assert.equal(dev.webServer.env.COGNIA_DEV_LAUNCHER_PID, dev.runner)
  assert.equal(dev.webServer.gracefulShutdown.signal, "SIGTERM")
  assert.ok(dev.webServer.gracefulShutdown.timeout >= 3_000)
  assert.ok(dev.webServer.gracefulShutdown.timeout <= 10_000)
  const { chromium: built } = launchProfiles({ PLAYWRIGHT_STATIC: "1" })
  assert.equal(built.webServer.env.COGNIA_E2E_OWNER_PID, built.runner)
  assert.equal(launchProfiles({ PLAYWRIGHT_NO_SERVER: "1" }).chromium.webServer, undefined)
})

test("standalone browser configs lower local priority before any suite-specific setup", () => {
  const result = execFileSync(
    process.execPath,
    [
      "--require",
      "tsx/cjs",
      "-e",
      `
        const os = require("node:os")
        const calls = []
        os.getPriority = () => 0
        os.setPriority = (pid, priority) => calls.push([pid, priority])
        require("node:module").syncBuiltinESMExports()
        const configs = {}
        for (const variant of ["web-headless", "dual-host", "storybook", "playground", "external-services", "bots", "matrix"]) {
          const { globalSetup } = require("./playwright." + variant + ".config.ts").default
          configs[variant] = [globalSetup].flat().filter(Boolean)
        }
        const setup = configs["web-headless"][0]
        if (setup) {
          const run = require(setup).default
          for (const headless of [true, false]) run({ filteredProjects: [{ use: { headless } }] })
        }
        console.log(JSON.stringify({ configs, calls, expected: os.constants.priority.PRIORITY_BELOW_NORMAL }))
      `,
    ],
    {
      cwd: new URL("../../", import.meta.url),
      env: { ...localEnvironment(), CHAT_PERF_BENCH: "0" },
      encoding: "utf8",
      timeout: 20_000,
    }
  )
  const { configs, calls, expected } = JSON.parse(result)
  assert.deepEqual(calls, [[0, expected]])
  const setup = configs["web-headless"][0]
  const extra = {
    bots: ["./tests/bot-e2e/global-setup.mjs"],
    matrix: ["./tests/bot-e2e/matrix-browser-setup.mjs"],
  }
  for (const [name, steps] of Object.entries(configs)) {
    assert.deepEqual(steps, [setup, ...(extra[name] ?? [])], name)
  }
})

test("local browser lanes run serially without continuous video or trace recording", () => {
  const profiles = launchProfiles()
  assert.equal(profiles.chromium.baseURL, "http://localhost:3000")
  assert.equal(profiles.chromium.webServer.reuseExistingServer, false)
  for (const name of ["chromium", "firefox", "webkit", "mobile-pixel-7", "mobile-iphone-13"]) {
    assert.ok(profiles[name], name)
  }
  for (const [name, profile] of Object.entries(profiles)) {
    assert.equal(profile.workers, 1, name)
    assert.equal(profile.headless, true, name)
    assert.equal(profile.video ?? "off", "off", name)
    assert.equal(profile.trace.mode ?? profile.trace, "off", name)
    assert.equal(profile.screenshot, "only-on-failure", name)
  }
})

test("a local static run owns a separate port and only reuses a server on explicit request", () => {
  const flags = { PLAYWRIGHT_STATIC: "1" }
  const { chromium } = launchProfiles(flags)
  assert.equal(chromium.baseURL, "http://localhost:3317")
  assert.equal(chromium.webServer.url, chromium.baseURL)
  assert.match(chromium.webServer.command, /serve-out\.mjs --port 3317 /)
  assert.equal(chromium.webServer.reuseExistingServer, false)
  const { webkit } = launchProfiles({
    ...flags,
    PLAYWRIGHT_PORT: "3210",
    PLAYWRIGHT_REUSE_SERVER: "1",
  })
  assert.equal(webkit.baseURL, "http://localhost:3210")
  assert.equal(webkit.webServer.reuseExistingServer, true)
})

test("CI preserves concurrency, failure video and lightweight browser snapshots", () => {
  const profiles = launchProfiles({ CI: "true" })
  assert.equal(profiles.chromium.webServer.reuseExistingServer, false)
  assert.equal(profiles.chromium.workers, 4)
  assert.equal(profiles["storybook.en-light"].workers, 2)
  for (const name of ["chromium", "mobile-iphone-13", "web-headless.web-headless"]) {
    const { video, trace } = profiles[name]
    assert.equal(video, "retain-on-failure", name)
    assert.equal(trace.mode ?? trace, "retain-on-failure", name)
  }
  assert.deepEqual(profiles.chromium.trace.snapshots, { dom: false, aria: true })
})

test("developers can opt into full traces and video independently", () => {
  const { chromium } = launchProfiles({ PLAYWRIGHT_FULL_TRACE: "1" })
  assert.equal(chromium.trace.mode, "retain-on-failure")
  assert.equal(chromium.trace.snapshots, true)
  assert.equal(chromium.video, "off")
  const { webkit } = launchProfiles({ PLAYWRIGHT_VIDEO: "1" })
  assert.equal(webkit.video, "retain-on-failure")
  assert.equal(webkit.trace.mode, "off")
})

test("phone setup cannot install a Web worker before Capacitor starts", () => {
  const projects = launchProfiles({ PLAYWRIGHT_STATIC: "1" })
  for (const name of ["firefox", "mobile-pixel-7", "mobile-iphone-13"]) {
    assert.equal(projects[name].serviceWorkers, "block", name)
  }
  for (const name of ["chromium", "webkit"]) {
    assert.equal(projects[name].serviceWorkers ?? "allow", "allow", name)
  }
})

test("routine Playwright commands cannot inherit a visible inspector or a report server", () => {
  const { scripts } = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8")
  )
  const entries = Object.entries(scripts).filter(([, command]) =>
    command.includes("playwright test")
  )
  for (const name of ["test:e2e", "test:e2e:quick", "test:e2e:mobile", "test:e2e:tauri"]) {
    assert.ok(
      entries.some(([script]) => script === name),
      name
    )
  }
  for (const [name, command] of entries) {
    assert.match(command, /PWDEBUG=0 .*playwright test/, name)
    assert.match(command, /PLAYWRIGHT_HTML_OPEN=never .*playwright test/, name)
  }
  assert.equal(scripts["test:e2e:report"], "playwright show-report")
})

test("the quick command runs exactly one chat and one offline mobile case on the static server", () => {
  const result = execSync("pnpm --silent test:e2e:quick --list --reporter=json", {
    cwd: new URL("../../", import.meta.url),
    env: localEnvironment(),
    encoding: "utf8",
    timeout: 60_000,
  })
  const { config, suites } = JSON.parse(result)
  assert.equal(config.workers, 1)
  assert.ok(config.globalTimeout > 0 && config.globalTimeout <= 210_000)
  assert.match(config.webServer.command, /serve-out\.mjs/)
  for (const project of config.projects) assert.equal(project.retries, 0)
  const tests = []
  function collect(suite) {
    for (const spec of suite.specs) {
      assert.ok(spec.tags.includes("critical"))
      for (const item of spec.tests) tests.push([item.projectName, spec.file])
    }
    for (const child of suite.suites ?? []) collect(child)
  }
  for (const suite of suites) collect(suite)
  assert.deepEqual(tests.sort(), [
    ["chromium", "web/chat-lifecycle.spec.ts"],
    ["mobile-pixel-7", "mobile/workflow-surface.spec.ts"],
  ])
})

function discover(
  exported,
  selection = ["tests/e2e/web/pwa-", "tests/e2e/workflows/large-canvas-perf"]
) {
  const env = localEnvironment()
  const output = execFileSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve("@playwright/test/cli")),
      "test",
      "--list",
      "--reporter=list",
      ...selection,
    ],
    {
      cwd: new URL("../../", import.meta.url),
      env: { ...env, PLAYWRIGHT_STATIC: exported ? "1" : "0", PLAYWRIGHT_CROSS_BROWSER: "1" },
      encoding: "utf8",
      timeout: 60_000,
    }
  )
  return output
    .replaceAll("\\", "/")
    .split("\n")
    .filter((line) => line.includes(".spec.ts:"))
}

test("the standalone website fixture runs without collecting an app-only journey", () => {
  const fixtures = discover(false, ["--config=playwright.external-services.config.ts"])
  const app = discover(true, ["--project=chromium", "tests/e2e/external-services/"])
  assert.ok(fixtures.some((line) => line.includes("browser-site-fixture.spec.ts")))
  assert.ok(!fixtures.some((line) => line.includes("connected-website.spec.ts")))
  assert.ok(app.some((line) => line.includes("connected-website.spec.ts")))
})

test("the PR filter exercises workspace changes, sharing and mobile recovery", () => {
  const required = {
    chromium: [
      "web/team-files",
      "web/shared-chat",
      "web/sidebar-folders",
      "share/public-share-view",
      "scheduler/task-lifecycle",
    ],
    "mobile-pixel-7": [
      "mobile/qr-scan-happy",
      "mobile/connection-state",
      "mobile/remote-session-control",
      "mobile/inbox-relay",
      "mobile/shell-navigation",
      "mobile/share-target",
      "mobile/scheduler",
    ],
  }
  const cases = discover(true, [
    ...Object.keys(required).map((name) => `--project=${name}`),
    "--grep=@smoke|@critical|@a11y|@visual",
    ...Object.values(required)
      .flat()
      .map((file) => `tests/e2e/${file}.spec.ts`),
  ])
  for (const [name, files] of Object.entries(required)) {
    for (const file of files) {
      assert.ok(
        cases.some((line) => line.includes(`[${name}]`) && line.includes(`${file}.spec.ts:`)),
        `${name}: ${file}`
      )
    }
  }
  for (const action of [
    "Back closes the menu",
    "a share received in the background",
    "recovering an offline Host",
    "a notification opens the linked approval",
  ]) {
    assert.ok(
      cases.some((line) => line.includes("[mobile-pixel-7]") && line.includes(action)),
      action
    )
  }
  assert.ok(cases.some((line) => line.includes("saves the template to the account")))
})

test("dev collects the manifest and install card without waiting for a disabled worker", () => {
  const cases = discover(false)
  for (const browser of ["chromium", "webkit", "firefox"]) {
    const selected = cases.filter((line) => line.includes(`[${browser}]`))
    assert.ok(selected.some((line) => line.includes("installable manifest")))
    assert.ok(selected.some((line) => line.includes("install card")))
    assert.equal(selected.filter((line) => line.includes("pwa-")).length, 2)
    assert.equal(
      selected.some((line) => line.includes("large-canvas-perf")),
      browser === "chromium"
    )
  }
})

test("static projects exercise offline navigation and only Chromium forces V8 GC", () => {
  const cases = discover(true)
  for (const browser of ["chromium", "webkit", "firefox"]) {
    const selected = cases.filter((line) => line.includes(`[${browser}]`))
    const weekly = selected.filter((line) => /@smoke|@critical/.test(line))
    assert.ok(weekly.some((line) => line.includes("opens a visited page offline")))
    assert.ok(weekly.some((line) => line.includes("install card consumes a dismissed prompt")))
    assert.ok(weekly.some((line) => line.includes("a worker update waits for confirmation")))
    assert.ok(selected.some((line) => line.includes("requests to other origins")))
    assert.equal(
      selected.some((line) => line.includes("large-canvas-perf")),
      browser === "chromium"
    )
    assert.equal(
      selected.some((line) => line.includes("pwa-script-cache")),
      browser === "chromium"
    )
  }
})
