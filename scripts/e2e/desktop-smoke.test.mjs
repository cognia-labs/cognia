import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import tauri from "../../src-tauri/tauri.conf.json" with { type: "json" }
import { TauriDebugTimeoutError } from "../tauri/agent-debug-client.mjs"
import {
  assertBackgroundWindows,
  desktopSmokeOptions,
  openDocument,
  prepareDesktop,
  verifyDesktopExport,
  waitForDesktopShell,
} from "./desktop-smoke.mjs"

test("the native smoke limits compiler concurrency in its child only", () => {
  const parent = { PATH: "/bin", Git_Index_File: "other" }
  const { env, nativeSmoke, timeout } = desktopSmokeOptions(parent)
  assert.equal(nativeSmoke, true)
  assert.equal(timeout, 20 * 60_000)
  assert.equal(env.CARGO_BUILD_JOBS, "1")
  assert.equal(env.RAYON_NUM_THREADS, "2")
  assert.equal(desktopSmokeOptions({ CARGO_BUILD_JOBS: "3" }).env.CARGO_BUILD_JOBS, "3")
  assert.equal(desktopSmokeOptions({ RAYON_NUM_THREADS: "4" }).env.RAYON_NUM_THREADS, "4")
  const { env: ci } = desktopSmokeOptions({ CI: "1" })
  assert.equal(ci.CARGO_BUILD_JOBS, undefined)
  assert.equal(ci.RAYON_NUM_THREADS, undefined)
  assert.equal(env.NEXT_PUBLIC_COGNIA_BOOT_PROFILE, "eager")
  assert.equal(env.Git_Index_File, undefined)
  assert.equal(
    desktopSmokeOptions({ ...parent, NEXT_PUBLIC_COGNIA_BOOT_PROFILE: "main" }).env
      .NEXT_PUBLIC_COGNIA_BOOT_PROFILE,
    "main"
  )
  assert.deepEqual(parent, { PATH: "/bin", Git_Index_File: "other" })
})

test("the native smoke cannot select a developer's keychain, credentials or model endpoint", () => {
  const overrides = {
    COGNIA_DEV_KEYCHAIN: "1",
    Cognia_Master_Key: "test-only",
    COGNIA_MASTER_KEY_FILE: "external",
    COGNIA_MASTER_KEY_DIR: "external",
    COGNIA_MASTER_KEY_SOURCE: "external",
    ANTHROPIC_AUTH_TOKEN: "external",
    E2E_ANTHROPIC_CONTROL_TOKEN: "external",
    CLAUDE_CODE_OAUTH_TOKEN: "external",
    ANTHROPIC_API_KEY: "external",
    ANTHROPIC_BASE_URL: "https://example.invalid",
  }
  const parent = { ...overrides, PATH: "/bin", PLAYWRIGHT_STATIC: "1" }
  const { env } = desktopSmokeOptions(parent)
  for (const key of Object.keys(overrides)) assert.equal(env[key], undefined, key)
  assert.equal(env.PATH, "/bin")
  assert.equal(env.PLAYWRIGHT_STATIC, "1")
  assert.deepEqual(parent, { ...overrides, PATH: "/bin", PLAYWRIGHT_STATIC: "1" })
})

test("the native smoke validates its launch budget before spawning Tauri", () => {
  assert.equal(
    desktopSmokeOptions({ PLAYWRIGHT_TAURI_BUILD_TIMEOUT: "1800000" }).timeout,
    1_800_000
  )
  for (const value of ["0", "-1", "1.5", "2147483648", "NaN"]) {
    assert.throws(
      () => desktopSmokeOptions({ PLAYWRIGHT_TAURI_BUILD_TIMEOUT: value }),
      /PLAYWRIGHT_TAURI_BUILD_TIMEOUT/
    )
  }
})

