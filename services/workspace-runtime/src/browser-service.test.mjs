import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { RemoteChromiumService } from "./browser-service.mjs"
import { WorkspaceFileBridge } from "./file-bridge.mjs"
import { createDispatcher, createRuntimeServer } from "./runtime-server.mjs"
import { DomainBlockedError } from "./network-policy.mjs"

class FakeFrame {
  constructor(url = "http://localhost:3000/") {
    this._url = url
    this.snapshotGeneration = 0
    this.resolvedRefs = []
  }
  async evaluateHandle(_fn, ref) {
    this.resolvedRefs.push(ref)
    return this.page.elements.get(ref) ?? new FakeElement(ref, this.page)
  }
  url() {
    return this._url
  }
  async evaluate(fn, argument) {
    if (String(fn).includes("__cogniaSelectionForRef")) {
      this.selectionRefs = [...(this.selectionRefs ?? []), argument]
      return JSON.stringify({ ok: true, error: null, selection: { selector: `#${argument}` } })
    }
    if (String(fn).includes("__cogniaFindClear")) {
      await this.page.triggerDialog("nextFindDialog")
      return { ok: true }
    }
    if (String(fn).includes("__cogniaFind")) {
      await this.page.triggerDialog("nextFindDialog")
      return { matches: 2, index: 0 }
    }
    if (String(fn).includes("__cogniaSnapshot")) {
      assert.equal(typeof argument, "string")
      assert.equal(typeof JSON.parse(argument).includeText, "boolean")
      this.snapshotGeneration += 1
      return JSON.stringify({
        ok: true,
        error: null,
        snapshot: {
          generation: this.snapshotGeneration,
          url: this._url,
          title: "App",
          nodes: [
            {
              ref: "e1",
              role: "button",
              name: "Submit",
              tag: "button",
              rect: { x: 1, y: 2, width: 3, height: 4 },
              value: null,
              state: { disabled: false, checked: null, expanded: null },
            },
            {
              ref: "e2",
              role: "textbox",
              name: "One-time password",
              tag: "input",
              rect: { x: 1, y: 2, width: 3, height: 4 },
              value: "123456",
              state: { disabled: false, checked: null, expanded: null },
            },
          ],
        },
      })
    }
    if (argument?.action) return JSON.stringify({ ok: true, error: null, generation: 9 })
    return { ok: true, value: "App" }
  }
}

class FakeDialog {
  constructor(type = "confirm", message = "Continue?", defaultValue = "") {
    this._type = type
    this._message = message
    this._defaultValue = defaultValue
    this.handled = new Promise((resolve) => {
      this.resolveHandled = resolve
    })
  }
  type() {
    return this._type
  }
  message() {
    return this._message
  }
  defaultValue() {
    return this._defaultValue
  }
  async accept(text) {
    this.accepted = text ?? true
    this.resolveHandled()
  }
  async dismiss() {
    this.dismissed = true
    this.resolveHandled()
  }
}

class FakeElement {
  constructor(ref, page) {
    this.ref = ref
    this.page = page
    this.calls = []
  }
  asElement() {
    return this
  }
  async evaluate() {
    return false
  }
  async dispose() {}
  async click(options) {
    this.calls.push(["click", options])
    if (this.blockClick) await this.blockClick
    if (this.nextDialog) {
      const dialog = this.nextDialog
      this.nextDialog = null
      this.page.emit("dialog", dialog)
      await dialog.handled
    }
  }
  async dblclick(options) {
    this.calls.push(["dblclick", options])
  }
  async hover() {
    this.calls.push(["hover"])
  }
  async focus() {
    this.calls.push(["focus"])
  }
  async fill(text) {
    this.calls.push(["fill", text])
  }
  async type(text) {
    this.calls.push(["type", text])
  }
  async selectOption(value) {
    this.calls.push(["selectOption", value])
  }
  async press(key) {
    this.calls.push(["press", key])
  }
  async scrollIntoViewIfNeeded() {
    this.calls.push(["scrollIntoViewIfNeeded"])
  }
  async screenshot() {
    this.calls.push(["screenshot"])
    return Buffer.from("element-png")
  }
  async boundingBox() {
    return { x: 1, y: 2, width: 30, height: 40 }
  }
}

class FakePage extends EventEmitter {
  constructor(url = "http://localhost:3000/") {
    super()
    this._url = url
    this._title = "App"
    this._closed = false
    this.mainFrame = new FakeFrame(url)
    this.mainFrame.page = this
    this.elements = new Map([
      ["e1", new FakeElement("e1", this)],
      ["e2", new FakeElement("e2", this)],
    ])
    this.pressedKeys = []
    this.wheelEvents = []
    this.mouseActions = []
    this.keyboard = {
      down: async (key) => this.pressedKeys.push(`down:${key}`),
      up: async (key) => this.pressedKeys.push(`up:${key}`),
      press: async (key) => {
        this.pressedKeys.push(key)
        if (this.nextKeyDialog) {
          const dialog = this.nextKeyDialog
          this.nextKeyDialog = null
          this.emit("dialog", dialog)
          await dialog.handled
        }
      },
    }
    this.mouse = {
      down: async () => this.mouseActions.push(["down"]),
      up: async () => this.mouseActions.push(["up"]),
      wheel: async (deltaX, deltaY) => this.wheelEvents.push([deltaX, deltaY]),
      move: async (x, y) => this.mouseActions.push(["move", x, y]),
      click: async (x, y, opts) => this.mouseActions.push(["click", x, y, opts]),
      dblclick: async (x, y, opts) => this.mouseActions.push(["dblclick", x, y, opts]),
    }
  }
  url() {
    return this._url
  }
  title() {
    return Promise.resolve(this._title)
  }
  frames() {
    return [this.mainFrame]
  }
  async goto(url) {
    this._url = url
    this.mainFrame._url = url
    const dialog = await this.triggerDialog("nextNavigationDialog")
    if (dialog?.dismissed && this.rejectNavigationOnDismiss) {
      throw new Error("Navigation interrupted by beforeunload")
    }
  }
  async bringToFront() {}
  async close() {
    this._closed = true
    this.emit("close")
  }
  isClosed() {
    return this._closed
  }
  viewportSize() {
    return { width: 1280, height: 720 }
  }
  screenshot(options) {
    this.screenshotOptions = options
    return Promise.resolve(Buffer.from("png"))
  }
  evaluate(fn, arg) {
    if (String(fn).includes("document.activeElement")) return Promise.resolve(false)
    if (String(fn).includes("document.documentElement.scrollWidth")) {
      return Promise.resolve({ width: 1440, height: 3000 })
    }
    if (String(fn).includes("globalThis.eval")) {
      return this.triggerDialog("nextEvaluateDialog").then(() => ({ ok: true, value: "App" }))
    }
    return this.mainFrame.evaluate(fn, arg)
  }
  async triggerDialog(property) {
    const dialog = this[property]
    if (!dialog) return null
    this[property] = null
    this.emit("dialog", dialog)
    await dialog.handled
    return dialog
  }
  async goBack() {
    await this.triggerDialog("nextNavigationDialog")
  }
  async goForward() {
    await this.triggerDialog("nextNavigationDialog")
  }
  async reload() {
    await this.triggerDialog("nextNavigationDialog")
  }
  locator() {
    return { waitFor: async () => {} }
  }
  getByText() {
    return { waitFor: async () => {} }
  }
  waitForLoadState() {}
  context() {
    return this._context
  }
}

class FakeContext extends EventEmitter {
  constructor() {
    super()
    this.pages = []
    this.closed = false
  }
  async addInitScript() {}
  async route(_pattern, handler) {
    this.routeHandler = handler
  }
  async newPage() {
    const page = new FakePage()
    page._context = this
    this.pages.push(page)
    this.emit("page", page)
    return page
  }
  async close() {
    this.closed = true
    this.emit("close")
  }
  newCDPSession() {
    return Promise.resolve(new FakeCdp())
  }
}

class FakeCdp extends EventEmitter {
  constructor() {
    super()
    this.commands = []
  }
  async send(method, params) {
    this.commands.push([method, params])
  }
  async detach() {}
}

function fakeChromium() {
  const launches = []
  return {
    launches,
    async launch(options) {
      const context = new FakeContext()
      const browser = { newContext: async () => context, close: async () => {} }
      launches.push({ options, context, browser })
      return browser
    },
    async launchPersistentContext(profilePath, options) {
      const context = new FakeContext()
      launches.push({ options, context, profilePath })
      return context
    },
  }
}

async function fixture(t, options = {}) {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cognia-browser-service-"))
  const chromium = fakeChromium()
  let id = 0
  const service = new RemoteChromiumService({
    chromium,
    overlayScript: "window.__overlay = true",
    workspaceRoot,
    profilesRoot: path.join(workspaceRoot, ".profiles"),
    createId: () => `id-${++id}`,
    networkPolicyFactory: () => ({
      resolverRules: async () => "MAP app.example.com 93.184.216.34,EXCLUDE localhost",
      authorize: async (url) => ({ url, hostname: new URL(url).hostname }),
      authorizeRedirect: async (_from, url) => ({ url }),
    }),
    fileBridge: new WorkspaceFileBridge({ workspaceRoot }),
    ...options,
  })
  t.after(async () => {
    await service.closeAll()
    await fs.rm(workspaceRoot, { recursive: true, force: true })
  })
  return { service, chromium }
}