test("static desktop checks the E2E export before starting any native preparation", async (t) => {
  const out = mkdtempSync(join(tmpdir(), "desktop-export-"))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  const env = { PLAYWRIGHT_STATIC: "1" }
  await assert.rejects(verifyDesktopExport(env, out), /Missing .*index\.html.*pnpm test:e2e:build/)
  await verifyDesktopExport({}, out)
  writeFileSync(join(out, "index.html"), "<html>Cognia</html>")
  await assert.rejects(verifyDesktopExport(env, out), /lacks the E2E bridge.*pnpm test:e2e:build/)
  const chunks = join(out, "_next", "static", "chunks")
  mkdirSync(chunks, { recursive: true })
  writeFileSync(join(chunks, "main.js"), "window.__cogniaResetDb=async()=>{}")
  writeFileSync(join(out, "settings.html"), "<html>Cognia Settings</html>")
  mkdirSync(join(out, "memory"))
  writeFileSync(join(out, "memory", "index.html"), "<html>Cognia Memory</html>")
  await assert.rejects(
    verifyDesktopExport(env, out),
    /Missing .*source-control.*pnpm test:e2e:build/
  )
  for (const broken of ["", "<html>Source Control</html>", "Cognia"]) {
    writeFileSync(join(out, "source-control.html"), broken)
    await assert.rejects(
      verifyDesktopExport(env, out),
      /Invalid .*source-control.*pnpm test:e2e:build/
    )
  }
  writeFileSync(join(out, "source-control.html"), "<html>Cognia Source Control</html>")
  await assert.rejects(verifyDesktopExport(env, out), /Missing .*onboarding.*pnpm test:e2e:build/)
  writeFileSync(join(out, "onboarding.html"), "<html>Cognia Setup</html>")
  await verifyDesktopExport(env, out)
  assert.equal(desktopSmokeOptions(env).env.PLAYWRIGHT_STATIC, "1")
})

test("desktop smoke rejects a hidden-but-focused window and any foreground overlay", () => {
  const main = { label: "main", visible: false, focused: false }
  assertBackgroundWindows({ windows: [main], backgroundFocusTaken: false })
  for (const backgroundFocusTaken of [true, null, undefined]) {
    assert.throws(
      () => assertBackgroundWindows({ windows: [main], backgroundFocusTaken }),
      /background/i
    )
  }
  for (const windows of [
    [],
    [{ ...main, focused: true }],
    [{ ...main, visible: true }],
    [main, { ...main, label: "pet", visible: true }],
    [{ ...main, visible: null }],
  ]) {
    assert.throws(
      () => assertBackgroundWindows({ windows, backgroundFocusTaken: false }),
      /background/i
    )
  }
})

test("desktop startup warms only the routes used by the background journey", async (t) => {
  const events = []
  let inFlight = 0
  let peak = 0
  const signal = new AbortController().signal
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const target = new URL(url)
    assert.equal(target.search, "")
    assert.equal(init.signal.aborted, false)
    events.push(target.pathname)
    peak = Math.max(peak, ++inFlight)
    await Promise.resolve()
    inFlight--
    return new Response("<html><title>Cognia</title></html>")
  })
  await prepareDesktop(
    {
      async goto(route, options) {
        assert.equal(options.signal, signal)
        events.push("open " + route)
        return { url: new URL(route, tauri.build.devUrl).href }
      },
      async waitForFunction() {
        events.push("shell")
        return "ready"
      },
    },
    signal
  )
  assert.deepEqual(events.splice(-2), ["open /", "shell"])
  assert.ok(peak <= 2, `started ${peak} simultaneous route builds`)
  assert.deepEqual(events.sort(), ["/", "/memory", "/settings", "/source-control"])
})

test("a reload of the old page or a lost repository cannot satisfy desktop navigation", async () => {
  const route = "/source-control?root=private-fixture&path=release+notes.txt"
  for (const url of ["/settings", "/source-control", "/source-control?root=other"]) {
    const page = {
      waitForFunction: async () => true,
      goto: async () => ({ url: new URL(url, tauri.build.devUrl).href }),
    }
    await assert.rejects(openDocument(page, route), {
      message: "Desktop navigation did not reach /source-control",
    })
  }
})