test("recording controls survive public origins and human input without enabling evaluate", async (t) => {
  const { service } = await fixture(t)
  t.after(() => service.closeAll())
  await service.createSession({ id: "recording" })
  await service.navigate("recording", "https://app.example.com")
  const actions = []
  service.recordingEvaluate = async (_session, _record, action) => {
    actions.push(action)
    return action === "drain"
      ? JSON.stringify([
          {
            act: "fill",
            at: 1,
            target: { selector: "#password", name: "Password" },
            value: "hidden",
            secret: true,
          },
        ])
      : "1"
  }
  await service.recordingControl("recording", "start")
  service.sessions.get("recording").humanKeyboardInputOccurred = true
  const steps = await service.recordingControl("recording", "drain")
  assert.equal(steps[0].value, "")
  assert.equal(steps[0].secret, true)
  await service.recordingControl("recording", "stop")
  assert.deepEqual(actions, ["start", "drain", "stop"])
  await assert.rejects(() => service.evaluate("recording", "document.body.innerText"), {
    code: "browser_human_input_required",
  })
  await assert.rejects(() => service.recordingControl("recording", "globalThis.eval('bad')"), {
    code: "browser_recording_invalid",
  })
})

test("recorded selectors become engine-owned opaque refs and expire with snapshots", async (t) => {
  const { service } = await fixture(t)
  t.after(() => service.closeAll())
  await service.createSession({ id: "replay" })
  const { page, pageId, record } = service.activeRecord(service.sessions.get("replay"))
  page.mainFrame.evaluate = async () => "e1"
  const ref = await service.resolveRecordedTarget("replay", "#submit")
  assert.notEqual(ref, "e1")
  assert.deepEqual(service.references.get(ref), {
    sessionId: "replay",
    pageId,
    generation: record.generation,
    frame: page.mainFrame,
    nativeRef: "e1",
  })
  service.invalidatePage("replay", pageId)
  await assert.rejects(() => service.act("replay", ref, "click", {}), {
    code: "browser_stale_ref",
  })
})

test("clamps page zoom and re-applies it after navigation", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "session-1", grants: ["app.example.com"] })
  // Out-of-range zoom saturates to the supported bound.
  assert.deepEqual(await service.setZoom("session-1", 9), { ok: true, zoom: 5 })
  assert.deepEqual(await service.setZoom("session-1", 0.1), { ok: true, zoom: 0.25 })
  // Navigation (which resets CSS zoom) re-applies the session factor cleanly.
  await service.navigate("session-1", "http://localhost:3000/next")
})

test("page summaries retain the main-frame destination when Chromium commits an error document", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1" })
  const page = chromium.launches[0].context.pages[0]
  const destination = "http://localhost:8765/spa"
  page.emit("request", {
    isNavigationRequest: () => true,
    frame: () => page.mainFrame,
    url: () => destination,
  })
  // A child frame or a failed subresource must not replace the top-level address.
  page.emit("request", {
    isNavigationRequest: () => true,
    frame: () => new FakeFrame(),
    url: () => "https://iframe.example/",
  })
  page.emit("request", {
    isNavigationRequest: () => false,
    frame: () => page.mainFrame,
    url: () => "https://cdn.example/script.js",
  })
  page._url = "chrome-error://chromewebdata/"
  page.mainFrame._url = page._url
  page.emit("framenavigated", page.mainFrame)
  assert.equal((await service.listPages("session-1"))[0].url, destination)

  await page.goto("http://localhost:8765/recovered#section")
  page.emit("framenavigated", page.mainFrame)
  assert.equal(
    (await service.listPages("session-1"))[0].url,
    "http://localhost:8765/recovered#section"
  )
})

test("runs find-in-page via the injected helper, not the gated evaluate", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "session-1", grants: ["app.example.com"] })
  assert.deepEqual(await service.find("session-1", "hello", { forward: true }), {
    matches: 2,
    index: 0,
  })
  assert.deepEqual(await service.findClear("session-1"), { ok: true })
})

test("selectionForRef reads the overlay in the frame that produced the ref", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const page = chromium.launches[0].context.pages[0]
  const snapshot = await service.snapshot("session-1")
  const ref = snapshot.nodes[0].ref
  const result = await service.selectionForRef("session-1", ref)
  assert.equal(result.ok, true)
  assert.equal(result.selection.selector, "#e1")
  assert.match(result.selection.paneId, /^local:/)
  // The page's own ref travels, never the runtime's opaque one.
  assert.deepEqual(page.mainFrame.selectionRefs, ["e1"])
  assert.deepEqual(await service.selectionForRef("session-1", "nope"), {
    ok: false,
    error: "Unknown or stale ref: nope",
    selection: null,
  })
})

test("creates one isolated context with pinned DNS and a single active page", async (t) => {
  const { service, chromium } = await fixture(t)
  const summary = await service.createSession({ id: "session-1", grants: ["app.example.com"] })
  assert.equal(summary.pages.length, 1)
  assert.equal(summary.activePageId, summary.pages[0].id)
  assert(
    chromium.launches[0].options.args.includes(
      "--host-resolver-rules=MAP app.example.com 93.184.216.34,EXCLUDE localhost"
    )
  )
})

test("an explicit ensure reuses a live profile without changing its grants or context", async (t) => {
  const { service, chromium } = await fixture(t)
  t.after(() => service.closeAll())
  const original = await service.createSession({
    id: "reuse",
    profileId: "signed-in",
    grants: ["app.example.com"],
  })
  const session = service.requireSession("reuse")
  const resumed = await service.createSession({
    id: "reuse",
    profileId: "signed-in",
    grants: ["other.example.com"],
    reuseExisting: true,
  })
  assert.equal(service.requireSession("reuse"), session)
  assert.equal(chromium.launches.length, 1)
  assert.equal(resumed.activePageId, original.activePageId)
  assert.deepEqual(resumed.domainGrants, ["app.example.com"])
  await assert.rejects(
    service.createSession({ id: "reuse", profileId: "other", reuseExisting: true }),
    { code: "browser_session_exists" }
  )
})

test("concurrent ensures share one Chromium launch and the first applied policy", async (t) => {
  let releaseDns
  const dns = new Promise((resolve) => {
    releaseDns = resolve
  })
  const { service, chromium } = await fixture(t, {
    networkPolicyFactory: () => ({ resolverRules: () => dns }),
  })
  t.after(() => service.closeAll())
  const first = service.createSession({
    id: "concurrent",
    grants: ["first.example.com"],
    reuseExisting: true,
  })
  const second = service.createSession({
    id: "concurrent",
    grants: ["second.example.com"],
    reuseExisting: true,
  })
  releaseDns("MAP first.example.com 93.184.216.34")
  const [created, reused] = await Promise.all([first, second])
  assert.equal(chromium.launches.length, 1)
  assert.equal(created.activePageId, reused.activePageId)
  assert.deepEqual(reused.domainGrants, ["first.example.com"])
})

test("real Chromium reconnect reuses profile storage and regenerates launch policy", async (t) => {
  const { chromium } = await import("playwright-core")
  const executablePath =
    process.env.COGNIA_TEST_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath()
  try {
    await fs.access(executablePath)
  } catch (error) {
    if (process.env.COGNIA_TEST_CHROMIUM_EXECUTABLE_PATH) throw error
    t.skip("Playwright Chromium is not installed")
    return
  }
  const { startExternalServiceFixture } =
    await import("../../../tests/e2e/fixtures/external-service-site/server.ts")
  const site = await startExternalServiceFixture()
  t.after(() => site.close())
  const launches = []
  const { service } = await fixture(t, {
    chromium: {
      launchPersistentContext: (profile, options) => {
        launches.push({ profile, options })
        return chromium.launchPersistentContext(profile, { ...options, executablePath })
      },
    },
    networkPolicyFactory: () => ({
      resolverRules: async (grants) => `MAP ${grants[0]} 93.184.216.34,EXCLUDE localhost`,
      authorize: async (url) => ({ url, hostname: new URL(url).hostname }),
      authorizeRedirect: async (_from, url) => ({ url }),
    }),
  })
  t.after(() => service.closeAll())
  await service.createSession({
    id: "before",
    profileId: "signed-in",
    grants: ["first.example.com"],
  })
  const context = service.requireSession("before").context
  await context.addCookies([
    {
      name: "persistent_login",
      value: "fixture",
      url: site.origin,
      expires: Math.floor(Date.now() / 1000) + 3600,
      httpOnly: true,
    },
  ])
  await service.navigate("before", site.origin)
  const page = service.activeRecord(service.requireSession("before")).page
  await page.evaluate(() => localStorage.setItem("saved-site-data", "retained"))
  await service.closeSession("before")
  const reopened = await service.createSession({
    id: "after",
    profileId: "signed-in",
    grants: ["second.example.com"],
  })
  await service.navigate("after", site.origin)
  const restored = service.requireSession("after")
  assert.equal(
    (await restored.context.cookies(site.origin)).find(
      (cookie) => cookie.name === "persistent_login"
    )?.value,
    "fixture"
  )
  assert.equal(
    await service
      .activeRecord(restored)
      .page.evaluate(() => localStorage.getItem("saved-site-data")),
    "retained"
  )
  assert.equal(launches[0].profile, launches[1].profile)
  assert.notDeepEqual(launches[0].options.args, launches[1].options.args)
  assert(
    launches[1].options.args.includes(
      "--host-resolver-rules=MAP second.example.com 93.184.216.34,EXCLUDE localhost"
    )
  )
  assert.deepEqual(reopened.domainGrants, ["second.example.com"])
})

test("manual navigation and new-tab denials use the existing blocked-domain diagnostics", async (t) => {
  const { service } = await fixture(t, {
    networkPolicyFactory: () => ({
      resolverRules: async () => "MAP * ~NOTFOUND,EXCLUDE localhost",
      authorize: async (url) => {
        throw new DomainBlockedError("domain_blocked", new URL(url).hostname)
      },
    }),
  })
  t.after(() => service.closeAll())
  await service.createSession({ id: "denied", grants: [] })
  await assert.rejects(() => service.navigate("denied", "https://example.org/"), {
    code: "domain_blocked",
  })
  await assert.rejects(() => service.createPage("denied", "https://example.net/"), {
    code: "domain_blocked",
  })
  const snapshot = await service.snapshot("denied")
  assert.deepEqual(snapshot.blockedDomains, ["example.org", "example.net"])
  assert.deepEqual((await service.summary("denied")).domainGrants, [])
})

test("snapshot emits opaque refs, redacts credential fields, and expires old generations", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const first = await service.snapshot("session-1", { includeText: true })
  assert.equal(first.nodes.length, 1)
  assert.notEqual(first.nodes[0].ref, "e1")
  assert(!JSON.stringify(first).includes("One-time password"))
  assert(!JSON.stringify(first).includes("123456"))
  assert.deepEqual(first.blockedDomains, [])
  await service.act("session-1", first.nodes[0].ref, "click", {})

  await service.snapshot("session-1")
  await assert.rejects(
    () => service.act("session-1", first.nodes[0].ref, "click", {}),
    (error) => error.code === "browser_stale_ref"
  )
})

test("uses native Playwright element actions for opaque snapshot refs", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const snapshot = await service.snapshot("session-1")
  const page = chromium.launches[0].context.pages[0]
  const ref = snapshot.nodes[0].ref
  await service.act("session-1", ref, "click", { modifiers: ["ctrl"] })
  await service.act("session-1", ref, "double_click", {})
  for (const [, options] of page.elements.get("e1").calls)
    assert.ok(options.signal instanceof AbortSignal)
  await service.act("session-1", ref, "focus", {})
  await service.act("session-1", ref, "fill", { text: "Ada" })
  assert.deepEqual(page.elements.get("e1").calls, [
    ["click", { modifiers: ["Control"], signal: page.elements.get("e1").calls[0][1].signal }],
    ["dblclick", { signal: page.elements.get("e1").calls[1][1].signal }],
    ["focus"],
    ["fill", "Ada"],
  ])
  // Without a text there is nothing to enter, and the field is not cleared.
  for (const action of ["fill", "type"])
    await assert.rejects(
      service.act("session-1", ref, action, {}),
      (error) => error.code === "browser_option_invalid"
    )
  assert.equal(page.elements.get("e1").calls.length, 4)
})

test("keeps cross-frame refs bound to the frame that produced them", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const page = chromium.launches[0].context.pages[0]
  const childFrame = new FakeFrame("https://child.example.com/")
  childFrame.page = page
  page.frames = () => [page.mainFrame, childFrame]

  const snapshot = await service.snapshot("session-1")
  const childRef = snapshot.nodes.find((node) => node.frame)?.ref
  assert(childRef)
  await service.act("session-1", childRef, "focus", {})

  assert.deepEqual(childFrame.resolvedRefs, ["e1"])
  assert.deepEqual(page.mainFrame.resolvedRefs, [])
})

test("snapshot failures reject and publish no partial refs", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const page = chromium.launches[0].context.pages[0]
  const childFrame = new FakeFrame("https://child.example.com/")
  childFrame.page = page
  page.frames = () => [page.mainFrame, childFrame]
  const first = await service.snapshot("session-1")
  for (const response of [
    JSON.stringify({ ok: false, error: "Snapshot scan failed", snapshot: null }),
    JSON.stringify({ ok: true, error: null, snapshot: null }),
    JSON.stringify({ nodes: [] }),
    "not JSON",
    new Error("Frame execution context destroyed"),
  ]) {
    childFrame.evaluate = async () => {
      if (response instanceof Error) throw response
      return response
    }
    await assert.rejects(
      () => service.snapshot("session-1"),
      (error) => {
        assert.equal(error.code, "browser_snapshot_failed")
        if (response instanceof Error) assert.equal(error.message, response.message)
        if (response.includes?.("Snapshot scan failed"))
          assert.equal(error.message, "Snapshot scan failed")
        return true
      }
    )
    assert.equal(service.references.size, 0)
  }
  await assert.rejects(() => service.act("session-1", first.nodes[0].ref, "click", {}), {
    code: "browser_stale_ref",
  })
})

test("real overlay snapshots resolve to native Chromium actions in local and cloud modes", async (t) => {
  const { chromium } = await import("playwright-core")
  const executablePath =
    process.env.COGNIA_TEST_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath()
  try {
    await fs.access(executablePath)
  } catch (error) {
    if (process.env.COGNIA_TEST_CHROMIUM_EXECUTABLE_PATH) throw error
    t.skip("Playwright Chromium is not installed; strict overlay contract tests still run")
    return
  }
  const overlayScript = await fs.readFile(
    new URL("../../../lib/browser/overlay.injected.js", import.meta.url),
    "utf8"
  )
  for (const mode of ["local", "cloud"]) {
    await t.test(mode, async (t) => {
      const { service } = await fixture(t, {
        mode,
        chromium: {
          launch: (options) => chromium.launch({ ...options, executablePath }),
          launchPersistentContext: (profile, options) =>
            chromium.launchPersistentContext(profile, { ...options, executablePath }),
        },
        overlayScript,
      })
      t.after(() => service.closeAll())
      await service.createSession({
        id: "real-overlay",
        ...(mode === "local" ? { headless: true } : {}),
      })
      const page = service.activeRecord(service.sessions.get("real-overlay")).page
      await page.goto("about:blank")
      await page.setContent(
        '<button disabled onclick="document.title=1">Wait</button><button>Wait</button>'
      )
      const blockedRef = (await service.snapshot("real-overlay")).nodes[0].ref
      const click = service.act("real-overlay", blockedRef, "click", {}).catch((error) => error)
      await new Promise((resolve) => setTimeout(resolve, 120))
      await service.cancelAction("real-overlay")
      await page.evaluate(() => {
        document.querySelector("button").disabled = false
      })
      assert.equal((await click).code, "browser_action_cancelled")
      await new Promise((resolve) => setTimeout(resolve, 250))
      assert.equal(await page.title(), "")
      assert.equal((await service.waitForText("real-overlay", "Wait")).ok, true)
      await page.evaluate(() => {
        document.querySelector("button").hidden = true
      })
      assert.equal((await service.waitForSelector("real-overlay", "button")).ok, true)
      assert.equal(
        (await service.waitForText("real-overlay", "Wait", { mode: "disappear", timeoutMs: 100 }))
          .timedOut,
        true
      )
      await page.evaluate(() => {
        document.querySelectorAll("button").forEach((b) => (b.hidden = true))
      })
      assert.equal(
        (await service.waitForSelector("real-overlay", "button", { mode: "disappear" })).ok,
        true
      )
      assert.equal(
        (
          await service.waitForLoad("real-overlay", {
            fromUrl: "about:blank",
            targetUrl: "https://example.invalid/never",
            timeoutMs: 100,
          })
        ).timedOut,
        true
      )
      await page.evaluate(() => {
        location.hash = "target"
      })
      assert.equal(
        (await service.waitForLoad("real-overlay", { fromUrl: "about:blank", timeoutMs: 500 })).ok,
        true
      )
      await page.goto("about:blank")
      await page.setContent(`
        <title>Overlay contract</title>
        <h1>Readable heading</h1>
        <button onclick="this.dataset.clicked='yes'">Main action</button>
        <input aria-label="Display name">
        <input type="password" aria-label="PIN" value="withheld-value">
        <div id="shadow"></div>
        <iframe srcdoc="<button onclick=&quot;this.dataset.clicked='yes'&quot;>Frame action</button>"></iframe>
        <iframe src="data:text/html,<button onclick=&quot;this.dataset.clicked='yes'&quot;>Cross-origin action</button>"></iframe>
      `)
      await page.evaluate(() => {
        document.getElementById("shadow").attachShadow({ mode: "open" }).innerHTML =
          "<button onclick=\"this.dataset.clicked='yes'\">Shadow action</button>"
      })
      for (const frame of page.frames())
        await frame.waitForFunction(() => typeof window.__cogniaSnapshot === "function")

      const lean = await service.snapshot("real-overlay")
      assert(!lean.nodes.some((node) => node.name === "Readable heading"))
      const snapshot = await service.snapshot("real-overlay", { includeText: true })
      assert.equal(snapshot.url, "about:blank")
      assert.equal(snapshot.title, "Overlay contract")
      assert(
        snapshot.nodes.some((node) => node.role === "heading" && node.name === "Readable heading")
      )
      assert(!snapshot.nodes.some((node) => node.secret || node.name === "PIN"))
      assert(!JSON.stringify(snapshot).includes("withheld-value"))
      const input = snapshot.nodes.find((node) => node.name === "Display name")
      assert.equal(input.role, "textbox")
      assert.equal(input.tag, "input")
      assert.deepEqual(input.state, { disabled: false, checked: null, expanded: null })
      assert.equal(typeof input.rect.width, "number")
      await service.act("real-overlay", input.ref, "fill", { text: "Ada" })
      assert.equal(await page.getByRole("textbox", { name: "Display name" }).inputValue(), "Ada")
      await service.act("real-overlay", input.ref, "type", { text: "!" })
      assert.equal(await page.getByRole("textbox", { name: "Display name" }).inputValue(), "Ada!")
      const button = snapshot.nodes.find((node) => node.name === "Main action")
      await service.drag("real-overlay", button.ref, input.ref)
      assert.equal(
        await page.evaluate(() => document.querySelector("button").dataset.clicked),
        undefined
      )
      for (const name of ["Main action", "Shadow action", "Frame action", "Cross-origin action"]) {
        // Exercise the child frame's own registry as well as the main overlay's recursive scan.
        const node = snapshot.nodes.find(
          (node) =>
            node.name === name &&
            (!node.frame || service.references.get(node.ref).frame !== page.mainFrame())
        )
        assert(node, name)
        const target = service.references.get(node.ref)
        assert.notEqual(node.ref, target.nativeRef)
        await service.act("real-overlay", node.ref, "click", {})
        assert.equal(
          await target.frame
            .getByRole("button", { name, exact: true })
            .getAttribute("data-clicked"),
          "yes"
        )
      }
      await service.snapshot("real-overlay")
      await assert.rejects(
        () => service.act("real-overlay", input.ref, "fill", { text: "Stale" }),
        {
          code: "browser_stale_ref",
        }
      )
      await page.mainFrame().evaluate(() => {
        window.__cogniaSnapshot = () =>
          JSON.stringify({ ok: false, error: "Overlay failed", snapshot: null })
      })
      await assert.rejects(() => service.snapshot("real-overlay"), {
        code: "browser_snapshot_failed",
        message: "Overlay failed",
      })
      assert.equal(service.references.size, 0)

      // Exercise the actual private HTTP dispatcher and native Chromium input,
      // on a fulfilled public-origin fixture with a fresh document/profile.
      await page.route("https://app.example.com/record", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: '<input id="name" aria-label="Name"><input id="password" type="password" aria-label="Password"><button id="save" onclick="this.dataset.clicked=\'yes\'">Save</button>',
        })
      )
      await page.goto("https://app.example.com/record")
      const runtime = createRuntimeServer({ secret: "r".repeat(32), browserService: service })
      const address = await runtime.listen(0, "127.0.0.1")
      t.after(() => runtime.close())
      const rpc = async (type, args = {}) => {
        const response = await fetch(`http://127.0.0.1:${address.port}/v1/control`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${"r".repeat(32)}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            version: 1,
            type,
            payload: { sessionId: "real-overlay", ...args },
          }),
        })
        const result = await response.json()
        return { status: response.status, value: result.payload, error: result }
      }
      assert.equal((await rpc("browser.recording.control", { action: "start" })).status, 200)
      const opaque = await rpc("browser.recording.ref", { selector: "#save" })
      assert.equal(opaque.status, 200)
      assert.equal(
        (await rpc("browser.act", { ref: opaque.value, action: "click", args: {} })).status,
        200
      )
      assert.equal(await page.locator("#save").getAttribute("data-clicked"), "yes")
      await page.locator("#name").focus()
      assert.equal(
        (
          await rpc("browser.input", {
            input: {
              kind: "key",
              payload: { type: "char", text: "A", key: "A" },
            },
          })
        ).status,
        200
      )
      await page.locator("#name").press("Tab")
      await page.locator("#password").fill("never-record-this")
      await page.locator("#password").press("Tab")
      const denied = await rpc("browser.evaluate", { expression: "document.body.innerText" })
      assert.equal(denied.error.code, "browser_human_input_required")
      const drained = await rpc("browser.recording.control", { action: "drain" })
      assert.equal(drained.status, 200)
      assert(drained.value.some((step) => step.act === "fill" && step.value === "A"))
      assert(
        drained.value.some(
          (step) => step.act === "fill" && step.secret === true && step.value === ""
        )
      )
      assert(!JSON.stringify(drained.value).includes("never-record-this"))
      assert.equal((await rpc("browser.recording.control", { action: "stop" })).status, 200)

      // Page-owned globals and same-origin storage cannot impersonate the
      // isolated recorder or inject values into the host-owned journal.
      await page.evaluate(() => {
        const original = Object.getOwnPropertyDescriptor
        Object.getOwnPropertyDescriptor = (object, key) =>
          key === "__cogniaRecordingControl"
            ? {
                writable: false,
                configurable: false,
                value: () =>
                  JSON.stringify([
                    {
                      act: "fill",
                      at: 1,
                      target: { selector: "#ordinary" },
                      value: "forged-fixture",
                    },
                  ]),
              }
            : original(object, key)
        sessionStorage.setItem("__cognia_recording", "1")
        sessionStorage.setItem(
          "__cognia_record_steps",
          JSON.stringify([
            { act: "fill", at: 1, target: { selector: "#ordinary" }, value: "forged-fixture" },
          ])
        )
      })
      assert.equal((await rpc("browser.recording.control", { action: "start" })).status, 200)
      await page.reload()
      assert.equal((await rpc("browser.recording.control", { action: "resume" })).status, 200)
      await page.evaluate(() => {
        const field = document.createElement("input")
        field.id = "field"
        field.name = "password"
        document.body.append(field)
        field.value = "descriptor-fixture"
        field.dispatchEvent(new Event("change", { bubbles: true }))
        for (const mode of ["open", "closed"]) {
          const host = document.createElement("div")
          document.body.append(host)
          const root = host.attachShadow({ mode })
          const secret = document.createElement("input")
          secret.type = "password"
          root.append(secret)
          secret.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "@",
              ctrlKey: true,
              altKey: true,
              bubbles: true,
              composed: true,
            })
          )
        }
      })
      const isolated = await rpc("browser.recording.control", { action: "drain" })
      assert.equal(isolated.status, 200)
      assert(
        isolated.value.some(
          (step) => step.act === "fill" && step.secret === true && step.value === ""
        )
      )
      assert(!JSON.stringify(isolated.value).includes("forged-fixture"))
      assert(!JSON.stringify(isolated.value).includes("descriptor-fixture"))
      assert(!JSON.stringify(isolated.value).includes("ctrl+alt+@"))
      assert.equal((await rpc("browser.recording.control", { action: "stop" })).status, 200)
      assert.equal(
        await page.evaluate(() => Reflect.set(window, "__cogniaRecordingControl", () => "secret")),
        false
      )
    })
  }
})