test("repository navigation waits for a settled write batch within its action budget", async (t) => {
  const signal = new AbortController().signal
  const route = "/source-control?root=test"
  let now = 10_000
  let navigated = false
  const mark = "cognia:desktop-smoke:writes-idle"
  t.mock.method(performance, "now", () => now)
  const page = {
    async waitForFunction(read, argument, options) {
      if (navigated) return "ready"
      assert.equal(options.signal, signal)
      assert.ok(options.timeout > 0 && options.timeout <= 15_000)
      performance.clearMarks(mark)
      assert.equal(read(argument), false)
      performance.mark(mark, { startTime: now })
      now += 149
      assert.equal(read(argument), false)
      performance.clearMarks(mark)
      now += 500
      assert.equal(read(argument), false)
      performance.mark(mark, { startTime: now })
      now += 150
      assert.equal(read(argument), true)
      performance.clearMarks(mark)
      return true
    },
    async goto(target, options) {
      assert.equal(target, route)
      assert.equal(options.signal, signal)
      assert.equal(options.timeout, 45_000 - 799)
      navigated = true
      return { url: new URL(route, tauri.build.devUrl).href }
    },
  }
  t.after(() => performance.clearMarks(mark))
  await openDocument(page, route, signal)
  assert.equal(navigated, true)
})

test("a stalled or cancelled write check never freezes the current document", async () => {
  const controller = new AbortController()
  const page = {
    async waitForFunction() {
      throw new TauriDebugTimeoutError("still writing")
    },
    async goto() {
      assert.fail("navigated while a write was pending")
    },
  }
  await assert.rejects(openDocument(page, "/source-control"), /database writes/)
  controller.abort(new Error("stop"))
  await assert.rejects(openDocument(page, "/source-control", controller.signal), /stop/)
})

test("a late completion cannot navigate after cancellation or spend the action budget twice", async (t) => {
  let now = 0
  t.mock.method(performance, "now", () => now)
  const controller = new AbortController()
  const page = {
    async waitForFunction() {
      now += 45_000
      return true
    },
    async goto() {
      assert.fail("navigated after the operation ended")
    },
  }
  await assert.rejects(openDocument(page, "/source-control"), /navigation deadline/)
  page.waitForFunction = async () => {
    controller.abort(new Error("interrupted while waiting"))
    return true
  }
  await assert.rejects(
    openDocument(page, "/source-control", controller.signal),
    /interrupted while waiting/
  )
})

test("a persistence reload starts immediately and still waits for the next document's shell", async () => {
  const steps = []
  const signal = new AbortController().signal
  const page = {
    async reload(options) {
      assert.equal(options.signal, signal)
      steps.push("reload")
    },
    async waitForFunction(_read, previous, options) {
      assert.equal(options.signal, signal)
      steps.push(previous === "accounts" ? "ready" : "accounts")
      return steps.at(-1)
    },
  }
  await openDocument(page, undefined, signal)
  assert.deepEqual(steps, ["reload", "accounts", "ready"])
})

test("a document load can finish before account and workspace startup", async (t) => {
  let now = 0
  t.mock.method(performance, "now", () => now)
  const controller = new AbortController()
  const budgets = []
  const steps = ["accounts", "preferences", "ready"]
  const page = {
    async waitForFunction(_read, previous, { signal, timeout }) {
      assert.equal(signal, controller.signal)
      assert.equal(previous, steps[budgets.length - 1])
      budgets.push(timeout)
      now += 30_000
      return steps[budgets.length - 1]
    },
  }
  await waitForDesktopShell(page, controller.signal)
  assert.deepEqual(budgets, [45_000, 45_000, 30_000])
})