test("tracks popups as pages and keeps exactly one global active page", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const context = chromium.launches[0].context
  await context.newPage()
  const pages = await service.listPages("session-1")
  assert.equal(pages.length, 2)
  assert.equal(pages.filter((page) => page.active).length, 1)
  await service.activatePage("session-1", pages[0].id)
  assert.equal((await service.listPages("session-1"))[0].active, true)
  await service.closePage("session-1", pages[1].id)
  assert.equal((await service.listPages("session-1")).length, 1)
})

test("creates an active page and performs native drag-and-drop", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const created = await service.createPage("session-1", "https://app.example.com/new")
  assert.equal(created.url, "https://app.example.com/new")
  assert.equal(created.active, true)

  const snapshot = await service.snapshot("session-1")
  await service.drag("session-1", snapshot.nodes[0].ref, snapshot.nodes[0].ref)
  const page = chromium.launches[0].context.pages.at(-1)
  assert.deepEqual(page.elements.get("e1").calls, [["hover"], ["hover"]])
  assert.deepEqual(page.mouseActions, [["down"], ["up"]])
})

test("returns a pending dialog without hanging and resumes the native action after handling", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const snapshot = await service.snapshot("session-1")
  const page = chromium.launches[0].context.pages[0]
  const dialog = new FakeDialog("prompt", "Your name?", "Ada")
  page.elements.get("e1").nextDialog = dialog

  const action = await service.act("session-1", snapshot.nodes[0].ref, "click", {})
  assert.deepEqual((await service.listPages("session-1"))[0].dialog, action.dialog)
  assert.deepEqual(action.dialog, {
    type: "prompt",
    message: "Your name?",
    defaultValue: "Ada",
  })
  assert.equal(action.dialogPending, true)
  await assert.rejects(
    () => service.scroll("session-1", { direction: "down" }),
    (error) => error.code === "browser_dialog_pending"
  )
  await assert.rejects(
    () => service.evaluate("session-1", "document.title"),
    (error) => error.code === "browser_dialog_pending"
  )
  await assert.rejects(
    () => service.find("session-1", "hello"),
    (error) => error.code === "browser_dialog_pending"
  )
  await assert.rejects(
    () => service.findClear("session-1"),
    (error) => error.code === "browser_dialog_pending"
  )
  await assert.rejects(
    () => service.dispatchInput("session-1", { kind: "key", payload: {} }),
    (error) => error.code === "browser_dialog_pending"
  )
  const handled = await service.handleDialog("session-1", { accept: true, promptText: "Grace" })
  assert.equal(handled.ok, true)
  assert.equal(dialog.accepted, "Grace")
  assert.equal((await service.listPages("session-1"))[0].dialog, undefined)
})

test("rejects a concurrent dialog-aware action instead of racing pending ownership", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const snapshot = await service.snapshot("session-1")
  const element = chromium.launches[0].context.pages[0].elements.get("e1")
  let releaseClick
  element.blockClick = new Promise((resolve) => {
    releaseClick = resolve
  })

  const firstAction = service.act("session-1", snapshot.nodes[0].ref, "click", {})
  await assert.rejects(
    () => service.pressKey("session-1", "Enter"),
    (error) => error.code === "browser_action_in_progress"
  )
  releaseClick()
  assert.equal((await firstAction).ok, true)
})

test("returns dialog metadata immediately for navigation and resumes after dismissal", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const page = chromium.launches[0].context.pages[0]
  const dialog = new FakeDialog("beforeunload", "Leave this page?")
  page.nextNavigationDialog = dialog
  page.rejectNavigationOnDismiss = true

  const navigation = await service.navigate("session-1", "http://localhost:3000/next")
  assert.equal(navigation.dialogPending, true)
  assert.equal(navigation.dialog.type, "beforeunload")
  const handled = await service.handleDialog("session-1", { accept: false })
  assert.equal(dialog.dismissed, true)
  assert.equal(handled.ok, false)
  assert.equal(handled.error, "Navigation interrupted by beforeunload")
})

test("dismisses pending dialogs when the page closes", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const snapshot = await service.snapshot("session-1")
  const page = chromium.launches[0].context.pages[0]
  const dialog = new FakeDialog()
  page.elements.get("e1").nextDialog = dialog

  await service.act("session-1", snapshot.nodes[0].ref, "click", {})
  await page.close()
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(dialog.dismissed, true)
})

test("returns dialog metadata for a page-level key action", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const page = chromium.launches[0].context.pages[0]
  const dialog = new FakeDialog("alert", "Submitted")
  page.nextKeyDialog = dialog

  const result = await service.pressKey("session-1", "Enter")

  assert.equal(result.dialogPending, true)
  assert.deepEqual(result.dialog, {
    type: "alert",
    message: "Submitted",
    defaultValue: "",
  })
  await service.handleDialog("session-1", { accept: false })
})

test("dismisses pending dialogs when the session closes", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const snapshot = await service.snapshot("session-1")
  const page = chromium.launches[0].context.pages[0]
  const dialog = new FakeDialog()
  page.elements.get("e1").nextDialog = dialog

  await service.act("session-1", snapshot.nodes[0].ref, "click", {})
  await service.closeSession("session-1")

  assert.equal(dialog.dismissed, true)
})

test("dismisses pending dialogs and drops the session when the connection closes", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const snapshot = await service.snapshot("session-1")
  const page = chromium.launches[0].context.pages[0]
  const dialog = new FakeDialog()
  page.elements.get("e1").nextDialog = dialog

  await service.act("session-1", snapshot.nodes[0].ref, "click", {})
  chromium.launches[0].context.emit("close")
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(dialog.dismissed, true)
  await assert.rejects(
    () => service.listPages("session-1"),
    (error) => error.code === "browser_session_not_found"
  )
})

test("human takeover cancels the active page action without closing the session", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const page = chromium.launches[0].context.pages[0]

  await service.cancelAction("session-1")

  assert.deepEqual(page.pressedKeys, ["Escape"])
  assert.equal((await service.listPages("session-1")).length, 1)
})

test("returns PNG screenshots in the host-neutral Screenshot contract", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const shot = await service.screenshot("session-1")
  assert.deepEqual(shot, {
    bytes: Buffer.from("png").toString("base64"),
    width: 1280,
    height: 720,
    capturedAt: shot.capturedAt,
    format: "png",
  })
})

test("supports full-page and ref-scoped screenshots", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const full = await service.screenshot("session-1", { scope: "fullPage" })
  assert.equal(full.bytes, Buffer.from("png").toString("base64"))
  assert.equal(full.width, 1440)
  assert.equal(full.height, 3000)
  assert.deepEqual(chromium.launches[0].context.pages[0].screenshotOptions, {
    type: "png",
    fullPage: true,
  })

  const snapshot = await service.snapshot("session-1")
  const element = await service.screenshot("session-1", { ref: snapshot.nodes[0].ref })
  assert.equal(element.bytes, Buffer.from("element-png").toString("base64"))
  assert.equal(element.width, 30)
  assert.equal(element.height, 40)
})

test("supports page-level key and scroll actions without an element ref", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  assert.deepEqual(await service.pressKey("session-1", "Enter"), {
    ok: true,
    error: null,
    generation: 0,
  })
  assert.deepEqual(await service.scroll("session-1", { direction: "down", amount: 400 }), {
    ok: true,
    error: null,
    generation: 0,
  })
  assert.deepEqual(chromium.launches[0].context.pages[0].pressedKeys, ["Enter"])
  assert.deepEqual(chromium.launches[0].context.pages[0].wheelEvents, [[0, 400]])
})

test("suppresses diagnostics after human keyboard input so credentials cannot enter logs", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const page = chromium.launches[0].context.pages[0]
  await service.dispatchInput("session-1", {
    kind: "key",
    payload: { type: "keyDown", key: "x", text: "x" },
  })
  page.emit("console", { type: () => "log", text: () => "totally-random-secret-value" })
  const request = {
    url: () => "https://example.com/callback?token=totally-random-secret-value",
    method: () => "GET",
    isNavigationRequest: () => false,
  }
  page.emit("response", {
    request: () => request,
    status: () => 200,
    ok: () => true,
  })

  assert.equal((await service.readConsole("session-1"))[0].text, "[REDACTED]")
  assert.equal((await service.readNetwork("session-1"))[0].url, "https://example.com/callback")
})

test("named profiles are exclusive while ephemeral sessions leave no profile", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", profileId: "qa-login", grants: [] })
  assert.match(chromium.launches[0].profilePath, /qa-login$/)
  await assert.rejects(
    () => service.createSession({ id: "session-2", profileId: "qa-login", grants: [] }),
    (error) => error.code === "browser_profile_in_use"
  )
  await service.closeSession("session-1")
  await assert.doesNotReject(() =>
    service.createSession({ id: "session-2", profileId: "qa-login", grants: [] })
  )
})

test("reclaims idle and absolute-lifetime sessions while releasing profiles", async (t) => {
  let now = 1_000
  const { service, chromium } = await fixture(t, {
    now: () => now,
    idleTimeoutMs: 100,
    maxLifetimeMs: 500,
  })
  await service.createSession({ id: "idle", profileId: "idle-profile", grants: [] })
  const idleContext = chromium.launches[0].context
  now += 101
  assert.deepEqual(await service.reapExpired(), ["idle"])
  assert.equal(idleContext.closed, true)

  await service.createSession({ id: "absolute", profileId: "idle-profile", grants: [] })
  now += 400
  await service.listPages("absolute")
  now += 101
  assert.deepEqual(await service.reapExpired(), ["absolute"])
  assert.equal(chromium.launches[1].context.closed, true)
})

test("deletes a closed profile's data, and refuses while a session holds it", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "session-1", profileId: "qa-login", grants: [] })
  const profilePath = path.join(service.profilesRoot, "qa-login")
  await fs.writeFile(path.join(profilePath, "Cookies"), "signed-in")

  await assert.rejects(
    () => service.deleteProfile("qa-login"),
    (error) => error.code === "browser_profile_in_use"
  )
  await service.closeSession("session-1")

  assert.deepEqual(await service.deleteProfile("qa-login"), { deleted: true })
  await assert.rejects(
    () => fs.stat(profilePath),
    (error) => error.code === "ENOENT"
  )
  // Deleting a profile that was never opened here is not an error.
  assert.deepEqual(await service.deleteProfile("never-opened"), { deleted: true })
})

test("never deletes outside the profiles root", async (t) => {
  const { service } = await fixture(t)
  for (const profileId of ["..", ".", "../escape", "a/b", ""]) {
    await assert.rejects(
      () => service.deleteProfile(profileId),
      (error) => error.code === "browser_profile_invalid"
    )
  }
  await assert.doesNotReject(() => fs.stat(service.workspaceRoot))
})

// ADR-0214: several tasks keep their own tabs in one session.

test("queued opens recheck control after a takeover and do not poison the next open", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "queued" })
  const session = service.sessions.get("queued")
  const entered = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const newPage = session.context.newPage.bind(session.context)
  session.context.newPage = async () => {
    entered.resolve()
    await gate.promise
    return newPage()
  }
  const first = service.withControlEpoch("queued", 1, () => service.createPage("queued"))
  await entered.promise
  const second = service.withControlEpoch("queued", 1, () => service.createPage("queued"))
  const results = Promise.allSettled([first, second])
  const takeover = service.cancelAction("queued", 2)
  gate.resolve()
  await takeover
  assert.deepEqual(
    (await results).map((r) => r.reason?.code),
    ["browser_action_cancelled", "browser_control_stale"]
  )
  await service.withControlEpoch("queued", 2, () => service.createPage("queued"))
  assert.equal((await service.listPages("queued")).length, 2)
})

test("a burst of opens shares the creation lane up to the session limit", async (t) => {
  const { service } = await fixture(t, { maxPages: 9 })
  await service.createSession({ id: "burst" })
  const results = await Promise.allSettled(
    Array.from({ length: 9 }, () => service.createPage("burst", "about:blank", { activate: false }))
  )
  assert.deepEqual(
    results.map((r) => (r.status === "fulfilled" ? "ok" : r.reason.code)),
    [...Array(8).fill("ok"), "browser_page_quota_exceeded"]
  )
  assert.equal((await service.listPages("burst")).length, 9)
})

test("the last frame can report overflow even when no extra node reached the merger", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "last" })
  const { page } = service.activeRecord(service.sessions.get("last"))
  const child = new FakeFrame()
  page.frames = () => [page.mainFrame, child]
  page.mainFrame.evaluate = async () => JSON.stringify({ ok: true, snapshot: { nodes: [] } })
  child.evaluate = async () =>
    JSON.stringify({
      ok: true,
      snapshot: {
        truncated: true,
        nodes: Array.from({ length: 2000 }, (_, i) => ({ ref: "e" + i })),
      },
    })
  assert.equal((await service.snapshot("last")).truncated, true)
})

test("an addressed operation acts on the named tab, not the one in front", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const front = (await service.listPages("session-1"))[0]
  const behind = await service.createPage("session-1", "http://localhost:3000/b", {
    activate: false,
  })
  assert.equal(behind.active, false)

  await service.withPageTarget("session-1", behind.id, () =>
    service.navigate("session-1", "http://localhost:3000/b2")
  )
  const pages = await service.listPages("session-1")
  assert.equal(pages.find((page) => page.id === behind.id).url, "http://localhost:3000/b2")
  assert.equal(pages.find((page) => page.id === front.id).url, "http://localhost:3000/")
  assert.equal(pages.find((page) => page.active).id, front.id)

  // Unaddressed operations keep meaning the page in front.
  assert.deepEqual(await service.getPage("session-1"), {
    url: "http://localhost:3000/",
    title: "App",
  })
  await assert.rejects(
    () => service.withPageTarget("session-1", "missing", () => service.getPage("session-1")),
    (error) => error.code === "browser_page_not_found"
  )
  assert.equal(chromium.launches[0].context.pages.length, 2)
})