test("a fresh static desktop enters setup once and reaches chat within the original deadline", async (t) => {
  const signal = new AbortController().signal
  let now = 0
  t.mock.method(performance, "now", () => now)
  const stages = ["accounts", "preferences", "welcome", "ready"]
  const original = Object.getOwnPropertyDescriptor(globalThis, "document")
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "document", original)
    else Reflect.deleteProperty(globalThis, "document")
  })
  const steps = []
  const record = (label, options) => {
    assert.equal(options.signal, signal)
    assert.equal(options.timeout, Math.min(45_000, 90_000 - now))
    steps.push(label)
    now += 9000
  }
  const page = {
    async goto(route) {
      assert.equal(route, "/")
      return { url: new URL("/onboarding", tauri.build.devUrl).href }
    },
    async waitForFunction(read, previous, options) {
      const stage = stages.shift()
      assert.ok(stage)
      const shell = stage === "ready" || stage === "welcome"
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: {
          body: { dataset: { appShell: String(shell) } },
          querySelector(selector) {
            if (selector === '[data-testid="onboarding-welcome"]' && stage === "welcome") return {}
            if (selector === '[data-slot="boot-screen"]' && !shell)
              return { dataset: { milestone: stage } }
            return null
          },
        },
      })
      record(stage, options)
      return read(previous)
    },
    async waitForURL(url, options) {
      assert.equal(new URL(url).origin, new URL(tauri.build.devUrl).origin)
      record(new URL(url).pathname, options)
    },
    getByTestId(id) {
      return {
        click: async (options) => record("click " + id, options),
        waitFor: async (options) => {
          assert.equal(options.state, "visible")
          record("visible " + id, options)
        },
      }
    },
  }
  await openDocument(page, "/", signal, { firstRun: true })
  assert.deepEqual(steps, [
    "accounts",
    "preferences",
    "welcome",
    "/onboarding",
    "click onboarding-welcome-customise",
    "visible onboarding-scan",
    "click onboarding-skip",
    "/",
    "ready",
  ])
  await assert.rejects(openDocument(page, "/", signal), /did not reach/)
})

test("the setup scan cannot start a new budget for leaving onboarding", async (t) => {
  let now = 0
  t.mock.method(performance, "now", () => now)
  const clicked = []
  const page = {
    waitForFunction: async () => "welcome",
    waitForURL: async () => {},
    getByTestId: (id) => ({
      click: async () => clicked.push(id),
      waitFor: async () => {
        assert.equal(id, "onboarding-scan")
        now = 90_000
      },
    }),
  }
  await assert.rejects(
    waitForDesktopShell(page, undefined, { firstRun: true }),
    /Desktop startup stalled at welcome/
  )
  assert.deepEqual(clicked, ["onboarding-welcome-customise"])
})

test("unexpected onboarding or a missing first run is a desktop failure", async () => {
  await assert.rejects(
    waitForDesktopShell({ waitForFunction: async () => "ready" }, undefined, { firstRun: true }),
    /bypassed onboarding/
  )
  let calls = 0
  const page = {
    async waitForFunction() {
      if (calls++) throw Error("Unexpected retry")
      return "welcome"
    },
  }
  await assert.rejects(waitForDesktopShell(page), /unexpectedly reached onboarding/)
})

test("desktop startup reports the stalled stage and cannot renew the total deadline", async (t) => {
  let now = 0
  t.mock.method(performance, "now", () => now)
  const page = {
    async waitForFunction(_read, previous) {
      if (previous) throw new TauriDebugTimeoutError("timed out")
      return "accounts"
    },
  }
  await assert.rejects(waitForDesktopShell(page), /accounts/)
  let calls = 0
  page.waitForFunction = async () => {
    calls++
    now += 30_000
    return calls % 2 ? "interface" : "preferences"
  }
  await assert.rejects(waitForDesktopShell(page), /interface/)
  assert.equal(calls, 3)
})

test("a startup error or cancellation stops the desktop journey immediately", async () => {
  const page = { waitForFunction: async () => "error" }
  await assert.rejects(waitForDesktopShell(page), /error page/)
  await assert.rejects(waitForDesktopShell(page, AbortSignal.abort(new Error("stop"))), /stop/)
})