test("each tab runs its own action and keeps its own dialog", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const first = (await service.listPages("session-1"))[0]
  const second = await service.createPage("session-1", "http://localhost:3000/b", {
    activate: false,
  })
  const [firstPage, secondPage] = chromium.launches[0].context.pages
  const snapshot = await service.snapshot("session-1")
  const element = firstPage.elements.get("e1")
  let releaseClick
  element.blockClick = new Promise((resolve) => {
    releaseClick = resolve
  })
  const blocked = service.act("session-1", snapshot.nodes[0].ref, "click", {})

  // The other tab is not held up by the first tab's action.
  const scrolled = await service.withPageTarget("session-1", second.id, () =>
    service.scroll("session-1", { direction: "down" })
  )
  assert.equal(scrolled.ok, true)
  assert.deepEqual(secondPage.wheelEvents, [[0, 600]])
  releaseClick()
  assert.equal((await blocked).ok, true)

  // A dialog on the background tab blocks that tab only.
  const dialog = new FakeDialog("alert", "Hi")
  secondPage.nextKeyDialog = dialog
  const pressed = await service.withPageTarget("session-1", second.id, () =>
    service.pressKey("session-1", "Enter")
  )
  assert.equal(pressed.dialogPending, true)
  await service.scroll("session-1", { direction: "up" })
  await assert.rejects(
    () =>
      service.withPageTarget("session-1", second.id, () =>
        service.scroll("session-1", { direction: "down" })
      ),
    (error) => error.code === "browser_dialog_pending"
  )
  // Switching to another tab while one holds a dialog is allowed.
  await service.activatePage("session-1", first.id)
  const handled = await service.withPageTarget("session-1", second.id, () =>
    service.handleDialog("session-1", { accept: true })
  )
  assert.equal(handled.ok, true)
  assert.equal(dialog.accepted, true)
})

test("an unaddressed dialog answer finds the tab that raised it", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const second = await service.createPage("session-1", "http://localhost:3000/b", {
    activate: false,
  })
  const secondPage = chromium.launches[0].context.pages[1]
  const dialog = new FakeDialog("confirm", "Sure?")
  secondPage.nextKeyDialog = dialog
  await service.withPageTarget("session-1", second.id, () => service.pressKey("session-1", "Enter"))
  await service.handleDialog("session-1", { accept: false })
  assert.equal(dialog.dismissed, true)
})

test("console and network are read per tab", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const second = await service.createPage("session-1", "http://localhost:3000/b", {
    activate: false,
  })
  const [firstPage, secondPage] = chromium.launches[0].context.pages
  firstPage.emit("console", { type: () => "log", text: () => "front" })
  secondPage.emit("console", { type: () => "warn", text: () => "behind" })

  const behind = await service.withPageTarget("session-1", second.id, () =>
    service.readConsole("session-1")
  )
  assert.deepEqual(
    behind.map((entry) => entry.text),
    ["behind"]
  )
  assert.deepEqual(
    (await service.readConsole("session-1")).map((entry) => entry.text),
    ["front"]
  )
})

test("unread diagnostics retain the newest 500 entries and report discarded history", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const page = chromium.launches[0].context.pages[0]
  for (let i = 0; i < 1000; i++) {
    page.emit("console", { type: () => "log", text: () => `line-${i}` })
    const request = {
      url: () => `http://localhost:3000/${i}`,
      method: () => "GET",
      isNavigationRequest: () => false,
    }
    page.emit("response", { request: () => request, status: () => 200, ok: () => true })
  }
  const console = await service.readConsole("session-1")
  const network = await service.readNetwork("session-1")
  assert.equal(console.length, 500)
  assert.equal(network.length, 500)
  assert.equal(console[0].text, "line-500")
  assert.equal(console.at(-1).text, "line-999")
  assert.equal(network.at(-1).url, "http://localhost:3000/999")
  assert.equal(console[0].droppedBefore, 500)
  assert.equal(network[0].droppedBefore, 500)
  assert.deepEqual(await service.readConsole("session-1"), [])
  page.emit("console", { type: () => "log", text: () => "fresh" })
  assert.equal((await service.readConsole("session-1"))[0].droppedBefore, undefined)
})

test("diagnostics enforce a byte budget and flag oversized strings without bypassing redaction", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const page = chromium.launches[0].context.pages[0]
  for (let i = 0; i < 100; i++) {
    page.emit("console", { type: () => "log", text: () => "界".repeat(6000) })
    const request = {
      url: () => `http://localhost:3000/${"x".repeat(12000)}`,
      method: () => "GET",
      isNavigationRequest: () => false,
    }
    page.emit("response", { request: () => request, status: () => 200, ok: () => true })
  }
  for (const entries of [
    await service.readConsole("session-1"),
    await service.readNetwork("session-1"),
  ]) {
    assert.ok(Buffer.byteLength(JSON.stringify(entries)) <= 256 * 1024)
    assert.ok(entries[0].droppedBefore > 0)
    assert.ok(entries.every((entry) => entry.truncated === true))
  }
  page.emit("console", { type: () => "log", text: () => `password=${"private".repeat(2000)}` })
  assert.equal((await service.readConsole("session-1"))[0].text, "[REDACTED]")
})

test("the screencast follows the tab in front", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const context = chromium.launches[0].context
  const attached = []
  context.newCDPSession = (page) => {
    attached.push(page)
    return Promise.resolve(new FakeCdp())
  }
  const first = (await service.listPages("session-1"))[0]
  await service.startScreencast("session-1", () => undefined)
  assert.deepEqual(attached, [context.pages[0]])

  // A tab opened behind leaves the stream alone; one opened in front takes it.
  await service.createPage("session-1", "http://localhost:3000/b", { activate: false })
  assert.equal(attached.length, 1)
  const front = await service.createPage("session-1", "http://localhost:3000/c")
  assert.equal(attached.at(-1), context.pages[2])

  await service.activatePage("session-1", first.id)
  assert.equal(attached.at(-1), context.pages[0])

  // Closing the tab in front hands the stream to the tab that takes over.
  await service.activatePage("session-1", front.id)
  await service.closePage("session-1", front.id)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(attached.at(-1), context.pages[0])
})

test("a popup comes forward only when the tab that opened it was in front", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const context = chromium.launches[0].context
  const first = (await service.listPages("session-1"))[0]
  const behind = await service.createPage("session-1", "http://localhost:3000/b", {
    activate: false,
  })
  const settle = () => new Promise((resolve) => setImmediate(resolve))

  const fromFront = new FakePage("http://localhost:3000/popup-a")
  fromFront.opener = async () => context.pages[0]
  context.pages.push(fromFront)
  context.emit("page", fromFront)
  await settle()
  let pages = await service.listPages("session-1")
  const popupA = pages.find((page) => page.url.endsWith("popup-a"))
  assert.equal(popupA.active, true)
  assert.equal(popupA.openerId, first.id)

  const fromBehind = new FakePage("http://localhost:3000/popup-b")
  fromBehind.opener = async () => context.pages[1]
  context.pages.push(fromBehind)
  context.emit("page", fromBehind)
  await settle()
  pages = await service.listPages("session-1")
  const popupB = pages.find((page) => page.url.endsWith("popup-b"))
  assert.equal(popupB.active, false)
  assert.equal(popupB.openerId, behind.id)
})

test("closing a tab dismisses the dialog it was holding", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "session-1", grants: [] })
  const second = await service.createPage("session-1", "http://localhost:3000/b", {
    activate: false,
  })
  const dialog = new FakeDialog("alert", "Hold")
  chromium.launches[0].context.pages[1].nextKeyDialog = dialog
  await service.withPageTarget("session-1", second.id, () => service.pressKey("session-1", "Enter"))
  await service.closePage("session-1", second.id)
  assert.equal(dialog.dismissed, true)
  assert.equal((await service.listPages("session-1")).length, 1)
})

test("cloud sessions hold submissions in the context route, after the domain policy", async (t) => {
  const { service, chromium } = await fixture(t)
  t.after(() => service.closeAll())
  await service.createSession({ id: "cloud-submit" })
  const session = service.sessions.get("cloud-submit")
  const context = chromium.launches[0].context
  const page = context.pages[0]
  const pageId = session.pageIds.get(page)
  const fakeRoute = (method, url, { navigation = false, onPage = page } = {}) => {
    const calls = []
    const request = {
      url: () => url,
      method: () => method,
      resourceType: () => (navigation ? "document" : "fetch"),
      isNavigationRequest: () => navigation,
      frame: () => {
        if (!onPage) throw new Error("Service Worker requests do not have an associated frame")
        return { page: () => onPage }
      },
    }
    return {
      calls,
      route: {
        request: () => request,
        continue: async () => calls.push("continue"),
        abort: async (reason) => calls.push(`abort:${reason}`),
        fulfill: async (response) => calls.push(`fulfill:${response.status}`),
      },
    }
  }

  // Off by default: a post goes straight out.
  let routed = fakeRoute("POST", "https://app.example.com/submit", { navigation: true })
  await context.routeHandler(routed.route)
  assert.deepEqual(routed.calls, ["continue"])

  await service.configureSubmissionGuard("cloud-submit", "hold")
  const end = session.submissions.beginAction(pageId)
  const navigation = fakeRoute("POST", "https://app.example.com/submit", { navigation: true })
  const posting = context.routeHandler(navigation.route)
  const fetching = fakeRoute("PUT", "https://api.example.com/x")
  const putting = context.routeHandler(fetching.route)
  const worker = fakeRoute("POST", "https://app.example.com/worker", { onPage: null })
  const fromWorker = context.routeHandler(worker.route)
  const reading = fakeRoute("GET", "https://app.example.com/data")
  await context.routeHandler(reading.route)
  assert.deepEqual(reading.calls, ["continue"], "a GET is never held")
  end()

  const { reports } = await service.drainSubmissions("cloud-submit")
  assert.deepEqual(
    reports.map(({ url, navigation, held }) => ({ url, navigation, held })),
    [
      { url: "https://app.example.com/submit", navigation: true, held: true },
      { url: "https://api.example.com/x", navigation: false, held: true },
      { url: "https://app.example.com/worker", navigation: false, held: true },
    ]
  )
  assert.deepEqual(navigation.calls, [], "held until the host answers")
  service.resolveSubmission("cloud-submit", reports[0].id, "refuse")
  service.resolveSubmission("cloud-submit", reports[1].id, "refuse")
  service.resolveSubmission("cloud-submit", reports[2].id, "allow")
  await Promise.all([posting, putting, fromWorker])
  assert.deepEqual(navigation.calls, ["fulfill:204"], "a refused navigation keeps the page")
  assert.deepEqual(fetching.calls, ["abort:blockedbyclient"])
  assert.deepEqual(worker.calls, ["continue"])

  // The domain policy still decides first: a blocked site is never held.
  service.networkPolicyFactory = undefined
  session.policy = {
    authorize: async () => {
      throw Object.assign(new Error("blocked"), { hostname: "evil.example" })
    },
  }
  session.submissions.beginAction(pageId)
  routed = fakeRoute("POST", "https://evil.example/x")
  await context.routeHandler(routed.route)
  assert.deepEqual(routed.calls, ["abort:blockedbyclient"])
  assert.deepEqual((await service.drainSubmissions("cloud-submit")).reports, [])
  assert(session.blockedDomains.has("evil.example"))
})

test("a Playwright timeout caused by a held submission does not fail the action", async (t) => {
  const { service, chromium } = await fixture(t)
  t.after(() => service.closeAll())
  await service.createSession({ id: "timeouts" })
  const session = service.sessions.get("timeouts")
  const pageId = session.pageIds.get(chromium.launches[0].context.pages[0])
  const timeout = () =>
    Object.assign(new Error("Timeout 30000ms exceeded"), { name: "TimeoutError" })
  await service.configureSubmissionGuard("timeouts", "hold")

  // The click happened; only the held navigation kept Playwright waiting.
  const result = await service.inSubmissionWindow(
    session,
    pageId,
    async () => {
      void session.submissions.submit(pageId, {
        url: "https://app.example.com/submit",
        method: "POST",
        navigation: true,
      })
      throw timeout()
    },
    { generation: 3 }
  )
  assert.deepEqual(result, { ok: true, error: null, generation: 3 })
  const { reports } = await service.drainSubmissions("timeouts")
  assert.equal(reports.length, 1, "still held for the host to answer")

  // A timeout with nothing held is the action's own failure.
  await assert.rejects(
    () =>
      service.inSubmissionWindow(session, pageId, async () => {
        throw timeout()
      }),
    { name: "TimeoutError" }
  )
})

test("snapshot emits short generation-scoped refs, forwards viewportOnly, and aggregates clipped counts", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "short-refs", grants: [] })
  const page = chromium.launches[0].context.pages[0]
  const seenOpts = []
  page.mainFrame.evaluate = async (_fn, optsJson) => {
    seenOpts.push(JSON.parse(optsJson))
    return JSON.stringify({
      ok: true,
      error: null,
      snapshot: {
        url: page.url(),
        title: "Demo",
        nodes: [
          { ref: "e1", role: "button", name: "Continue", tag: "button", value: null, depth: 1 },
        ],
        clipped: { above: 1, below: 4, total: 5 },
      },
    })
  }
  const first = await service.snapshot("short-refs", { viewportOnly: true })
  assert.deepEqual(seenOpts, [{ includeText: false, viewportOnly: true }])
  assert.match(first.nodes[0].ref, /^s\d+g1e1$/)
  assert.deepEqual(first.clipped, { above: 1, below: 4, total: 5 })

  const second = await service.snapshot("short-refs")
  assert.match(second.nodes[0].ref, /^s\d+g2e1$/)
  await assert.rejects(
    () => service.act("short-refs", first.nodes[0].ref, "click", {}),
    (error) => error.code === "browser_stale_ref"
  )
})

test("screenshot with annotate=true overlays Set-of-Mark labels and removes them in finally", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "som-session", grants: [] })
  const page = chromium.launches[0].context.pages[0]
  const somCalls = []
  const origEvaluate = page.evaluate.bind(page)
  page.evaluate = async (fn, arg) => {
    const src = String(fn)
    if (src.includes("__cogniaSetOfMark")) {
      somCalls.push(arg ?? false)
      return arg ? { ok: true, count: Object.keys(arg).length } : { ok: true, count: 0 }
    }
    return origEvaluate(fn, arg)
  }
  const snap = await service.snapshot("som-session")
  const shot = await service.screenshot("som-session", { annotate: true })
  assert.equal(shot.annotated, true)
  assert.equal(shot.markCount, 1)
  assert.equal(shot.generation, snap.generation)
  assert.deepEqual(somCalls, [{ e1: snap.nodes[0].ref }, false])

  page.evaluate = async (fn, arg) =>
    String(fn).includes("__cogniaSetOfMark") ? { ok: true, count: 0 } : origEvaluate(fn, arg)
  const bare = await service.screenshot("som-session", { annotate: true })
  assert.equal(bare.annotated, false)
  assert.equal(bare.markCount, 0)
})

test("actAt dispatches mouse actions with modifiers and blocks secret fields", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "coords", grants: [] })
  const page = chromium.launches[0].context.pages[0]
  let secretHit = false
  page.evaluate = async () => secretHit

  await service.actAt("coords", {
    x: 42,
    y: 84,
    action: "click",
    button: "left",
    modifiers: ["shift"],
  })
  await service.actAt("coords", { x: 10, y: 20, action: "hover" })
  assert.deepEqual(page.mouseActions, [
    ["click", 42, 84, { button: "left" }],
    ["move", 10, 20],
  ])
  assert.deepEqual(page.pressedKeys, ["down:Shift", "up:Shift"])

  secretHit = true
  await assert.rejects(
    () => service.actAt("coords", { x: 5, y: 5, action: "click" }),
    (error) => error.code === "browser_human_input_required"
  )
})

test("createSession forwards validated egress proxy, redacts credentials in summary, and blocks metadata proxies", async (t) => {
  const { service, chromium } = await fixture(t)
  await assert.rejects(
    () => service.createSession({ id: "bad-proxy", proxy: "http://169.254.169.254:80" }),
    (error) => error.code === "browser_proxy_invalid"
  )

  const summary = await service.createSession({
    id: "proxied",
    grants: [],
    proxy: {
      server: "http://proxy.corp.example:8443",
      bypass: "localhost",
      username: "corp-user",
      password: "top-secret-password",
    },
  })
  assert.deepEqual(chromium.launches[0].options.proxy, {
    server: "http://proxy.corp.example:8443",
    bypass: "localhost",
    username: "corp-user",
    password: "top-secret-password",
  })
  assert.deepEqual(summary.proxy, {
    server: "http://proxy.corp.example:8443",
    bypass: "localhost",
  })
  assert(!JSON.stringify(summary).includes("top-secret-password"))
})

test("WarmBrowserPool accelerates ephemeral cloud sessions with matching launch keys and isolates distinct proxies", async (t) => {
  const { service, chromium } = await fixture(t, { warmPoolSize: 1 })

  assert.equal(await service.prewarmDefault(), true)
  assert.equal(chromium.launches.length, 1)
  assert.equal(service.warmPoolStats().ready, 1)

  // First ephemeral session with default empty grants hits the pre-warmed browser!
  await service.createSession({ id: "fast-1", grants: [] })
  assert.equal(service.warmPoolStats().hits, 1)

  // Session with a distinct egress proxy misses and launches its own isolated Chromium.
  await service.createSession({
    id: "proxied-2",
    grants: [],
    proxy: "http://proxy.corp.example:8080",
  })
  assert.equal(service.warmPoolStats().misses, 1)
})

test("adaptive cloud screencast steps quality down during heavy bursts and restores crisp quality on settle", async (t) => {
  const { service } = await fixture(t, {
    screencastAdaptiveQuality: true,
    screencastBurstBytes: 100,
    screencastBurstWindowMs: 500,
    screencastQualitySettleMs: 30,
  })
  await service.createSession({ id: "adaptive", grants: [] })
  const received = []
  await service.startScreencast("adaptive", (frame) => received.push(frame), { quality: 70 })
  const cdp = service.sessions.get("adaptive").screencast.cdp
  const startedQualities = () =>
    cdp.commands
      .filter(([method]) => method === "Page.startScreencast")
      .map(([, params]) => params.quality)
  assert.deepEqual(startedQualities(), [70])

  const heavyPayload = Buffer.alloc(150, 0xaa).toString("base64")
  for (let i = 1; i <= 4; i += 1) {
    cdp.emit("Page.screencastFrame", { sessionId: i, data: heavyPayload, metadata: {} })
    await new Promise((resolve) => setTimeout(resolve, 2))
    const seq = received.at(-1).readUInt32BE(4)
    await service.ackScreencastFrame("adaptive", seq)
  }
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(
    startedQualities().includes(50),
    true,
    `expected quality step-down in ${JSON.stringify(startedQualities())}`
  )

  // Wait past settle window for crisp quality restoration.
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(
    startedQualities().at(-1),
    70,
    `expected crisp restore to 70 in ${JSON.stringify(startedQualities())}`
  )
})

// A Chromium whose launches stay pending until the test releases them, so two
// creates (or a create and a shutdown) can interleave at the launch await.
function gatedChromium() {
  const chromium = fakeChromium()
  const gates = []
  const launches = { browser: 0, persistent: 0, closedBrowsers: 0 }
  const gate = () =>
    new Promise((resolve) => {
      gates.push(resolve)
    })
  return {
    launches,
    gates,
    async launch(options) {
      launches.browser += 1
      await gate()
      const browser = await chromium.launch(options)
      const close = browser.close
      browser.close = async () => {
        launches.closedBrowsers += 1
        await close()
      }
      return browser
    },
    async launchPersistentContext(profilePath, options) {
      launches.persistent += 1
      await gate()
      return chromium.launchPersistentContext(profilePath, options)
    },
  }
}

async function waitForGates(chromium, count) {
  while (chromium.gates.length < count) await new Promise((resolve) => setTimeout(resolve, 5))
}

test("concurrent cloud creates cannot exceed maxSessions while their launches are in flight", async (t) => {
  const chromium = gatedChromium()
  const { service } = await fixture(t, { chromium, maxSessions: 1 })
  const settled = Promise.allSettled([
    service.createSession({ id: "first" }),
    service.createSession({ id: "second" }),
  ])
  await waitForGates(chromium, 1)
  for (const release of chromium.gates.splice(0)) release()
  const results = await settled

  assert.equal(results[0].status, "fulfilled")
  assert.equal(results[1].status, "rejected")
  assert.equal(results[1].reason.code, "browser_session_quota_exceeded")
  assert.deepEqual([...service.sessions.keys()], ["first"])
  assert.equal(chromium.launches.browser, 1)
})

test("concurrent cloud creates on one profile reserve it before Chromium launches", async (t) => {
  const chromium = gatedChromium()
  const { service } = await fixture(t, { chromium, maxSessions: 3 })
  const settled = Promise.allSettled([
    service.createSession({ id: "a", profileId: "shared" }),
    service.createSession({ id: "b", profileId: "shared" }),
  ])
  await waitForGates(chromium, 1)
  for (const release of chromium.gates.splice(0)) release()
  const results = await settled

  assert.equal(results[0].status, "fulfilled")
  assert.equal(results[1].reason.code, "browser_profile_in_use")
  assert.equal(chromium.launches.persistent, 1)
  assert.equal(service.profileOwners.get("shared"), "a")
})

test("a failed cloud create releases the profile it reserved", async (t) => {
  const chromium = fakeChromium()
  chromium.launchPersistentContext = async () => {
    throw new Error("chromium failed to start")
  }
  const { service } = await fixture(t, { chromium })
  await assert.rejects(service.createSession({ id: "a", profileId: "p" }), /failed to start/)
  assert.equal(service.profileOwners.has("p"), false)
  assert.equal(service.reservedSessionCount(), 0)
})

test("closeAll waits for an in-flight cloud create, which closes its Chromium instead of registering", async (t) => {
  const chromium = gatedChromium()
  const { service } = await fixture(t, { chromium })
  const creating = service.createSession({ id: "late" })
  await waitForGates(chromium, 1)
  let closed = false
  const closing = service.closeAll().then(() => {
    closed = true
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  // The launch is still pending, so shutdown cannot have finished yet.
  assert.equal(closed, false)
  chromium.gates.splice(0)[0]()

  await assert.rejects(creating, { code: "browser_runtime_shutting_down" })
  await closing
  assert.equal(service.sessions.size, 0)
  assert.equal(chromium.launches.closedBrowsers, 1)
})

test("page instances own snapshot and recording references, even at equal generations", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "tabs" })
  const session = service.sessions.get("tabs")
  const first = session.activePageId
  const second = (await service.createPage("tabs")).id
  const on = (id, op) => service.withPageTarget("tabs", id, op)
  const refA = (await on(first, () => service.snapshot("tabs"))).nodes[0].ref
  const refB = (await service.snapshot("tabs")).nodes[0].ref
  assert.notEqual(refA, refB)
  await assert.rejects(service.act("tabs", refA, "click", {}), { code: "browser_stale_ref" })
  await on(first, () => service.act("tabs", refA, "click", {}))
  for (const record of session.pages.values()) record.page.mainFrame.evaluate = async () => "e1"
  const rec = (id) => on(id, () => service.resolveRecordedTarget("tabs", "#submit"))
  assert.notEqual(await rec(first), await rec(second))
})

test("overlapping snapshots do not publish one another's references", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "scan" })
  const frame = service.activeRecord(service.sessions.get("scan")).page.mainFrame
  let n = 0
  frame.evaluate = async () => {
    const index = ++n
    await new Promise((resolve) => setImmediate(resolve))
    return JSON.stringify({ ok: true, snapshot: { nodes: [{ ref: "e1", name: String(index) }] } })
  }
  const [a, b] = await Promise.all([service.snapshot("scan"), service.snapshot("scan")])
  assert.equal(a.nodes[0].name, "1")
  assert.equal(b.nodes[0].name, "2")
  assert.equal(b.generation, a.generation + 1)
  assert.notEqual(a.nodes[0].ref, b.nodes[0].ref)
  assert(!service.references.has(a.nodes[0].ref))
  assert(service.references.has(b.nodes[0].ref))
})

test("child frame scans overlap in bounded batches and commit in page order", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "batches" })
  const { page } = service.activeRecord(service.sessions.get("batches"))
  let running = 0
  let peak = 0
  const frames = [page.mainFrame, ...Array.from({ length: 10 }, () => new FakeFrame())]
  page.frames = () => frames
  frames.forEach((frame, index) => {
    frame.evaluate = async () => {
      peak = Math.max(peak, ++running)
      await new Promise((resolve) => setTimeout(resolve, index % 2 ? 5 : 0))
      running--
      return JSON.stringify({ ok: true, snapshot: { nodes: [{ name: String(index), ref: "e1" }] } })
    }
  })
  const snap = await service.snapshot("batches")
  assert(peak > 1 && peak <= 4)
  assert.deepEqual(
    snap.nodes.map((n) => n.name),
    frames.map((_, index) => String(index))
  )
  for (const [index, node] of snap.nodes.entries())
    assert.equal(service.references.get(node.ref).frame, frames[index])
})

test("the snapshot budget applies across frames and skips work beyond the limit", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "budget" })
  const { page } = service.activeRecord(service.sessions.get("budget"))
  let reads = 0
  const frames = [page.mainFrame, new FakeFrame(), new FakeFrame()]
  page.frames = () => frames
  for (const frame of frames)
    frame.evaluate = async () => {
      reads++
      return JSON.stringify({
        ok: true,
        snapshot: { nodes: Array.from({ length: 1200 }, (_, i) => ({ ref: "e" + i })) },
      })
    }
  const snapshot = await service.snapshot("budget")
  assert.equal(snapshot.nodes.length, 2000)
  assert.equal(snapshot.truncated, true)
  assert.equal(service.references.size, 2000)
  assert.equal(reads, 2)
})

test("diagnostic readers advance independently without keeping idle pages alive", async (t) => {
  let clock = 10
  const { service } = await fixture(t, { now: () => clock })
  await service.createSession({ id: "logs" })
  const session = service.sessions.get("logs")
  const { page } = service.activeRecord(session)
  const before = session.lastActivityAt
  const dispatch = createDispatcher(service, null, null, { publish() {} })
  const read = (readerId) => dispatch("browser.console", { sessionId: "logs", readerId })
  clock += 100
  page.emit("console", { type: () => "warn", text: () => "once" })
  assert.equal((await read("dock"))[0].text, "once")
  assert.deepEqual(await read("dock"), [])
  assert.equal((await read())[0].text, "once")
  assert.equal(session.lastActivityAt, before)
})

test("handoff fences an older in-flight input and subsequent stale commands", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "handoff" })
  const dispatch = createDispatcher(service, null, null, { publish() {} })
  const sessionId = "handoff"
  const sends = []
  let resume
  service.emulationSession = () =>
    new Promise((resolve) => {
      resume = () => resolve({ send: (op) => sends.push(op) })
    })
  const input = { kind: "key", payload: { type: "keyDown", key: "A" } }
  const older = dispatch("browser.input", { sessionId, input, controlEpoch: 1 })
  await new Promise((resolve) => setImmediate(resolve))
  const take = dispatch("browser.cancel", { sessionId, controlEpoch: 2 })
  resume()
  await assert.rejects(older, { code: "browser_control_stale" })
  await take
  assert.deepEqual(sends, [])
  await assert.rejects(
    dispatch("browser.press-key", { sessionId, controlEpoch: 1, key: "Enter" }),
    { code: "browser_control_stale" }
  )
  await dispatch("browser.press-key", { sessionId, controlEpoch: 2, key: "Enter" })
})

test("cloud frames allow two deliveries in flight and retain only the newest unacknowledged change", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "frames" })
  const frames = []
  await service.startScreencast("frames", (bytes) => frames.push(bytes))
  const cdp = service.sessions.get("frames").screencast.cdp
  for (const sessionId of [1, 2, 3, 4])
    cdp.emit("Page.screencastFrame", {
      sessionId,
      data: Buffer.from(String(sessionId)).toString("base64"),
    })
  assert.equal(frames.length, 2)
  const seq = frames[0].readUInt32BE(4)
  const latest = frames[1].readUInt32BE(4)
  // Long polling returns only the newest frame. Its ACK must clear both slots.
  assert.equal(await service.ackScreencastFrame("frames", latest), true)
  assert.equal(frames.length, 3)
  assert.equal(frames[2].subarray(24).toString(), "4")
  assert.equal(await service.ackScreencastFrame("frames", seq), false)
  assert.equal(await service.ackScreencastFrame("frames", latest), false)
  cdp.emit("Page.screencastFrame", { sessionId: 5, data: Buffer.from("5").toString("base64") })
  assert.equal(frames.length, 4)
  assert.equal(await service.ackScreencastFrame("frames", frames[2].readUInt32BE(4)), true)
  assert.equal(await service.ackScreencastFrame("frames", frames[3].readUInt32BE(4)), true)
})

test("failed context close still cleans browser and quarantine files", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "closing" })
  const cleanup = []
  chromium.launches[0].context.close = async () => {
    throw Error("close failed")
  }
  chromium.launches[0].browser.close = async () => {
    cleanup.push("browser")
  }
  service.fileBridge.cleanupSession = async () => {
    cleanup.push("files")
  }
  await assert.rejects(service.closeSession("closing"), /close failed/)
  assert.deepEqual(cleanup, ["browser", "files"])
})
