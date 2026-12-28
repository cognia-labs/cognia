import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  COOKIES_IMPORTED_MARKER,
  DOCUMENT_VIEWER_OPS,
  LOCAL_SESSION_FIELDS,
  RemoteChromiumService,
  assertLoopbackCdpEndpoint,
  isLoopbackOrigin,
} from "./browser-service.mjs"
import { WorkspaceFileBridge } from "./file-bridge.mjs"
import { createDispatcher, MediaLatestStore } from "./runtime-server.mjs"
import {
  CREDENTIAL_BINDING,
  CREDENTIAL_CAPTURE_SCRIPT,
  OVERLAY_TRANSPORT_SCRIPT,
} from "./page-scripts.mjs"
import { SELECTION_SIGNAL_BINDING } from "./element-selection.mjs"

let targetSeq = 0

class FakeElement {
  constructor() {
    this.filled = []
    this.disposed = false
  }
  asElement() {
    return this
  }
  async fill(value) {
    this.filled.push(value)
  }
  async setInputFiles(paths) {
    this.files = paths
  }
  async evaluate() {
    return false
  }
  async dispose() {
    this.disposed = true
  }
}

class FakeFrame {
  constructor(page, url) {
    this.page = page
    this._url = url
    this.loginForms = []
    this.loginElements = new Map()
    this.storage = { local: new Map(), session: new Map() }
    this.storageThrows = false
  }
  url() {
    return this._url
  }
  async evaluate(fn, argument) {
    const name = fn.name
    if (name === "detectLoginFormsInPage") return this.loginForms
    if (
      name === "readStorageInPage" ||
      name === "writeStorageInPage" ||
      name === "clearStorageInPage"
    ) {
      if (this.storageThrows) throw new Error("SecurityError: access denied")
      const store = this.storage[argument.area]
      const origin = new URL(this._url).origin
      if (name === "writeStorageInPage") {
        store.set(argument.key, argument.value)
        return { origin, key: argument.key }
      }
      if (name === "clearStorageInPage") {
        const cleared = store.size
        store.clear()
        return { origin, cleared }
      }
      if (typeof argument.key === "string") {
        return { origin, key: argument.key, value: store.get(argument.key) ?? null }
      }
      return { origin, entries: Object.fromEntries(store) }
    }
    return null
  }
  async evaluateHandle(fn, argument) {
    if (fn.name === "resolveLoginRegistryEntry") {
      const element = this.loginElements.get(argument.key)
      return element ?? { asElement: () => null, dispose: async () => undefined }
    }
    return new FakeElement()
  }
}

class FakePage extends EventEmitter {
  constructor(context, url = "about:blank") {
    super()
    this._context = context
    this._url = url
    this._title = ""
    this.targetId = `target-${++targetSeq}`
    this.mainFrame = new FakeFrame(this, url)
    this.childFrames = []
    this.initScripts = []
    this.closed = false
    this.viewport = { width: 1280, height: 720 }
    this.media = []
    this._opener = null
    this.bindings = new Map()
  }
  url() {
    return this._url
  }
  title() {
    return Promise.resolve(this._title)
  }
  frames() {
    return [this.mainFrame, ...this.childFrames]
  }
  async goto(url) {
    this._url = url
    this.mainFrame._url = url
    this.emit("framenavigated", this.mainFrame)
  }
  async addInitScript(script) {
    this.initScripts.push(script)
  }
  async exposeBinding(name, callback) {
    this.bindings.set(name, callback)
  }
  async bringToFront() {}
  async close() {
    if (this.closed) return
    this.closed = true
    this._context._pages = this._context._pages.filter((page) => page !== this)
    this.emit("close")
  }
  async opener() {
    return this._opener
  }
  viewportSize() {
    return this.viewport
  }
  async setViewportSize(viewport) {
    this.viewport = viewport
  }
  async emulateMedia(options) {
    this.media.push(options)
  }
  async evaluate() {
    return null
  }
}

class FakeCdp extends EventEmitter {
  constructor(handler = () => undefined) {
    super()
    this.commands = []
    this.handler = handler
    this.detached = false
  }
  async send(method, params) {
    if (method === "Page.startScreencast") {
      if (this.capturing) throw new Error("Screencast is already active")
      this.capturing = true
    }
    if (method === "Page.stopScreencast") this.capturing = false
    this.commands.push([method, params])
    return this.handler(method, params)
  }
  async detach() {
    this.detached = true
  }
}

class FakeContext extends EventEmitter {
  constructor(browser, { initialPages = 1 } = {}) {
    super()
    this._browser = browser
    this._pages = []
    this.initScripts = []
    this.bindings = new Map()
    this.cookieJar = []
    this.cdpSessions = []
    this.permissions = []
    this.closed = false
    for (let index = 0; index < initialPages; index += 1) this._pages.push(new FakePage(this))
  }
  browser() {
    return this._browser
  }
  pages() {
    return [...this._pages]
  }
  async newPage() {
    const page = new FakePage(this)
    this._pages.push(page)
    this.emit("page", page)
    return page
  }
  async addInitScript(script) {
    this.initScripts.push(script)
  }
  async exposeBinding(name, callback) {
    this.bindings.set(name, callback)
  }
  async route(_pattern, handler) {
    this.routeHandler = handler
  }
  async cookies() {
    return this.cookieJar.map((cookie) => ({ ...cookie }))
  }
  async addCookies(cookies) {
    for (const cookie of cookies) {
      if (cookie.name === "reject-me") throw new Error("Invalid cookie fields")
    }
    this.cookieJar.push(...cookies)
  }
  async clearCookies(filter) {
    this.clearFilter = filter
    this.cookieJar = filter?.domain
      ? this.cookieJar.filter((cookie) => !filter.domain.test(cookie.domain.replace(/^\./, "")))
      : []
  }
  async grantPermissions(permissions, options) {
    this.permissions.push([permissions, options])
  }
  async newCDPSession(page) {
    const cdp = new FakeCdp((method) => {
      if (method === "Target.getTargetInfo") return { targetInfo: { targetId: page.targetId } }
      if (method === "Page.printToPDF") return { data: Buffer.from("%PDF-1.7").toString("base64") }
      return undefined
    })
    this.cdpSessions.push({ page, cdp })
    return cdp
  }
  async close() {
    this.closed = true
    for (const page of [...this._pages]) await page.close()
    this.emit("close")
  }
}

class FakeBrowser extends EventEmitter {
  constructor() {
    super()
    this.cdpSessions = []
    this.closed = false
    this.context = null
  }
  contexts() {
    return this.context ? [this.context] : []
  }
  async newBrowserCDPSession() {
    const cdp = new FakeCdp(async (method, params) => {
      if (method === "Target.createTarget") {
        const page = new FakePage(this.context)
        this.context._pages.push(page)
        this.context.emit("page", page)
        return { targetId: page.targetId, params }
      }
      return undefined
    })
    this.cdpSessions.push(cdp)
    return cdp
  }
  async close() {
    this.closed = true
    this.emit("disconnected")
  }
}

function fakeChromium() {
  const launches = []
  const connections = []
  return {
    launches,
    connections,
    async launchPersistentContext(profilePath, options) {
      const browser = new FakeBrowser()
      const context = new FakeContext(browser)
      browser.context = context
      launches.push({ profilePath, options, context, browser })
      return context
    },
    async connectOverCDP(endpoint, options) {
      if (endpoint.includes("9999")) throw new Error("connect ECONNREFUSED")
      const browser = new FakeBrowser()
      // The user's Chrome already has their own tabs open.
      const context = new FakeContext(browser, { initialPages: 2 })
      context._pages[0]._url = "https://mail.example.com/"
      browser.context = context
      connections.push({ endpoint, options, context, browser })
      return browser
    },
    async launch() {
      throw new Error("cloud launch is not used by local tests")
    },
  }
}

const devices = {
  "Pixel 7": {
    viewport: { width: 412, height: 839 },
    userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 7)",
    deviceScaleFactor: 2.625,
    isMobile: true,
    hasTouch: true,
  },
}

async function fixture(t, options = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cognia-browser-local-")))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const chromium = fakeChromium()
  const events = []
  let id = 0
  const downloadsDir = path.join(root, "Downloads")
  const service = new RemoteChromiumService({
    chromium,
    devices,
    overlayScript: "window.__overlay = true",
    profilesRoot: path.join(root, "profiles"),
    mode: "local",
    onEvent: (event) => events.push(event),
    eventDebounceMs: 0,
    createId: () => `id-${++id}`,
    ...options,
  })
  t.after(() => service.closeAll())
  return { service, chromium, events, root, downloadsDir }
}

function tick(ms = 5) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function cloudFixture(t) {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cognia-browser-cloud-"))
  t.after(() => fs.rm(workspaceRoot, { recursive: true, force: true }))
  const context = new FakeContext(null)
  const chromium = {
    async launch() {
      return { newContext: async () => context, close: async () => {}, on() {} }
    },
  }
  const events = []
  const service = new RemoteChromiumService({
    chromium,
    overlayScript: "",
    workspaceRoot,
    profilesRoot: path.join(workspaceRoot, ".profiles"),
    fileBridge: new WorkspaceFileBridge({ workspaceRoot }),
    networkPolicyFactory: () => ({
      resolverRules: async () => "",
      authorize: async (url) => ({ url }),
      authorizeRedirect: async (_from, url) => ({ url }),
    }),
    onEvent: (event) => events.push(event),
    eventDebounceMs: 0,
  })
  t.after(() => service.closeAll())
  return { service, context, events, workspaceRoot }
}

test("cloud mode refuses every local-only session option with a typed error", async (t) => {
  const { service } = await cloudFixture(t)
  const samples = {
    kind: "local",
    headless: false,
    executablePath: "/chromium/chrome",
    extensionPaths: ["/ext"],
    cdpEndpoint: "ws://127.0.0.1:9222/devtools/browser/x",
    downloadsDir: "/tmp",
    uploadRoots: ["/tmp"],
    allowFileUrls: true,
    viewport: { width: 800, height: 600 },
    deviceScaleFactor: 2,
    purpose: "document-viewer",
    disableExtensions: true,
    captureCredentials: false,
    injectOverlay: false,
  }
  assert.deepEqual(Object.keys(samples).sort(), [...LOCAL_SESSION_FIELDS].sort())
  for (const [field, value] of Object.entries(samples)) {
    await assert.rejects(
      () => service.createSession({ id: `s-${field}`, grants: [], [field]: value }),
      (error) => error.code === "browser_local_option_unsupported" && error.message.includes(field)
    )
  }
  await assert.doesNotReject(() => service.createSession({ id: "plain", grants: [] }))
})

test("document viewer keeps a persistent isolated profile without extensions or injected scripts", async (t) => {
  const { service, chromium, root, events } = await fixture(t)
  await service.createSession({ id: "viewer", purpose: "document-viewer" })
  const launch = chromium.launches[0]
  assert.equal(launch.profilePath, path.join(root, "profiles", "cognia-document-viewer"))
  assert.deepEqual(launch.options.args, ["--no-first-run", "--no-default-browser-check"])
  assert.equal(launch.options.ignoreDefaultArgs, undefined)
  assert.deepEqual(launch.context.initScripts, [])
  assert.equal(launch.context.bindings.size, 0)
  const session = service.sessions.get("viewer")
  assert.equal(session.disableExtensions, true)
  assert.equal(session.captureCredentials, false)
  assert.equal(session.injectOverlay, false)
  const page = await launch.context.newPage()
  await tick()
  assert.deepEqual(page.initScripts, [])
  assert.equal(page.bindings.size, 0)
  service.onCredentialSubmitted(
    session,
    {
      page,
      frame: { url: () => "https://docs.google.com" },
    },
    { username: "user", password: "private" }
  )
  assert.equal(
    events.some((event) => event.type === "credential.submitted"),
    false
  )
  assert.equal(session.recentCredentials.size, 0)
  await assert.rejects(
    () => service.deleteProfile(session.profileId),
    (error) => error.code === "browser_profile_in_use"
  )
  const marker = path.join(launch.profilePath, "sign-in-marker")
  await fs.writeFile(marker, "signed in")
  await service.closeSession("viewer")
  await service.createSession({ id: "viewer-again", purpose: "document-viewer" })
  assert.equal(await fs.readFile(marker, "utf8"), "signed in")
  await service.closeSession("viewer-again")
  assert.deepEqual(await service.deleteProfile("cognia-document-viewer"), { deleted: true })
  await assert.rejects(() => fs.stat(marker), { code: "ENOENT" })
})

test("document viewer validates purpose, profile and host isolation options", async (t) => {
  const { service } = await fixture(t)
  for (const [options, code] of [
    [{ profileId: "cognia-document-viewer" }, "browser_profile_reserved"],
    [{ profileId: "COGNIA-DOCUMENT-VIEWER" }, "browser_profile_reserved"],
    [{ profileId: "cognia-document-viewer." }, "browser_profile_reserved"],
    [
      { purpose: "document-viewer", profileId: "default" },
      "browser_document_viewer_profile_mismatch",
    ],
    [{ purpose: "document-viewer", kind: "user-chrome" }, "browser_document_viewer_kind_refused"],
    [{ purpose: "unknown" }, "browser_session_option_invalid"],
    ...["disableExtensions", "captureCredentials", "injectOverlay"].map((field) => [
      { [field]: "yes" },
      "browser_session_option_invalid",
    ]),
    ...[
      { disableExtensions: false },
      { captureCredentials: true },
      { injectOverlay: true },
      { extensionPaths: ["/ext"] },
    ].map((options) => [
      { purpose: "document-viewer", ...options },
      "browser_session_option_invalid",
    ]),
  ]) {
    await assert.rejects(
      () => service.createSession({ id: "bad-viewer", ...options }),
      (error) => error.code === code,
      JSON.stringify(options)
    )
  }
  assert.equal(service.sessions.size, 0)
})

test("extension reload skips all extension-disabled sessions and preserves ordinary behavior", async (t) => {
  const { service, chromium, events } = await fixture(t)
  await service.createSession({ id: "ordinary", extensionPaths: ["/old"] })
  await service.createSession({ id: "viewer", purpose: "document-viewer" })
  await service.createSession({ id: "disabled", profileId: "disabled", disableExtensions: true })
  const viewerContext = service.sessions.get("viewer").context
  const disabledContext = service.sessions.get("disabled").context
  assert.deepEqual(await service.reloadExtensions(["/new"]), { reloaded: ["ordinary"] })
  assert.equal(service.sessions.get("viewer").context, viewerContext)
  assert.equal(service.sessions.get("disabled").context, disabledContext)
  assert.equal(viewerContext.closed, false)
  assert.equal(disabledContext.closed, false)
  assert.equal(chromium.launches.length, 4)
  assert.ok(chromium.launches.at(-1).options.args.includes("--load-extension=/new"))
  assert.deepEqual(chromium.launches.at(-1).options.ignoreDefaultArgs, ["--disable-extensions"])
  assert.ok(service.sessions.get("ordinary").context.bindings.has(CREDENTIAL_BINDING))
  assert.equal(
    events.some((event) => event.type === "extensions.changed" && event.sessionId === "viewer"),
    false
  )
})

test("runtime refuses document-viewer inspection ops before page targeting or dispatch", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "viewer", purpose: "document-viewer" })
  const control = createDispatcher(service, null, new MediaLatestStore(), { publish() {} })
  for (const type of [
    "browser.evaluate",
    "browser.screenshot",
    "browser.cookies.list",
    "browser.storage.get",
    "browser.submission.configure",
    "browser.forms.detect-login",
  ]) {
    await assert.rejects(
      () => control(type, { sessionId: "viewer", pageId: "missing" }),
      (error) => error.code === "browser_document_viewer_op_refused",
      type
    )
  }
  const result = await control("browser.pages", { sessionId: "viewer" })
  assert.equal(result.length, 1)
  // Consumer retirement stays within the viewer allowlist and retains the
  // existing stream-id fence against stale unsubscriptions.
  const frames = []
  await service.startScreencast("viewer", (frame) => frames.push(frame), { streamId: "old" })
  await service.startScreencast("viewer", (frame) => frames.push(frame), { streamId: "new" })
  assert.equal(
    await control("browser.screencast.ack", { sessionId: "viewer", retireStreamId: "old" }),
    false
  )
  assert.equal(service.sessions.get("viewer").screencastRequest.streamId, "new")
  assert.equal(
    await control("browser.screencast.ack", { sessionId: "viewer", retireStreamId: "new" }),
    true
  )
  assert.equal(service.sessions.get("viewer").screencast, null)
})

test("document-viewer runtime and crate allowlists stay identical", async () => {
  const rust = await fs.readFile(
    new URL("../../../crates/cognia-local-browser/src/document_viewer.rs", import.meta.url),
    "utf8"
  )
  const list = rust.split("pub const DOCUMENT_VIEWER_OPS:")[1].split("];", 1)[0]
  const ops = [...list.matchAll(/"(browser\.[^"]+)"/g)].map((match) => match[1])
  assert.deepEqual(DOCUMENT_VIEWER_OPS, ops)
})

test("document viewer accepts viewport-only emulation and refuses other capabilities", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "viewer", purpose: "document-viewer" })
  const session = service.sessions.get("viewer")
  const pageId = session.activePageId
  const control = createDispatcher(service, null, new MediaLatestStore(), { publish() {} })
  const viewport = { width: 420, height: 700, deviceScaleFactor: 2, fitToWidth: false }
  const payload = { sessionId: "viewer", pageId, viewport, synchronizeFrame: false }
  await control("browser.emulate", payload)
  assert.deepEqual(session.pages.get(pageId).page.viewport, { width: 420, height: 700 })
  for (const key of [
    "userAgent",
    "geolocation",
    "device",
    "locale",
    "timezone",
    "media",
    "colorScheme",
    "offline",
    "reset",
    "extra",
  ]) {
    await assert.rejects(
      () => control("browser.emulate", { ...payload, pageId: "missing", [key]: null }),
      { code: "browser_document_viewer_op_refused" },
      key
    )
    await assert.rejects(
      () => service.emulate("viewer", { pageId, viewport, [key]: null }),
      { code: "browser_document_viewer_op_refused" },
      `direct ${key}`
    )
  }
  for (const invalid of [
    { ...payload, viewport: { ...viewport, locale: "en" } },
    { ...payload, viewport: null },
    { ...payload, viewport: { ...viewport, width: 0 } },
    { ...payload, viewport: { ...viewport, height: 8193 } },
    { ...payload, viewport: { ...viewport, deviceScaleFactor: 0 } },
    { ...payload, viewport: { ...viewport, fitToWidth: "yes" } },
    { ...payload, synchronizeFrame: "yes" },
    { ...payload, pageId: undefined },
  ]) {
    await assert.rejects(() => control("browser.emulate", invalid), {
      code: "browser_document_viewer_op_refused",
    })
  }
})

test("document viewer find does not depend on overlay functions", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "find-viewer", purpose: "document-viewer" })
  const session = service.sessions.get("find-viewer")
  const page = session.pages.get(session.activePageId).page
  const calls = []
  page.evaluate = async (fn, args) => {
    assert.equal(fn.name, "findWithoutOverlay")
    calls.push(args)
    return { matches: 3, index: ((args.index ?? 0) + 3) % 3 }
  }
  assert.deepEqual(await service.find("find-viewer", "text"), { matches: 3, index: 0 })
  assert.deepEqual(await service.find("find-viewer", "text"), { matches: 3, index: 1 })
  assert.deepEqual(await service.find("find-viewer", "text", { forward: false }), {
    matches: 3,
    index: 0,
  })
  await service.findClear("find-viewer")
  assert.equal(calls.at(-1).query, "")
  assert.deepEqual(session.context.initScripts, [])
})

test("cloud mode refuses privileged and local-only operations", async (t) => {
  const { service } = await cloudFixture(t)
  await service.createSession({ id: "s1", grants: [] })
  await assert.rejects(
    () => service.setCookies("s1", []),
    (error) => error.code === "browser_local_only"
  )
  await assert.rejects(
    () => service.fillCredential("s1", { username: "a", password: "b" }),
    (error) => error.code === "browser_local_only"
  )
  await assert.rejects(
    () => service.reloadExtensions([]),
    (error) => error.code === "browser_local_only"
  )
  await assert.rejects(
    () => service.openExtensionPage("s1", {}),
    (error) => error.code === "browser_local_only"
  )
  await assert.rejects(
    () => service.finalizeTabs("s1"),
    (error) => error.code === "browser_feature_unsupported"
  )
})

test("cloud pdf is quarantined and published as a remote download", async (t) => {
  const { service, events } = await cloudFixture(t)
  await service.createSession({ id: "s1", grants: [] })
  const result = await service.pdf("s1", { filename: "invoice" })
  assert.equal(result.download.state, "quarantined")
  assert.equal(result.download.filename, "invoice.pdf")
  assert.equal(result.download.backend, "remote")
  assert.equal(result.path, undefined)
  assert.equal(events.at(-1).type, "download.updated")
  const [listed] = service.listDownloads("s1")
  assert.equal(listed.backend, "remote")
  await assert.rejects(
    () => service.cancelDownload("s1", listed.id),
    (error) => error.code === "browser_download_not_cancellable"
  )
  await assert.rejects(
    () => service.deleteDownload("s1", "someone-elses"),
    (error) => error.code === "browser_download_not_found"
  )
  assert.deepEqual(await service.deleteDownload("s1", listed.id), { deleted: true, id: listed.id })
})

test("launches local Chromium on the persistent profile with extensions and staged downloads", async (t) => {
  const { service, chromium, downloadsDir, root } = await fixture(t)
  const summary = await service.createSession({
    id: "s1",
    headless: false,
    executablePath: "/chromium/chrome",
    extensionPaths: ["/ext/one", "/ext/two"],
    downloadsDir,
    viewport: { width: 1024, height: 768 },
  })
  assert.equal(summary.kind, "local")
  assert.equal(summary.profileId, "default")
  assert.equal(summary.pages.length, 1)
  const [launch] = chromium.launches
  assert.equal(launch.profilePath, path.join(root, "profiles", "default"))
  assert.deepEqual(launch.options, {
    channel: "chromium",
    executablePath: "/chromium/chrome",
    headless: false,
    args: [
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions-except=/ext/one,/ext/two",
      "--load-extension=/ext/one,/ext/two",
    ],
    ignoreDefaultArgs: ["--disable-extensions"],
    acceptDownloads: true,
    downloadsPath: path.join(root, ".download-staging"),
    viewport: { width: 1024, height: 768 },
  })
  // The overlay's sentinel report hooks are stubbed out before it runs.
  assert.deepEqual(launch.context.initScripts, [
    `${OVERLAY_TRANSPORT_SCRIPT}\nwindow.__overlay = true`,
    CREDENTIAL_CAPTURE_SCRIPT,
  ])
  assert.ok(launch.context.bindings.has(CREDENTIAL_BINDING))
  assert.deepEqual(launch.browser.cdpSessions[0].commands[0], [
    "Browser.setDownloadBehavior",
    {
      behavior: "allowAndName",
      downloadPath: path.join(root, ".download-staging"),
      eventsEnabled: true,
    },
  ])
  await fs.stat(downloadsDir)
})

test("validates local session options", async (t) => {
  const { service } = await fixture(t)
  const cases = [
    [{ kind: "remote" }, "browser_session_option_invalid"],
    [{ headless: "yes" }, "browser_session_option_invalid"],
    [{ executablePath: "chromium/chrome" }, "browser_session_option_invalid"],
    [
      { kind: "user-chrome", cdpEndpoint: "ws://127.0.0.1:9222/x", executablePath: "/chrome" },
      "browser_session_option_invalid",
    ],
    [{ extensionPaths: ["relative/ext"] }, "browser_session_option_invalid"],
    [{ extensionPaths: ["/a,b"] }, "browser_session_option_invalid"],
    [{ downloadsDir: "Downloads" }, "browser_session_option_invalid"],
    [{ uploadRoots: "/tmp" }, "browser_session_option_invalid"],
    [{ allowFileUrls: 1 }, "browser_session_option_invalid"],
    [{ viewport: { width: 10, height: 10 } }, "browser_session_option_invalid"],
    [{ cdpEndpoint: "ws://127.0.0.1:9222/x" }, "browser_session_option_invalid"],
    [{ kind: "user-chrome" }, "browser_cdp_endpoint_invalid"],
    [{ kind: "user-chrome", cdpEndpoint: "ws://10.0.0.5:9222/x" }, "browser_cdp_endpoint_invalid"],
    [
      { kind: "user-chrome", cdpEndpoint: "ws://127.0.0.1:9222/x", extensionPaths: ["/e"] },
      "extensions_unsupported_backend",
    ],
    [{ profileId: "../escape" }, "browser_profile_invalid"],
  ]
  for (const [options, code] of cases) {
    await assert.rejects(
      () => service.createSession({ id: "bad", ...options }),
      (error) => error.code === code,
      JSON.stringify(options)
    )
  }
  assert.equal(service.sessions.size, 0)
})

test("assertLoopbackCdpEndpoint accepts only loopback DevTools addresses", () => {
  assert.equal(
    assertLoopbackCdpEndpoint("ws://127.0.0.1:9222/devtools/browser/abc"),
    "ws://127.0.0.1:9222/devtools/browser/abc"
  )
  assert.doesNotThrow(() => assertLoopbackCdpEndpoint("http://localhost:9222"))
  assert.doesNotThrow(() => assertLoopbackCdpEndpoint("ws://[::1]:9222/devtools/browser/x"))
  for (const bad of [
    "wss://127.0.0.1:9222/x",
    "ws://example.com:9222/x",
    "ws://127.0.0.1/x",
    "file:///tmp/sock",
    "nope",
  ]) {
    assert.throws(() => assertLoopbackCdpEndpoint(bad), { code: "browser_cdp_endpoint_invalid" })
  }
})

test("an old inventory read keeps its revision across a slow title lookup", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "revisions" })
  const { page } = service.activeRecord(service.sessions.get("revisions"))
  const slow = Promise.withResolvers()
  page.title = () => slow.promise
  const old = service.listPages("revisions")
  const created = await service.createPage("revisions", "about:blank", { activate: false })
  slow.resolve("slow")
  const previous = await old
  const current = await service.listPages("revisions")
  assert.ok(previous[0].inventoryRevision < created.inventoryRevision)
  assert.equal(current[0].inventoryRevision, created.inventoryRevision)
})

test("publishes pages.changed, dialog.opened and session.closed events", async (t) => {
  const { service, chromium, events } = await fixture(t)
  await service.createSession({ id: "s1" })
  await tick()
  const context = chromium.launches[0].context
  const page = context._pages[0]
  await page.goto("https://example.com/")
  page._title = "Example"
  await tick()
  const pagesChanged = events.filter((event) => event.type === "pages.changed")
  assert.ok(pagesChanged.length >= 1)
  assert.equal(pagesChanged.at(-1).kind, "browser.event")
  assert.equal(pagesChanged.at(-1).sessionId, "s1")
  assert.equal(pagesChanged.at(-1).pages[0].url, "https://example.com/")

  page.emit("dialog", {
    type: () => "alert",
    message: () => "Hi",
    defaultValue: () => "",
    dismiss: async () => undefined,
  })
  assert.deepEqual(
    events.find((event) => event.type === "dialog.opened"),
    {
      kind: "browser.event",
      type: "dialog.opened",
      sessionId: "s1",
      pageId: pageIdOf(service, "s1", page),
      dialog: { type: "alert", message: "Hi", defaultValue: "" },
    }
  )
  await service.closeSession("s1")
  assert.deepEqual(events.at(-1), {
    kind: "browser.event",
    type: "session.closed",
    sessionId: "s1",
    reason: "closed",
  })
  assert.equal(context.closed, true)
})

function pageIdOf(service, sessionId, page) {
  return service.sessions.get(sessionId).pageIds.get(page)
}

test("beforeunload close keeps the page on cancel and ordinary close still dismisses", async (t) => {
  const { service, chromium, events } = await fixture(t)
  await service.createSession({ id: "viewer", purpose: "document-viewer" })
  const page = chromium.launches[0].context._pages[0]
  const pageId = pageIdOf(service, "viewer", page)
  const originalClose = page.close.bind(page)
  let optionsSeen
  let dismissed = 0
  page.close = async (options) => {
    optionsSeen = options
    if (!options?.runBeforeUnload) return originalClose()
    page.emit("dialog", {
      type: () => "beforeunload",
      message: () => "Unsaved changes",
      defaultValue: () => "",
      dismiss: async () => {
        dismissed += 1
      },
      accept: originalClose,
    })
  }
  await service.closePage("viewer", pageId, { runBeforeUnload: true })
  assert.deepEqual(optionsSeen, { runBeforeUnload: true })
  assert.equal(events.at(-1).dialog.type, "beforeunload")
  assert.equal(page.closed, false)
  // A second close must not dismiss an already pending dialog.
  await service.closePage("viewer", pageId, { runBeforeUnload: true })
  assert.equal(dismissed, 0)
  await service.handleDialog("viewer", { accept: false })
  assert.equal(page.closed, false)
  assert.equal(dismissed, 1)
  await service.closePage("viewer", pageId, { runBeforeUnload: true })
  await service.handleDialog("viewer", { accept: true })
  assert.equal(page.closed, true)

  const ordinary = await service.createPage("viewer")
  const other = service.sessions.get("viewer").pages.get(ordinary.id).page
  other.emit("dialog", {
    type: () => "alert",
    message: () => "Hi",
    defaultValue: () => "",
    dismiss: async () => {
      dismissed += 1
    },
  })
  await service.closePage("viewer", ordinary.id)
  assert.equal(other.closed, true)
  assert.equal(dismissed, 2)
})

test("document viewer close reports a pre-existing dialog and succeeds after it is answered", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "viewer", purpose: "document-viewer" })
  const session = service.sessions.get("viewer")
  const pageId = session.activePageId
  const page = session.pages.get(pageId).page
  let accepted = false
  page.emit("dialog", {
    type: () => "alert",
    message: () => "Question",
    defaultValue: () => "",
    accept: async () => {
      accepted = true
    },
    dismiss: async () => {},
  })
  const control = createDispatcher(service, null, new MediaLatestStore(), { publish() {} })
  assert.deepEqual(
    await control("browser.page.close", {
      sessionId: "viewer",
      pageId,
      runBeforeUnload: true,
    }),
    { closed: false, reason: "dialog-pending" }
  )
  assert.equal(page.closed, false)
  assert.equal(accepted, false)
  await control("browser.dialog.handle", { sessionId: "viewer", pageId, accept: true })
  assert.equal(accepted, true)
  await control("browser.page.close", { sessionId: "viewer", pageId, runBeforeUnload: true })
  assert.equal(page.closed, true)
})

test("document viewer publishes loading until load finishes, and marks failed navigation", async (t) => {
  const { service, chromium, events } = await fixture(t)
  await service.createSession({ id: "viewer", purpose: "document-viewer" })
  const page = chromium.launches[0].context._pages[0]
  const request = {
    isNavigationRequest: () => true,
    frame: () => page.mainFrame,
    url: () => "https://docs.google.com/",
  }
  page.emit("request", request)
  await page.goto("https://docs.google.com/")
  await tick()
  assert.equal(
    events.filter((event) => event.type === "pages.changed").at(-1).pages[0].loading,
    true
  )
  page.emit("load")
  await tick()
  assert.equal(
    events.filter((event) => event.type === "pages.changed").at(-1).pages[0].loading,
    false
  )
  page.emit("request", request)
  page.emit("requestfailed", request)
  await tick()
  assert.equal(
    events.filter((event) => event.type === "pages.changed").at(-1).pages[0].loadError,
    "navigation-failed"
  )
})

test("a crashed local browser publishes session.closed with reason disconnected", async (t) => {
  const { service, chromium, events } = await fixture(t)
  await service.createSession({ id: "s1" })
  chromium.launches[0].context.emit("close")
  await tick()
  assert.equal(events.at(-1).type, "session.closed")
  assert.equal(events.at(-1).reason, "disconnected")
  assert.equal(service.sessions.size, 0)
  assert.equal(service.profileOwners.size, 0)
})

test("local downloads are saved with collision-safe names and published with progress", async (t) => {
  const { service, chromium, events, downloadsDir } = await fixture(t)
  await service.createSession({ id: "s1", downloadsDir })
  await fs.writeFile(path.join(downloadsDir, "data.csv"), "old")
  const { context, browser } = chromium.launches[0]
  const page = context._pages[0]
  let complete
  const download = {
    url: () => "https://files.example/data.csv",
    suggestedFilename: () => "data.csv",
    path: () => new Promise((resolve) => (complete = () => resolve("/staging/guid"))),
    failure: async () => null,
    saveAs: async (target) => fs.writeFile(target, "a,b\n1,2\n"),
    cancel: async () => undefined,
  }
  page.emit("download", download)
  const progress = browser.cdpSessions[0]
  progress.emit("Browser.downloadWillBegin", {
    guid: "g1",
    url: "https://files.example/data.csv",
    suggestedFilename: "data.csv",
    frameId: page.targetId,
  })
  progress.emit("Browser.downloadProgress", {
    guid: "g1",
    totalBytes: 8,
    receivedBytes: 3,
    state: "inProgress",
  })
  complete()
  const deadline = Date.now() + 2_000
  while (service.listDownloads("s1")[0]?.state !== "completed" && Date.now() < deadline) {
    await tick()
  }
  const [summary] = service.listDownloads("s1")
  assert.equal(summary.state, "completed")
  assert.equal(summary.filename, "data (1).csv")
  assert.equal(summary.backend, "local-chromium")
  assert.equal(summary.savedPath, path.join(downloadsDir, "data (1).csv"))
  const states = events
    .filter((event) => event.type === "download.updated")
    .map((event) => event.download.state)
  assert.deepEqual(states, ["in_progress", "in_progress", "completed"])

  const target = path.join(downloadsDir, "chosen.csv")
  assert.equal((await service.saveDownload("s1", summary.id, target)).state, "saved")
  assert.deepEqual(await service.deleteDownload("s1", summary.id), {
    deleted: true,
    id: summary.id,
  })
  await assert.rejects(() => fs.stat(path.join(downloadsDir, "data (1).csv")), { code: "ENOENT" })
  await assert.rejects(
    () => service.cancelDownload("s1", "missing"),
    (error) => error.code === "browser_download_not_found"
  )
})

test("local pdf prints through CDP into the downloads directory", async (t) => {
  const { service, chromium, downloadsDir } = await fixture(t)
  await service.createSession({ id: "s1", downloadsDir, headless: false })
  const context = chromium.launches[0].context
  const page = context._pages[0]
  await page.goto("https://docs.example.com/guide")
  page._title = "Guide: intro"
  const first = await service.pdf("s1", { landscape: true, scale: 0.8, pageRanges: "1-2" })
  const second = await service.pdf("s1", {})
  assert.equal(first.path, path.join(downloadsDir, "Guide_ intro.pdf"))
  assert.equal(second.path, path.join(downloadsDir, "Guide_ intro (1).pdf"))
  assert.equal(await fs.readFile(first.path, "utf8"), "%PDF-1.7")
  assert.equal(first.download.state, "completed")
  const printCall = context.cdpSessions
    .flatMap(({ cdp }) => cdp.commands)
    .find(([method]) => method === "Page.printToPDF")
  assert.deepEqual(printCall[1], {
    transferMode: "ReturnAsBase64",
    landscape: true,
    printBackground: true,
    preferCSSPageSize: false,
    scale: 0.8,
    pageRanges: "1-2",
  })
  await assert.rejects(
    () => service.pdf("s1", { scale: 9 }),
    (error) => error.code === "browser_option_invalid"
  )
  await assert.rejects(
    () => service.pdf("s1", { pageRanges: "1; rm" }),
    (error) => error.code === "browser_option_invalid"
  )
})

test("extensions.reload restarts local sessions keeping their tabs", async (t) => {
  const { service, chromium, events } = await fixture(t)
  await service.createSession({ id: "s1", extensionPaths: ["/ext/one"] })
  const firstContext = chromium.launches[0].context
  await firstContext._pages[0].goto("https://a.example/")
  const second = await service.createPage("s1", "https://b.example/")
  const frames = []
  await service.startScreencast("s1", (frame) => frames.push(frame))
  assert.equal(second.active, true)

  const result = await service.reloadExtensions(["/ext/one", "/ext/two"])
  assert.deepEqual(result, { reloaded: ["s1"] })
  assert.equal(firstContext.closed, true)
  assert.equal(service.sessions.has("s1"), true)
  const relaunch = chromium.launches[1]
  assert.ok(relaunch.options.args.includes("--load-extension=/ext/one,/ext/two"))
  const pages = await service.listPages("s1")
  assert.deepEqual(
    pages.map((page) => [page.url, page.active]),
    [
      ["https://a.example/", false],
      ["https://b.example/", true],
    ]
  )
  assert.ok(service.sessions.get("s1").screencast, "screencast restarted")
  const changed = events.find((event) => event.type === "extensions.changed")
  assert.deepEqual(changed, {
    kind: "browser.event",
    type: "extensions.changed",
    sessionId: "s1",
    extensionCount: 2,
  })
  assert.equal(
    events.some((event) => event.type === "session.closed"),
    false
  )
  await assert.rejects(
    () => service.reloadExtensions(["relative"]),
    (error) => error.code === "browser_session_option_invalid"
  )
})

test("extension.open opens popup/options pages as tabs and validates ids and paths", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "s1" })
  const id = "abcdefghijklmnopabcdefghijklmnop"
  const opened = await service.openExtensionPage("s1", {
    extensionId: id,
    page: "popup",
    path: "popup/index.html",
  })
  assert.equal(opened.url, `chrome-extension://${id}/popup/index.html`)
  assert.equal(opened.active, true)
  const background = await service.openExtensionPage("s1", {
    extensionId: id,
    page: "options",
    path: "options.html",
    activate: false,
  })
  assert.equal(background.active, false)
  assert.equal((await service.listPages("s1")).find((p) => p.active).id, opened.id)
  for (const [payload, code] of [
    [{ extensionId: "UPPERCASE", page: "popup", path: "p.html" }, "extension_not_found"],
    [{ extensionId: id, page: "background", path: "p.html" }, "browser_option_invalid"],
    [{ extensionId: id, page: "options", path: "../../etc/passwd" }, "browser_option_invalid"],
    [{ extensionId: id, page: "options", path: "/abs.html" }, "browser_option_invalid"],
    [{ extensionId: id, page: "options", path: "a\\b.html" }, "browser_option_invalid"],
    [{ extensionId: id, page: "options", path: "javascript:alert(1)" }, "browser_option_invalid"],
  ]) {
    await assert.rejects(
      () => service.openExtensionPage("s1", payload),
      (error) => error.code === code,
      JSON.stringify(payload)
    )
  }
})

test("file:// navigation follows the session's allowFileUrls", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "blocked", profileId: "a" })
  await assert.rejects(
    () => service.navigate("blocked", "file:///tmp/index.html"),
    (error) => error.code === "file_url_blocked"
  )
  await service.createSession({ id: "allowed", profileId: "b", allowFileUrls: true })
  await service.navigate("allowed", "file:///tmp/index.html")
  assert.equal((await service.getPage("allowed")).url, "file:///tmp/index.html")
})

test("local uploads are confined to uploadRoots", async (t) => {
  const { service, chromium, root } = await fixture(t)
  const uploads = path.join(root, "uploads")
  await fs.mkdir(uploads)
  await fs.writeFile(path.join(uploads, "cv.pdf"), "cv")
  await fs.writeFile(path.join(root, "secret.txt"), "no")
  await service.createSession({ id: "s1", uploadRoots: [uploads] })
  const page = chromium.launches[0].context._pages[0]
  page.mainFrame.evaluate = async (_fn, optsJson) => {
    assert.equal(typeof optsJson, "string")
    assert.deepEqual(JSON.parse(optsJson), { includeText: false })
    return JSON.stringify({
      ok: true,
      error: null,
      snapshot: {
        url: "https://x.example/",
        title: "x",
        nodes: [{ ref: "e1", role: "button", name: "Upload", tag: "input", type: "file" }],
      },
    })
  }
  const snapshot = await service.snapshot("s1")
  const result = await service.setFiles("s1", snapshot.nodes[0].ref, [path.join(uploads, "cv.pdf")])
  assert.equal(result.ok, true)
  await assert.rejects(
    () => service.setFiles("s1", snapshot.nodes[0].ref, [path.join(root, "secret.txt")]),
    (error) => error.code === "browser_upload_path_denied"
  )
})

test("local file choosers are published and answered only with staged uploads", async (t) => {
  const { service, chromium, root, events } = await fixture(t)
  const uploads = path.join(root, "uploads")
  await fs.mkdir(uploads)
  await fs.writeFile(path.join(uploads, "a.pdf"), "a")
  await fs.writeFile(path.join(uploads, "b.pdf"), "b")
  await fs.writeFile(path.join(root, "secret.txt"), "no")
  await service.createSession({ id: "s1", uploadRoots: [uploads] })
  const page = chromium.launches[0].context._pages[0]
  const chooser = (multiple) => ({
    files: null,
    isMultiple: () => multiple,
    async setFiles(paths) {
      this.files = paths
    },
  })

  const single = chooser(false)
  page.emit("filechooser", single)
  const opened = events.filter((event) => event.type === "filechooser.opened").at(-1)
  assert.deepEqual(opened, {
    kind: "browser.event",
    type: "filechooser.opened",
    sessionId: "s1",
    pageId: pageIdOf(service, "s1", page),
    chooserId: opened.chooserId,
    multiple: false,
  })
  await assert.rejects(
    () => service.setFileChooserFiles("s1", "other", [path.join(uploads, "a.pdf")]),
    (error) => error.code === "browser_file_chooser_not_found"
  )
  await assert.rejects(
    () =>
      service.setFileChooserFiles("s1", opened.chooserId, [
        path.join(uploads, "a.pdf"),
        path.join(uploads, "b.pdf"),
      ]),
    (error) => error.code === "browser_upload_invalid"
  )
  // One answer per chooser: the failed one is gone.
  await assert.rejects(
    () => service.setFileChooserFiles("s1", opened.chooserId, [path.join(uploads, "a.pdf")]),
    (error) => error.code === "browser_file_chooser_not_found"
  )

  const denied = chooser(true)
  page.emit("filechooser", denied)
  const deniedId = events.filter((event) => event.type === "filechooser.opened").at(-1).chooserId
  await assert.rejects(
    () => service.setFileChooserFiles("s1", deniedId, [path.join(root, "secret.txt")]),
    (error) => error.code === "browser_upload_path_denied"
  )
  assert.equal(denied.files, null)

  const multi = chooser(true)
  page.emit("filechooser", multi)
  const multiId = events.filter((event) => event.type === "filechooser.opened").at(-1).chooserId
  const result = await service.setFileChooserFiles("s1", multiId, [
    path.join(uploads, "a.pdf"),
    path.join(uploads, "b.pdf"),
  ])
  assert.deepEqual(result, { ok: true, cancelled: false })
  assert.equal(multi.files.length, 2)

  const cancelled = chooser(false)
  page.emit("filechooser", cancelled)
  const cancelledId = events.filter((event) => event.type === "filechooser.opened").at(-1).chooserId
  assert.deepEqual(await service.setFileChooserFiles("s1", cancelledId, []), {
    ok: true,
    cancelled: true,
  })
  assert.equal(cancelled.files, null)

  // A closed page drops its chooser.
  page.emit("filechooser", chooser(false))
  const closedId = events.filter((event) => event.type === "filechooser.opened").at(-1).chooserId
  page.emit("close")
  await assert.rejects(
    () => service.setFileChooserFiles("s1", closedId, []),
    (error) => error.code === "browser_file_chooser_not_found"
  )
})

test("sessions without upload roots never intercept file choosers", async (t) => {
  const { service, chromium, events } = await fixture(t)
  await service.createSession({ id: "s1" })
  const page = chromium.launches[0].context._pages[0]
  assert.equal(page.listenerCount("filechooser"), 0)
  assert.equal(
    events.some((event) => event.type === "filechooser.opened"),
    false
  )
  await assert.rejects(
    () => service.setFileChooserFiles("s1", "x", []),
    (error) => error.code === "browser_file_chooser_not_found"
  )
})

test("cookies: set is privileged and never echoed, list returns metadata only, clear by domain", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1" })
  const context = chromium.launches[0].context
  const result = await service.setCookies("s1", [
    {
      name: "sid",
      value: "top-secret-1",
      domain: ".example.com",
      secure: true,
      sameSite: "no_restriction",
    },
    { name: "pref", value: "top-secret-2", domain: "app.example.com", sameSite: "none" },
    { name: "reject-me", value: "x", domain: "example.com" },
    {
      name: "other",
      value: "top-secret-3",
      domain: "other.test",
      expires: 1900000000,
      httpOnly: true,
      sameSite: "Strict",
    },
  ])
  assert.deepEqual(result, { set: 3, skipped: 1, acceptedIndexes: [0, 1, 3] })
  assert.doesNotMatch(JSON.stringify(result), /top-secret/)
  assert.deepEqual(context.cookieJar[0], {
    name: "sid",
    value: "top-secret-1",
    domain: ".example.com",
    path: "/",
    expires: -1,
    secure: true,
    httpOnly: false,
    sameSite: "None",
  })
  // SameSite=None without Secure would be rejected by Chromium: it degrades to Lax.
  assert.equal(context.cookieJar[1].sameSite, "Lax")

  const listed = await service.listCookies("s1", { domain: "example.com" })
  assert.deepEqual(
    listed.cookies.map((cookie) => cookie.name),
    ["sid", "pref"]
  )
  assert.doesNotMatch(JSON.stringify(listed), /top-secret/)
  assert.equal("value" in listed.cookies[0], false)
  assert.equal((await service.listCookies("s1")).cookies.length, 3)

  assert.deepEqual(await service.clearCookies("s1", { domain: "example.com" }), { cleared: 2 })
  assert.ok(context.clearFilter.domain.test("app.example.com"))
  assert.equal(context.clearFilter.domain.test("notexample.com"), false)
  assert.deepEqual(
    context.cookieJar.map((cookie) => cookie.name),
    ["other"]
  )
  assert.deepEqual(await service.clearCookies("s1"), { cleared: 1 })
  await assert.rejects(
    () => service.setCookies("s1", [{ name: "a", value: "b" }]),
    (error) => error.code === "browser_cookie_invalid"
  )
})

test("detects login forms with opaque refs and fills only same-origin forms", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1" })
  const page = chromium.launches[0].context._pages[0]
  await page.goto("https://login.example.com/signin")
  const iframe = new FakeFrame(page, "https://evil.example.net/frame")
  iframe.loginForms = [{ key: "lf1", hasUsername: true }]
  const evilPassword = new FakeElement()
  iframe.loginElements.set("lf1:p", evilPassword)
  page.childFrames = [iframe]
  page.mainFrame.loginForms = [{ key: "lf1", hasUsername: true }]
  const username = new FakeElement()
  const password = new FakeElement()
  page.mainFrame.loginElements.set("lf1:u", username)
  page.mainFrame.loginElements.set("lf1:p", password)

  const detected = await service.detectLoginForms("s1")
  assert.equal(detected.forms.length, 2)
  assert.deepEqual(Object.keys(detected.forms[0]).sort(), [
    "origin",
    "passwordRef",
    "ref",
    "usernameRef",
  ])
  assert.equal(detected.forms[0].origin, "https://login.example.com")
  assert.equal(detected.forms[1].origin, "https://evil.example.net")
  assert.notEqual(detected.forms[0].passwordRef, "lf1:p")

  const filled = await service.fillCredential("s1", {
    username: "ada@example.com",
    password: "correct horse",
  })
  assert.deepEqual(filled, { filled: true, username: "ada@example.com" })
  assert.doesNotMatch(JSON.stringify(filled), /correct horse/)
  assert.deepEqual(username.filled, ["ada@example.com"])
  assert.deepEqual(password.filled, ["correct horse"])
  assert.deepEqual(evilPassword.filled, [])
  assert.equal(password.disposed, true)
  assert.equal(service.sessions.get("s1").humanKeyboardInputOccurred, true)

  page.mainFrame.loginForms = []
  // Only the cross-origin iframe has a form: nothing is filled.
  assert.deepEqual(await service.fillCredential("s1", { username: "a", password: "b" }), {
    filled: false,
    username: null,
    reason: "origin_mismatch",
  })
  assert.deepEqual(evilPassword.filled, [])
  page.childFrames = []
  assert.deepEqual(await service.fillCredential("s1", { username: "a", password: "b" }), {
    filled: false,
    username: null,
    reason: "no_login_form",
  })
  await assert.rejects(
    () => service.fillCredential("s1", { username: "a", password: "" }),
    (error) => error.code === "browser_credential_invalid"
  )
})

test("credential capture publishes one sensitive credential.submitted per submission", async (t) => {
  const { service, chromium, events } = await fixture(t, { now: () => 1_000 })
  await service.createSession({ id: "s1" })
  const context = chromium.launches[0].context
  const page = context._pages[0]
  await page.goto("https://login.example.com/")
  const binding = context.bindings.get(CREDENTIAL_BINDING)
  const source = { frame: page.mainFrame, page }
  binding(source, { username: "ada", password: "pw-1" })
  binding(source, { username: "ada", password: "pw-1" })
  binding(source, { username: "ada", password: "" })
  binding({ frame: { url: () => "file:///x" }, page }, { username: "a", password: "b" })
  binding(source, { username: 7, password: "pw-2" })
  const submitted = events.filter((event) => event.type === "credential.submitted")
  assert.deepEqual(submitted, [
    {
      kind: "browser.event",
      type: "credential.submitted",
      sessionId: "s1",
      pageId: pageIdOf(service, "s1", page),
      origin: "https://login.example.com",
      username: "ada",
      password: "pw-1",
      sensitive: true,
    },
    {
      kind: "browser.event",
      type: "credential.submitted",
      sessionId: "s1",
      pageId: pageIdOf(service, "s1", page),
      origin: "https://login.example.com",
      username: "",
      password: "pw-2",
      sensitive: true,
    },
  ])
})

test("the capture script hides the binding before page scripts run", () => {
  assert.match(CREDENTIAL_CAPTURE_SCRIPT, /delete window\[name\]/)
  assert.match(CREDENTIAL_CAPTURE_SCRIPT, new RegExp(CREDENTIAL_BINDING))
})

test("local viewport resizing follows tall, wide and small pane content areas", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1" })
  const page = chromium.launches[0].context._pages[0]
  for (const viewport of [
    { width: 830, height: 1450 },
    { width: 1920, height: 1080 },
    { width: 600, height: 150 },
  ]) {
    await service.emulate("s1", { viewport })
    assert.deepEqual(page.viewport, viewport)
  }
  for (const viewport of [
    { width: 0, height: 100 },
    { width: 100, height: -1 },
  ]) {
    await assert.rejects(() => service.emulate("s1", { viewport }), {
      code: "browser_session_option_invalid",
    })
  }
})

test("local pane density changes rendering resolution without changing CSS layout", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1" })
  const context = chromium.launches[0].context
  await service.emulate("s1", { viewport: { width: 830, height: 1450, deviceScaleFactor: 2 } })
  assert.deepEqual(context._pages[0].viewport, { width: 830, height: 1450 })
  assert.ok(
    context.cdpSessions.some(({ cdp }) =>
      cdp.commands.some(
        ([method, args]) =>
          method === "Emulation.setDeviceMetricsOverride" &&
          args.width === 830 &&
          args.height === 1450 &&
          args.deviceScaleFactor === 2 &&
          args.mobile === false
      )
    )
  )
  for (const deviceScaleFactor of [0, -1, 5, Infinity, NaN, "2"]) {
    await assert.rejects(
      () =>
        service.emulate("s1", {
          viewport: { width: 830, height: 1450, deviceScaleFactor },
        }),
      { code: "browser_option_invalid" }
    )
  }
})

test("fit-to-width reports the applied zoom and manual zoom disables automatic fitting", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1" })
  const page = chromium.launches[0].context._pages[0]
  page.evaluate = async (fn) => (fn.name === "fitPageToWidth" ? { zoom: 840 / 1280 } : undefined)
  await service.emulate("s1", { viewport: { width: 840, height: 1370, fitToWidth: true } })
  let [summary] = await service.listPages("s1")
  assert.equal(summary.zoom, 840 / 1280)
  assert.equal(summary.fitToWidth, true)
  await service.setZoom("s1", 0.8)
  ;[summary] = await service.listPages("s1")
  assert.equal(summary.zoom, 0.8)
  assert.equal(summary.fitToWidth, false)
})

test("a late automatic fit cannot overwrite a newer manual zoom", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "s1" })
  const session = service.sessions.get("s1")
  const record = session.pages.get(session.activePageId)
  record.fitToWidth = true
  let finish
  record.page.evaluate = (fn) =>
    fn.name === "fitPageToWidth"
      ? new Promise((resolve) => {
          finish = resolve
        })
      : Promise.resolve()
  const fit = service.applyFitToWidth(session, record)
  await service.setZoom("s1", 0.8)
  finish({ zoom: 0.65625 })
  await fit
  assert.equal(record.zoom, 0.8)
  assert.equal(record.fitToWidth, false)
})

test("local Chromium launches at the pane's render density, which only local sessions accept", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "retina", deviceScaleFactor: 2 })
  assert.ok(chromium.launches[0].options.args.includes("--force-device-scale-factor=2"))
  await service.closeSession("retina")
  await service.createSession({ id: "standard" })
  assert.ok(!chromium.launches[1].options.args.some((arg) => arg.startsWith("--force-device")))
  for (const deviceScaleFactor of [0, 0.5, 5, Infinity, NaN, "2"]) {
    await assert.rejects(() => service.createSession({ id: "bad", deviceScaleFactor }), {
      code: "browser_session_option_invalid",
    })
  }
  await assert.rejects(
    () =>
      service.createSession({
        id: "chrome",
        kind: "user-chrome",
        cdpEndpoint: "ws://127.0.0.1:9222/devtools/browser/x",
        deviceScaleFactor: 2,
      }),
    { code: "browser_session_option_invalid" }
  )
})

test("local screencast streams Chromium's own Retina frames in the frame's CSS coordinate space", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1", deviceScaleFactor: 2 })
  const context = chromium.launches[0].context
  await service.emulate("s1", { viewport: { width: 830, height: 1450, deviceScaleFactor: 2 } })
  const frames = []
  await service.startScreencast("s1", (frame) => frames.push(frame))
  const cdp = context.cdpSessions.at(-1).cdp
  const [, options] = cdp.commands.find(([method]) => method === "Page.startScreencast")
  assert.equal(options.maxWidth, 1660)
  assert.equal(options.maxHeight, 2900)
  assert.ok(options.quality >= 80)
  const retina = Buffer.from("1660x2900-jpeg")
  // Chromium painted at the old size; the page was resized before the frame
  // was published. The header must describe the frame, not the new viewport.
  await context._pages[0].setViewportSize({ width: 500, height: 1000 })
  cdp.emit("Page.screencastFrame", {
    data: retina.toString("base64"),
    sessionId: 1,
    metadata: { deviceWidth: 830, deviceHeight: 1450 },
  })
  await tick()
  assert.equal(frames.length, 1)
  assert.equal(frames[0].readUInt16BE(8), 830)
  assert.equal(frames[0].readUInt16BE(10), 1450)
  assert.deepEqual(frames[0].subarray(24), retina)
  // No second capture per frame: the screencast frame is the picture.
  for (const { cdp: session } of context.cdpSessions) {
    assert.ok(!session.commands.some(([method]) => method === "Page.captureScreenshot"))
  }
})

test("an older resize cannot retire the stream of a newly activated page", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "resize-race" })
  const session = service.sessions.get("resize-race")
  const originalId = session.activePageId
  const page = session.pages.get(originalId).page
  const other = await service.createPage(session.id, "about:blank", { activate: false })
  await service.startScreencast(session.id, () => {})
  let entered, release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const started = new Promise((resolve) => {
    entered = resolve
  })
  const resize = page.setViewportSize.bind(page)
  page.setViewportSize = async (viewport) => {
    entered()
    await gate
    await resize(viewport)
  }
  const pending = service.emulate(session.id, {
    pageId: originalId,
    viewport: { width: 800, height: 600 },
    synchronizeFrame: true,
  })
  await started
  await service.activatePage(session.id, other.id)
  release()
  await assert.rejects(pending, { code: "browser_page_not_active" })
  assert.equal(session.screencast.pageId, other.id)
})

test("consumer stop preserves pages and rejects an older subscription's stop", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "consumer-stop" })
  const session = service.sessions.get("consumer-stop")
  const pageId = session.activePageId
  await service.startScreencast(session.id, () => {}, { streamId: "old" })
  await service.startScreencast(session.id, () => {}, { streamId: "new" })
  assert.equal(await service.stopScreencastConsumer(session.id, "old"), false)
  assert.equal(session.screencast.pageId, pageId)
  assert.equal(await service.stopScreencastConsumer(session.id, "new"), true)
  assert.equal(session.screencast, null)
  assert.equal(session.screencastRequest, null)
  assert.ok(session.pages.has(pageId))
  await service.retargetScreencast(session)
  assert.equal(session.screencast, null)
})

test("consumer retirement rejects a start that arrives after cancellation", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "cancel-before-start" })
  await service.stopScreencastConsumer("cancel-before-start", "cancelled")
  await service.startScreencast("cancel-before-start", () => {}, { streamId: "cancelled" })
  assert.equal(service.sessions.get("cancel-before-start").screencast, null)
})

test("an extension restart cannot resurrect a retired consumer", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "restart-stop" })
  const session = service.sessions.get("restart-stop")
  await service.startScreencast(session.id, () => {}, { streamId: "old" })
  let entered, release
  const started = new Promise((resolve) => {
    entered = resolve
  })
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const close = session.context.close.bind(session.context)
  session.context.close = async () => {
    entered()
    await gate
    await close()
  }
  const restarting = service.restartLocalSession(session, [])
  await started
  await service.stopScreencastConsumer(session.id, "old")
  release()
  await restarting
  assert.equal(session.screencastRequest, null)
  assert.equal(session.screencast, null)
})

test("an extension restart attaches the newest subscription accepted while closing", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "restart-replace" })
  const session = service.sessions.get("restart-replace")
  await service.startScreencast(session.id, () => {}, { streamId: "old" })
  let entered, release
  const started = new Promise((resolve) => {
    entered = resolve
  })
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const close = session.context.close.bind(session.context)
  session.context.close = async () => {
    entered()
    await gate
    await close()
  }
  const restarting = service.restartLocalSession(session, [])
  await started
  const newest = () => {}
  await service.startScreencast(session.id, newest, { streamId: "new" })
  release()
  await restarting
  assert.equal(session.screencastRequest.streamId, "new")
  assert.equal(session.screencastRequest.onFrame, newest)
  assert.ok(session.screencast)
})

test("live viewport density updates the existing CDP stream and reset restores launch density", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "live-density", deviceScaleFactor: 2 })
  const session = service.sessions.get("live-density")
  await service.startScreencast(session.id, () => {}, { streamId: "viewer" })
  const state = session.screencast
  state.cdp.emit("Page.screencastFrame", {
    sessionId: 42,
    data: Buffer.from("old-density").toString("base64"),
  })
  await tick()
  const oldSequence = session.screencastSequence
  await service.emulate(session.id, { viewport: { width: 800, height: 600, deviceScaleFactor: 1 } })
  assert.equal(session.screencast, state)
  assert.equal(state.options.maxWidth, 800)
  assert.equal(state.options.maxHeight, 600)
  assert.equal(await service.ackScreencastFrame(session.id, oldSequence), false)
  await service.emulate(session.id, { viewport: { width: 800, height: 600, deviceScaleFactor: 2 } })
  assert.equal(state.options.maxWidth, 1600)
  assert.equal(state.options.maxHeight, 1200)
  await service.emulate(session.id, { reset: true })
  assert.equal(state.options.maxWidth, 2560)
  assert.equal(state.options.maxHeight, 1440)
  assert.equal(session.screencastRequest.streamId, "viewer")
  assert.deepEqual(
    state.cdp.commands
      .filter(([method]) => method === "Page.startScreencast")
      .map(([, options]) => [options.maxWidth, options.maxHeight]),
    [
      [2560, 1440],
      [800, 600],
      [1600, 1200],
      [2560, 1440],
    ]
  )
  assert.equal(state.cdp.commands.filter(([method]) => method === "Page.stopScreencast").length, 3)
  assert.equal(session.screencast.cdp, state.cdp)
  assert.equal(state.cdp.detached, false)
})

test("a late live resize does not update the new active page's capture bounds", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "live-resize-race", deviceScaleFactor: 2 })
  const session = service.sessions.get("live-resize-race")
  const originalId = session.activePageId
  const page = session.pages.get(originalId).page
  const other = await service.createPage(session.id, "about:blank", { activate: false })
  await service.startScreencast(session.id, () => {})
  let entered, release
  const started = new Promise((resolve) => {
    entered = resolve
  })
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const resize = page.setViewportSize.bind(page)
  page.setViewportSize = async (viewport) => {
    entered()
    await gate
    await resize(viewport)
  }
  const pending = service.emulate(session.id, {
    pageId: originalId,
    viewport: { width: 800, height: 600, deviceScaleFactor: 1 },
  })
  await started
  await service.activatePage(session.id, other.id)
  const active = session.screencast
  const options = { ...active.options }
  release()
  await pending
  assert.equal(session.screencast, active)
  assert.deepEqual(active.options, options)
})

test("switching pages during a live capture restart cannot restart the old page", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "capture-restart-race", deviceScaleFactor: 2 })
  const session = service.sessions.get("capture-restart-race")
  const other = await service.createPage(session.id, "about:blank", { activate: false })
  await service.startScreencast(session.id, () => {})
  const old = session.screencast
  let entered, release
  const started = new Promise((resolve) => {
    entered = resolve
  })
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const send = old.cdp.send.bind(old.cdp)
  let stopped = false
  old.cdp.send = async (method, params) => {
    if (method === "Page.stopScreencast" && !stopped) {
      stopped = true
      entered()
      await gate
    }
    return send(method, params)
  }
  const resizing = service.emulate(session.id, {
    viewport: { width: 800, height: 600, deviceScaleFactor: 1 },
  })
  await started
  const switching = service.activatePage(session.id, other.id)
  release()
  await Promise.all([resizing, switching])
  assert.equal(session.screencast.pageId, other.id)
  assert.equal(old.cdp.commands.filter(([method]) => method === "Page.startScreencast").length, 1)
  assert.equal(old.cdp.detached, true)
})

test("a frame the consumer fails to take is acknowledged so the next frame still flows", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1" })
  const frames = []
  let fail = true
  await service.startScreencast("s1", (frame) => {
    if (fail) {
      fail = false
      throw new Error("consumer gone")
    }
    frames.push(frame)
  })
  const cdp = chromium.launches[0].context.cdpSessions.at(-1).cdp
  cdp.emit("Page.screencastFrame", { sessionId: 1, data: Buffer.from("a").toString("base64") })
  await tick()
  assert.equal(frames.length, 0)
  assert.ok(
    cdp.commands.some(
      ([method, args]) => method === "Page.screencastFrameAck" && args.sessionId === 1
    )
  )
  cdp.emit("Page.screencastFrame", { sessionId: 2, data: Buffer.from("b").toString("base64") })
  await tick()
  assert.equal(frames.length, 1)
  assert.deepEqual(frames[0].subarray(24), Buffer.from("b"))
})

test("a frame painted before the consumer's ACK is published right after it", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1" })
  const frames = []
  await service.startScreencast("s1", (frame) => frames.push(frame))
  const cdp = chromium.launches[0].context.cdpSessions.at(-1).cdp
  cdp.emit("Page.screencastFrame", { sessionId: 1, data: Buffer.from("1").toString("base64") })
  await tick()
  cdp.emit("Page.screencastFrame", { sessionId: 2, data: Buffer.from("2").toString("base64") })
  cdp.emit("Page.screencastFrame", { sessionId: 3, data: Buffer.from("3").toString("base64") })
  await tick()
  assert.equal(frames.length, 1)
  // Chromium keeps painting while the consumer holds frame 1.
  for (const sessionId of [2, 3]) {
    assert.ok(
      cdp.commands.some(
        ([method, args]) => method === "Page.screencastFrameAck" && args.sessionId === sessionId
      )
    )
  }
  await service.ackScreencastFrame("s1", frames[0].readUInt32BE(4))
  await tick()
  // Only the newest waiting frame is published.
  assert.equal(frames.length, 2)
  assert.deepEqual(frames[1].subarray(24), Buffer.from("3"))
})

test("fit-to-width is re-checked after painted frames without holding them back", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1" })
  const context = chromium.launches[0].context
  const page = context._pages[0]
  let fits = 0
  let finishFit
  page.evaluate = (fn) => {
    if (fn.name !== "fitPageToWidth") return Promise.resolve()
    fits += 1
    return new Promise((resolve) => {
      finishFit = resolve
    })
  }
  const session = service.sessions.get("s1")
  const record = session.pages.get(session.activePageId)
  record.fitToWidth = true
  const frames = []
  await service.startScreencast("s1", (frame) => frames.push(frame))
  const cdp = context.cdpSessions.at(-1).cdp
  cdp.emit("Page.screencastFrame", { sessionId: 1, data: Buffer.from("a").toString("base64") })
  await tick()
  // Published at once, while no layout check has even started.
  assert.equal(frames.length, 1)
  assert.equal(fits, 0)
  await service.ackScreencastFrame("s1", frames[0].readUInt32BE(4))
  cdp.emit("Page.screencastFrame", { sessionId: 2, data: Buffer.from("b").toString("base64") })
  await tick(200)
  assert.equal(frames.length, 2)
  // Two frames inside one interval: one layout check.
  assert.equal(fits, 1)
  // Damage while that check runs earns exactly one trailing check.
  await service.ackScreencastFrame("s1", frames[1].readUInt32BE(4))
  cdp.emit("Page.screencastFrame", { sessionId: 3, data: Buffer.from("c").toString("base64") })
  await tick()
  finishFit({ zoom: 0.75 })
  await tick(200)
  assert.equal(fits, 2)
  assert.equal(record.zoom, 0.75)
  // A deferred full measure is followed up without any further paint.
  finishFit({ zoom: 0.75, pending: true })
  await tick(200)
  assert.equal(fits, 3)
  finishFit({ zoom: 1, pending: false })
  await tick(200)
  assert.equal(fits, 3)
  assert.equal(record.zoom, 1)
})

test("input reuses one CDP session per page so events arrive in order", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1" })
  const context = chromium.launches[0].context
  const before = context.cdpSessions.length
  const press = { type: "mousePressed", x: 1, y: 1, button: "left", clickCount: 1 }
  const release = { ...press, type: "mouseReleased" }
  await Promise.all([
    service.dispatchInput("s1", { kind: "mouse", payload: press }),
    service.dispatchInput("s1", { kind: "mouse", payload: release }),
    service.dispatchInput("s1", { kind: "key", payload: { type: "keyDown", key: "a", text: "a" } }),
  ])
  const created = context.cdpSessions.slice(before)
  assert.equal(created.length, 1)
  assert.deepEqual(
    created[0].cdp.commands.map(([method, args]) => [method, args.type]),
    [
      ["Input.dispatchMouseEvent", "mousePressed"],
      ["Input.dispatchMouseEvent", "mouseReleased"],
      ["Input.dispatchKeyEvent", "keyDown"],
    ]
  )
  assert.equal(created[0].cdp.detached, false)
  await assert.rejects(() => service.dispatchInput("s1", { kind: "touch", payload: {} }), {
    code: "browser_input_invalid",
  })
})

test("emulate applies page-scoped overrides and reset drops them", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1" })
  const context = chromium.launches[0].context
  const page = context._pages[0]
  await page.goto("https://maps.example.com/")
  const result = await service.emulate("s1", {
    device: "Pixel 7",
    colorScheme: "dark",
    locale: "de-DE",
    timezone: "Europe/Berlin",
    geolocation: { latitude: 52.52, longitude: 13.405 },
    offline: true,
  })
  assert.deepEqual(result.applied, [
    "viewport",
    "device",
    "userAgent",
    "locale",
    "timezone",
    "colorScheme",
    "geolocation",
    "offline",
  ])
  assert.deepEqual(page.viewport, { width: 412, height: 839 })
  assert.deepEqual(page.media, [{ colorScheme: "dark" }])
  const emulation = context.cdpSessions.find(({ cdp }) =>
    cdp.commands.some(([method]) => method === "Emulation.setUserAgentOverride")
  ).cdp
  assert.deepEqual(
    emulation.commands.map(([method]) => method),
    [
      "Emulation.setDeviceMetricsOverride",
      "Emulation.setTouchEmulationEnabled",
      "Emulation.setUserAgentOverride",
      "Emulation.setLocaleOverride",
      "Emulation.setTimezoneOverride",
      "Emulation.setGeolocationOverride",
      "Network.emulateNetworkConditions",
    ]
  )
  assert.deepEqual(context.permissions, [[["geolocation"], { origin: "https://maps.example.com" }]])
  assert.deepEqual(await service.emulate("s1", { reset: true }), { ok: true, applied: ["reset"] })
  assert.equal(emulation.detached, true)
  assert.deepEqual(page.viewport, { width: 1280, height: 720 })

  for (const [options, code] of [
    [{ device: "Nokia 3310" }, "browser_device_unknown"],
    [{ timezone: "Mars/Olympus" }, "browser_option_invalid"],
    [{ locale: "not a locale!!" }, "browser_option_invalid"],
    [{ colorScheme: "sepia" }, "browser_option_invalid"],
    [{ geolocation: { latitude: 200, longitude: 0 } }, "browser_option_invalid"],
    [{ offline: "yes" }, "browser_option_invalid"],
  ]) {
    await assert.rejects(
      () => service.emulate("s1", options),
      (error) => error.code === code,
      JSON.stringify(options)
    )
  }
})

test("storage get/set/clear operate on the page origin; loopback origins return values", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1" })
  const page = chromium.launches[0].context._pages[0]
  await page.goto("http://localhost:3000/")
  assert.deepEqual(await service.storageSet("s1", { area: "local", key: "theme", value: "dark" }), {
    origin: "http://localhost:3000",
    key: "theme",
  })
  await service.storageSet("s1", { area: "local", key: "obj", value: { a: 1 } })
  assert.deepEqual(await service.storageGet("s1", { area: "local", key: "theme" }), {
    origin: "http://localhost:3000",
    key: "theme",
    value: "dark",
  })
  assert.deepEqual(await service.storageGet("s1", { area: "local" }), {
    origin: "http://localhost:3000",
    entries: { theme: "dark", obj: '{"a":1}' },
  })
  assert.deepEqual(await service.storageGet("s1", { area: "session" }), {
    origin: "http://localhost:3000",
    entries: {},
  })
  assert.deepEqual(await service.storageClear("s1", { area: "local" }), {
    origin: "http://localhost:3000",
    cleared: 2,
  })
  await assert.rejects(
    () => service.storageGet("s1", { area: "cookies" }),
    (error) => error.code === "browser_storage_invalid"
  )
  await assert.rejects(
    () => service.storageSet("s1", { area: "local", key: "" }),
    (error) => error.code === "browser_storage_invalid"
  )
  page.mainFrame.storageThrows = true
  await assert.rejects(
    () => service.storageGet("s1", { area: "local" }),
    (error) => error.code === "browser_storage_unavailable"
  )
})

test("isLoopbackOrigin accepts 127/8, ::1, localhost and *.localhost only", () => {
  for (const origin of [
    "http://localhost:3000",
    "http://LOCALHOST",
    "http://app.localhost:5173",
    "http://127.0.0.1:8080",
    "http://127.10.20.30",
    "http://[::1]:4000",
  ]) {
    assert.equal(isLoopbackOrigin(origin), true, origin)
  }
  for (const origin of [
    "https://app.example.com",
    "http://localhost.example.com",
    "http://128.0.0.1",
    "http://127.0.0.1.nip.io",
    "http://[::2]",
    "http://10.0.0.1",
    "null",
    undefined,
  ]) {
    assert.equal(isLoopbackOrigin(origin), false, String(origin))
  }
})

test("storage.get withholds values on non-loopback origins and returns keys only", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1" })
  const page = chromium.launches[0].context._pages[0]
  await page.goto("https://app.example.com/")
  await service.storageSet("s1", { area: "local", key: "token", value: "top-secret-token" })
  await service.storageSet("s1", { area: "local", key: "theme", value: "dark" })

  const all = await service.storageGet("s1", { area: "local" })
  assert.deepEqual(all, {
    origin: "https://app.example.com",
    keys: ["token", "theme"],
    entries: { token: null, theme: null },
    valuesWithheld: true,
  })
  assert.doesNotMatch(JSON.stringify(all), /top-secret|dark/)

  assert.deepEqual(await service.storageGet("s1", { area: "local", key: "token" }), {
    origin: "https://app.example.com",
    key: "token",
    value: null,
    exists: true,
    valuesWithheld: true,
  })
  assert.deepEqual(await service.storageGet("s1", { area: "local", key: "missing" }), {
    origin: "https://app.example.com",
    key: "missing",
    value: null,
    exists: false,
    valuesWithheld: true,
  })
})

test("storage.get is refused for user-chrome sessions", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({
    id: "uc",
    kind: "user-chrome",
    cdpEndpoint: "ws://127.0.0.1:9222/devtools/browser/abc",
  })
  const page = chromium.connections[0].context._pages.at(-1)
  await page.goto("http://localhost:3000/")
  await assert.rejects(
    () => service.storageGet("uc", { area: "local" }),
    (error) => error.code === "browser_feature_unsupported"
  )
})

test("evaluate is refused after human keyboard input or a credential fill", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "typed" })
  await chromium.launches[0].context._pages[0].goto("http://localhost:3000/")
  assert.equal((await service.evaluate("typed", "1 + 1")).ok, true)
  await service.dispatchInput("typed", {
    kind: "key",
    payload: { type: "keyDown", key: "a" },
  })
  await assert.rejects(
    () => service.evaluate("typed", "document.body.innerHTML"),
    (error) => error.code === "browser_human_input_required"
  )

  await service.closeSession("typed")
  await service.createSession({ id: "filled" })
  const page = chromium.launches[1].context._pages[0]
  await page.goto("http://localhost:3000/login")
  page.mainFrame.loginForms = [{ key: "lf1", hasUsername: false }]
  page.mainFrame.loginElements.set("lf1:p", new FakeElement())
  assert.equal((await service.fillCredential("filled", { password: "pw" })).filled, true)
  await assert.rejects(
    () => service.evaluate("filled", "document.querySelector('input').value"),
    (error) => error.code === "browser_human_input_required"
  )
})

function fakeExchange({ url, headers, responseHeaders, body, status = 200 }) {
  const request = {
    url: () => url,
    method: () => "POST",
    isNavigationRequest: () => false,
    allHeaders: async () => headers,
  }
  return {
    request: () => request,
    status: () => status,
    ok: () => status < 400,
    allHeaders: async () => responseHeaders,
    body: async () => body,
  }
}

test("network.request returns redacted headers and a truncated body", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1" })
  const page = chromium.launches[0].context._pages[0]
  page.emit(
    "response",
    fakeExchange({
      url: "https://api.example.com/v1/items?page=2",
      headers: { Authorization: "Bearer abc", cookie: "sid=1", accept: "application/json" },
      responseHeaders: { "set-cookie": "sid=2", "content-type": "application/json" },
      body: Buffer.alloc(70 * 1024, "x"),
    })
  )
  const [entry] = await service.readNetwork("s1")
  assert.equal(entry.id, "r1")
  const details = await service.networkRequest("s1", entry.id)
  assert.equal(details.url, "https://api.example.com/v1/items?page=2")
  assert.equal(details.method, "POST")
  assert.equal(details.status, 200)
  assert.deepEqual(details.requestHeaders, {
    Authorization: "[REDACTED]",
    cookie: "[REDACTED]",
    accept: "application/json",
  })
  assert.deepEqual(details.responseHeaders, {
    "set-cookie": "[REDACTED]",
    "content-type": "application/json",
  })
  assert.equal(details.truncated, true)
  assert.equal(details.body.length, 64 * 1024)
  assert.equal(details.bodyEncoding, "utf8")
  await assert.rejects(
    () => service.networkRequest("s1", "r999"),
    (error) => error.code === "browser_request_not_found"
  )

  // After imported cookies were set, bodies are withheld (the query stays).
  await service.setCookies("s1", [{ name: "sid", value: "v", domain: ".example.com" }])
  const afterCookies = await service.networkRequest("s1", entry.id)
  assert.equal(afterCookies.url, "https://api.example.com/v1/items?page=2")
  assert.equal(afterCookies.body, null)
  assert.equal(afterCookies.bodyEncoding, null)
  assert.equal(afterCookies.bodyRedacted, true)
  assert.deepEqual(afterCookies.requestHeaders, details.requestHeaders)

  // After human keyboard input the body and query are withheld.
  service.sessions.get("s1").humanKeyboardInputOccurred = true
  const redacted = await service.networkRequest("s1", entry.id)
  assert.equal(redacted.url, "https://api.example.com/v1/items")
  assert.equal(redacted.body, null)
  assert.equal(redacted.bodyRedacted, true)
})

test("imported cookies mark the profile so later sessions on it withhold bodies until an unscoped clear", async (t) => {
  const { service, chromium, root } = await fixture(t)
  const marker = path.join(root, "profiles", "default", COOKIES_IMPORTED_MARKER)
  const bodyOf = async (sessionId) => {
    const page = chromium.launches.at(-1).context._pages[0]
    page.emit(
      "response",
      fakeExchange({
        url: "https://api.example.com/me",
        headers: {},
        responseHeaders: { "content-type": "application/json" },
        body: Buffer.from('{"account":"private"}'),
      })
    )
    const entries = await service.readNetwork(sessionId)
    return service.networkRequest(sessionId, entries.at(-1).id)
  }

  await service.createSession({ id: "s1" })
  assert.equal((await bodyOf("s1")).body, '{"account":"private"}')
  await assert.rejects(() => fs.stat(marker), { code: "ENOENT" })
  // An empty import sets nothing and writes no marker.
  await service.setCookies("s1", [])
  await assert.rejects(() => fs.stat(marker), { code: "ENOENT" })
  await service.setCookies("s1", [{ name: "sid", value: "v", domain: ".example.com" }])
  assert.equal((await fs.stat(marker)).isFile(), true)
  assert.equal((await fs.stat(marker)).mode & 0o777, 0o600)
  await service.closeSession("s1")

  // A new session on the same profile inherits the withholding.
  await service.createSession({ id: "s2" })
  const inherited = await bodyOf("s2")
  assert.equal(inherited.body, null)
  assert.equal(inherited.bodyRedacted, true)
  // A domain-scoped clear leaves other imported cookies, so the marker stays.
  await service.clearCookies("s2", { domain: "example.com" })
  assert.equal((await fs.stat(marker)).isFile(), true)
  // An unscoped clear removes every cookie and the marker; this session keeps
  // withholding because it may hold responses captured while authenticated.
  await service.clearCookies("s2")
  await assert.rejects(() => fs.stat(marker), { code: "ENOENT" })
  assert.equal((await bodyOf("s2")).bodyRedacted, true)
  await service.closeSession("s2")

  await service.createSession({ id: "s3" })
  assert.equal((await bodyOf("s3")).body, '{"account":"private"}')
  await service.closeSession("s3")

  // The marker is per profile: another profile is unaffected.
  await service.createSession({ id: "s4" })
  await service.setCookies("s4", [{ name: "sid", value: "v", domain: ".example.com" }])
  await service.closeSession("s4")
  await service.createSession({ id: "w1", profileId: "work" })
  assert.equal((await bodyOf("w1")).body, '{"account":"private"}')
  await service.closeSession("w1")
  await service.createSession({ id: "s5" })
  assert.equal((await bodyOf("s5")).bodyRedacted, true)
})

test("user-chrome attaches over CDP, opens agent tabs in a new window, and finalize closes only them", async (t) => {
  const { service, chromium, events } = await fixture(t)
  const summary = await service.createSession({
    id: "uc",
    kind: "user-chrome",
    cdpEndpoint: "ws://127.0.0.1:9222/devtools/browser/abc",
  })
  assert.equal(summary.kind, "user-chrome")
  assert.equal(summary.profileId, null)
  assert.equal(summary.pages.length, 1)
  const [connection] = chromium.connections
  assert.deepEqual(connection.options, { timeout: 120_000 })
  const userTabs = connection.context._pages.slice(0, 2)
  const [control, downloads] = connection.browser.cdpSessions
  assert.deepEqual(control.commands.at(-1)[0], "Target.createTarget")
  assert.deepEqual(control.commands.at(-1)[1], { url: "about:blank", newWindow: true })
  assert.deepEqual(downloads.commands[0], [
    "Browser.setDownloadBehavior",
    { behavior: "default", eventsEnabled: true },
  ])
  // The overlay goes into agent tabs only, never the user's context.
  assert.deepEqual(connection.context.initScripts, [])
  assert.equal(connection.context.bindings.size, 0)
  const agentTab = connection.context._pages[2]
  assert.deepEqual(agentTab.initScripts, [`${OVERLAY_TRANSPORT_SCRIPT}\nwindow.__overlay = true`])
  // The pick signal is bound on that tab alone (ADR-0214).
  assert.deepEqual([...agentTab.bindings.keys()], [SELECTION_SIGNAL_BINDING])

  const second = await service.createPage("uc", "https://news.example.com/")
  assert.equal(second.url, "https://news.example.com/")
  assert.deepEqual(control.commands.at(-2), [
    "Target.activateTarget",
    { targetId: agentTab.targetId },
  ])
  assert.deepEqual(control.commands.at(-1)[1], { url: "about:blank" })

  // A popup opened by an agent tab joins the session; the user's new tab does not.
  const popup = new FakePage(connection.context)
  popup._opener = agentTab
  connection.context._pages.push(popup)
  connection.context.emit("page", popup)
  const userNewTab = new FakePage(connection.context)
  connection.context._pages.push(userNewTab)
  connection.context.emit("page", userNewTab)
  await tick()
  assert.equal((await service.listPages("uc")).length, 3)

  // Downloads from the user's own tabs are not tracked; agent-tab downloads are.
  downloads.emit("Browser.downloadWillBegin", {
    guid: "user",
    url: "https://x/a",
    suggestedFilename: "a",
    frameId: userTabs[0].targetId,
  })
  downloads.emit("Browser.downloadWillBegin", {
    guid: "agent",
    url: "https://x/b.zip",
    suggestedFilename: "b.zip",
    frameId: agentTab.targetId,
  })
  const tracked = service.listDownloads("uc")
  assert.deepEqual(
    tracked.map((item) => [item.filename, item.backend]),
    [["b.zip", "user-chrome"]]
  )
  await service.cancelDownload("uc", tracked[0].id)
  assert.deepEqual(downloads.commands.at(-1), ["Browser.cancelDownload", { guid: "agent" }])

  await assert.rejects(
    () => service.clearCookies("uc"),
    (error) => error.code === "browser_feature_unsupported"
  )
  await assert.rejects(
    () => service.setCookies("uc", []),
    (error) => error.code === "browser_feature_unsupported"
  )
  await assert.rejects(
    () =>
      service.openExtensionPage("uc", {
        extensionId: "abcdefghijklmnopabcdefghijklmnop",
        page: "popup",
        path: "p.html",
      }),
    (error) => error.code === "extensions_unsupported_backend"
  )

  assert.deepEqual(await service.finalizeTabs("uc"), { closed: 3 })
  assert.deepEqual(connection.context._pages, [...userTabs, userNewTab])
  assert.equal(
    userTabs.every((page) => !page.closed),
    true
  )

  await service.closeSession("uc")
  assert.equal(connection.browser.closed, true, "disconnects")
  assert.equal(connection.context.closed, false, "never closes the user's context")
  assert.equal(events.at(-1).type, "session.closed")
})

test("user-chrome connection failures are typed and leave no session", async (t) => {
  const { service } = await fixture(t)
  await assert.rejects(
    () =>
      service.createSession({
        id: "uc",
        kind: "user-chrome",
        cdpEndpoint: "ws://127.0.0.1:9999/devtools/browser/abc",
      }),
    (error) => error.code === "browser_user_chrome_connect_failed"
  )
  assert.equal(service.sessions.size, 0)
})

test("user-chrome sessions never capture credentials", async (t) => {
  const { service, chromium, events } = await fixture(t)
  await service.createSession({
    id: "uc",
    kind: "user-chrome",
    cdpEndpoint: "ws://127.0.0.1:9222/devtools/browser/abc",
  })
  const connection = chromium.connections[0]
  const agentTab = connection.context._pages[2]
  service.onCredentialSubmitted(
    service.sessions.get("uc"),
    { frame: { url: () => "https://login.example.com/" }, page: agentTab },
    { username: "a", password: "b" }
  )
  assert.equal(
    events.some((event) => event.type === "credential.submitted"),
    false
  )
})

test("finalize is refused for launched local Chromium", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "s1" })
  await assert.rejects(
    () => service.finalizeTabs("s1"),
    (error) => error.code === "browser_feature_unsupported"
  )
})

// ---- Element pick and Browser Adjust (ADR-0214) ------------------------------

test("the overlay's pick signal becomes an element.selected event for that page", async (t) => {
  const { service, chromium, events } = await fixture(t)
  await service.createSession({ id: "s1" })
  const context = chromium.launches[0].context
  const page = context._pages[0]
  const signal = context.bindings.get(SELECTION_SIGNAL_BINDING)
  assert.equal(typeof signal, "function")

  signal({ frame: page.mainFrame, page }, { count: 2, generation: 3 })
  // A child frame, a page the session does not hold and nonsense counts are dropped.
  signal({ frame: { url: () => "https://ads.example/" }, page }, { count: 1, generation: 4 })
  signal({ frame: page.mainFrame, page: new FakePage(context) }, { count: 1, generation: 5 })
  signal({ frame: page.mainFrame, page }, { count: 21, generation: 6 })
  signal({ frame: page.mainFrame, page }, { count: 1, generation: 0 })
  signal({ frame: page.mainFrame, page }, { count: "1", generation: "x" })

  assert.deepEqual(
    events.filter((event) => event.type === "element.selected"),
    [
      {
        kind: "browser.event",
        type: "element.selected",
        sessionId: "s1",
        pageId: pageIdOf(service, "s1", page),
        count: 2,
        generation: 1,
      },
    ]
  )
  // A reload restarts the page's counter; the forwarded one keeps growing.
  signal({ frame: page.mainFrame, page }, { count: 1, generation: 1 })
  assert.equal(events.filter((event) => event.type === "element.selected").at(-1).generation, 2)
})

test("pick ops call the overlay directly, after keyboard input and on public origins", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1" })
  const page = chromium.launches[0].context._pages[0]
  await page.goto("https://news.example.com/")
  // The gate that stops `evaluate` must not stop the user's own picker.
  service.sessions.get("s1").humanKeyboardInputOccurred = true
  const calls = []
  page.evaluate = async (fn, argument) => {
    const source = String(fn)
    calls.push([source.match(/__cognia\w+/)?.[0], argument])
    if (source.includes("__cogniaSetSelectMode")) return true
    if (source.includes("__cogniaGetSelection")) {
      return JSON.stringify({ ok: true, error: null, selections: [{ selector: "#a" }] })
    }
    return undefined
  }
  const pageId = pageIdOf(service, "s1", page)

  assert.deepEqual(
    await service.setSelectMode("s1", true, { details: "Details", collapse: "Hide", extra: 1 }),
    { ok: true, on: true }
  )
  assert.deepEqual(calls[0][1], {
    on: true,
    labels: JSON.stringify({ details: "Details", collapse: "Hide" }),
  })
  assert.deepEqual(await service.drainSelection("s1"), {
    ok: true,
    selections: [{ selector: "#a", paneId: `local:${pageId}` }],
  })
  assert.deepEqual(await service.clearSelection("s1"), { ok: true })
  assert.equal(calls.length, 3)
})

test("a page that answers nonsense, or has no overlay, fails the pick op", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1" })
  const page = chromium.launches[0].context._pages[0]
  // FakePage.evaluate answers null: the overlay is not there (yet).
  await assert.rejects(
    () => service.setSelectMode("s1", true),
    (error) => error.code === "browser_feature_unsupported"
  )
  await assert.rejects(
    () => service.drainSelection("s1"),
    (error) => error.code === "browser_feature_unsupported"
  )
  page.evaluate = async () =>
    JSON.stringify({ ok: true, selections: Array.from({ length: 21 }, () => ({})) })
  await assert.rejects(
    () => service.drainSelection("s1"),
    (error) => error.code === "browser_selection_invalid" && /item limit/.test(error.message)
  )
  page.evaluate = async () => "<html>"
  await assert.rejects(
    () => service.drainSelection("s1"),
    (error) => error.code === "browser_selection_invalid"
  )
})

test("adjust hands the overlay checked JSON and passes its JSON answer back", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s1" })
  const page = chromium.launches[0].context._pages[0]
  const seen = []
  page.evaluate = async (_fn, argument) => {
    seen.push(argument)
    return JSON.stringify({ ok: true, error: null, changes: [] })
  }
  const answer = await service.adjust("s1", "preview", {
    previewId: "p1",
    selector: "#title",
    draft: { color: "red", ignored: "x" },
  })
  assert.deepEqual(answer, {
    ok: true,
    result: JSON.stringify({ ok: true, error: null, changes: [] }),
  })
  assert.deepEqual(seen[0], {
    action: "preview",
    json: JSON.stringify({ previewId: "p1", selector: "#title", draft: { color: "red" } }),
  })
  await service.adjust("s1", "revert", { previewId: "p1", selector: "ignored" })
  assert.deepEqual(seen[1], { action: "revert", json: JSON.stringify({ previewId: "p1" }) })
  await assert.rejects(
    () => service.adjust("s1", "eval", { previewId: "p1" }),
    (error) => error.code === "browser_option_invalid"
  )
  await assert.rejects(
    () => service.adjust("s1", "preview", { previewId: "p1", selector: "" }),
    (error) => error.code === "browser_option_invalid"
  )
})

test("lifecycle subscribers preserve the event sink and failed creation releases session ownership", async (t) => {
  const { service, chromium, events } = await fixture(t)
  const observed = []
  const unsubscribe = service.subscribeEvents((event) => observed.push(event))
  service.subscribeEvents(() => {
    throw new Error("observer failure")
  })
  await service.createSession({ id: "first" })
  await service.closeSession("first")
  assert.equal(observed.at(-1).type, "session.closed")
  assert.deepEqual(observed.at(-1), events.at(-1))
  unsubscribe()
  chromium.launchPersistentContext = async () => {
    throw new Error("launch failed")
  }
  await assert.rejects(() => service.createSession({ id: "failed" }), /launch failed/)
  assert.equal(service.sessions.size, 0)
  assert.equal(service.profileOwners.size, 0)
  assert.equal(events.at(-1).type, "session.closed")
  assert.equal(events.at(-1).sessionId, "failed")
  assert.equal(events.at(-1).reason, "creation_failed")
  assert.equal(observed.at(-1).sessionId, "first", "unsubscribed listeners are not retained")
})

test("disconnect releases session ownership even when auxiliary cleanup fails", async (t) => {
  const { service, events } = await fixture(t)
  await service.createSession({ id: "disconnect" })
  service.fileBridge = {
    cleanupSession: async () => {
      throw new Error("cleanup failed")
    },
  }
  await assert.rejects(
    () => service.handleConnectionClosed(service.sessions.get("disconnect")),
    /cleanup failed/
  )
  assert.equal(service.sessions.size, 0)
  assert.equal(service.profileOwners.size, 0)
  assert.equal(events.at(-1).type, "session.closed")
  assert.equal(events.at(-1).reason, "disconnected")
})

test("capture sequences survive restart and stale ACKs cannot release a new stream", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "capture-fence" })
  const context = chromium.launches[0].context
  const frames = []
  const receive = (frame) => frames.push(frame)
  await service.startScreencast("capture-fence", receive)
  context.cdpSessions.at(-1).cdp.emit("Page.screencastFrame", {
    sessionId: 10,
    data: Buffer.from("old").toString("base64"),
  })
  await tick()
  const oldSequence = frames[0].readUInt32BE(4)
  await service.stopScreencast("capture-fence")
  await service.startScreencast("capture-fence", receive)
  context.cdpSessions.at(-1).cdp.emit("Page.screencastFrame", {
    sessionId: 20,
    data: Buffer.from("new").toString("base64"),
  })
  await tick()
  assert.ok(frames[1].readUInt32BE(4) > oldSequence)
  assert.equal(await service.ackScreencastFrame("capture-fence", oldSequence), false)
})

test("viewport synchronization returns a fence and restarts a fresh capture at unchanged dimensions", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "viewport-fence" })
  const context = chromium.launches[0].context
  const frames = []
  await service.startScreencast("viewport-fence", (frame) => frames.push(frame))
  const oldCdp = context.cdpSessions.at(-1).cdp
  oldCdp.emit("Page.screencastFrame", {
    sessionId: 10,
    data: Buffer.from("old").toString("base64"),
  })
  await tick()
  const result = await service.emulate("viewport-fence", {
    viewport: { width: 1280, height: 720 },
    synchronizeFrame: true,
  })
  assert.equal(result.frameSequence, frames[0].readUInt32BE(4))
  const nextCdp = context.cdpSessions.at(-1).cdp
  assert.notEqual(nextCdp, oldCdp)
  nextCdp.emit("Page.screencastFrame", {
    sessionId: 20,
    data: Buffer.from("new").toString("base64"),
  })
  await tick()
  assert.ok(frames.at(-1).readUInt32BE(4) > result.frameSequence)
})

test("retiring a capture releases queued frames and detaches even when stop fails", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "failed-stop" })
  await service.startScreencast("failed-stop", () => undefined)
  const session = service.sessions.get("failed-stop")
  const state = session.screencast
  const cdp = chromium.launches[0].context.cdpSessions.at(-1).cdp
  const send = cdp.send.bind(cdp)
  cdp.send = (method, args) =>
    method === "Page.stopScreencast" ? Promise.reject(new Error("closed")) : send(method, args)
  await service.stopScreencast("failed-stop").catch(() => undefined)
  assert.equal(session.screencast, null)
  assert.equal(state.queuedEvent, null)
  assert.equal(state.receive, null)
  assert.equal(cdp.detached, true)
})

for (const blocked of ["stop", "detach"]) {
  test(`late rejection of a timed-out ${blocked} cannot damage the replacement`, async (t) => {
    const { service, chromium } = await fixture(t, { screencastTeardownTimeoutMs: 20 })
    await service.createSession({ id: "late-rejection" })
    await service.startScreencast("late-rejection", () => undefined, { streamId: "old" })
    const old = chromium.launches[0].context.cdpSessions.at(-1).cdp
    let reject
    const barrier = new Promise((_, fail) => {
      reject = fail
    })
    const send = old.send.bind(old)
    old.send = (method, params) =>
      blocked === "stop" && method === "Page.stopScreencast" ? barrier : send(method, params)
    if (blocked === "detach") old.detach = () => barrier
    const starting = service.startScreencast("late-rejection", () => undefined, { streamId: "new" })
    try {
      await starting
      const replacement = service.sessions.get("late-rejection").screencast
      reject(new Error("late old operation failure"))
      await tick()
      assert.equal(service.sessions.get("late-rejection").screencast, replacement)
      assert.notEqual(replacement.cdp, old)
    } finally {
      reject(new Error("cleanup"))
      await starting
    }
  })
  test(`direct replacement survives a stalled old capture ${blocked}`, async (t) => {
    const { service, chromium } = await fixture(t, { screencastTeardownTimeoutMs: 20 })
    await service.createSession({ id: "direct-replacement" })
    await service.startScreencast("direct-replacement", () => undefined, { streamId: "old" })
    const old = chromium.launches[0].context.cdpSessions.at(-1).cdp
    let release
    const barrier = new Promise((resolve) => {
      release = resolve
    })
    const send = old.send.bind(old)
    old.send = (method, params) =>
      blocked === "stop" && method === "Page.stopScreencast"
        ? barrier.then(() => send(method, params))
        : send(method, params)
    const detach = old.detach.bind(old)
    old.detach = () => (blocked === "detach" ? barrier.then(detach) : detach())
    const starting = service.startScreencast("direct-replacement", () => undefined, {
      streamId: "new",
    })
    try {
      const started = await Promise.race([starting.then(() => true), tick(150).then(() => false)])
      assert.equal(started, true)
      const replacement = service.sessions.get("direct-replacement").screencast
      assert.notEqual(replacement.cdp, old)
      release()
      await tick()
      assert.equal(service.sessions.get("direct-replacement").screencast, replacement)
    } finally {
      release()
      await starting
    }
  })
  test(`a stalled capture ${blocked} cannot block a replacement or retire it on late completion`, async (t) => {
    const { service, chromium } = await fixture(t, { screencastTeardownTimeoutMs: 20 })
    await service.createSession({ id: "stalled-teardown" })
    await service.startScreencast("stalled-teardown", () => undefined, { streamId: "old" })
    const context = chromium.launches[0].context
    const old = context.cdpSessions.at(-1).cdp
    let release
    const barrier = new Promise((resolve) => {
      release = resolve
    })
    const send = old.send.bind(old)
    const detach = old.detach.bind(old)
    old.send = (method, params) =>
      method === "Page.stopScreencast" && blocked === "stop"
        ? barrier.then(() => send(method, params))
        : send(method, params)
    old.detach = () => (blocked === "detach" ? barrier.then(detach) : detach())
    const stopping = service
      .stopScreencastConsumer("stalled-teardown", "old")
      .catch((error) => error)
    const frames = []
    const starting = service.startScreencast("stalled-teardown", (frame) => frames.push(frame), {
      streamId: "new",
    })
    try {
      const recovered = await Promise.race([starting.then(() => true), tick(150).then(() => false)])
      assert.equal(recovered, true, "teardown deadline must release the serialized capture lane")
      const next = context.cdpSessions.at(-1).cdp
      assert.notEqual(next, old)
      assert.equal(old.listenerCount("Page.screencastFrame"), 0)
      release()
      await stopping
      await tick()
      assert.equal(service.sessions.get("stalled-teardown").screencast.cdp, next)
      old.emit("Page.screencastFrame", {
        sessionId: 1,
        data: Buffer.from("old").toString("base64"),
      })
      next.emit("Page.screencastFrame", {
        sessionId: 2,
        data: Buffer.from("new").toString("base64"),
      })
      await tick()
      assert.equal(frames.length, 1)
    } finally {
      release()
      await Promise.allSettled([stopping, starting])
    }
  })
}

test("viewport synchronization restarts after a stalled teardown", async (t) => {
  const { service, chromium } = await fixture(t, { screencastTeardownTimeoutMs: 20 })
  await service.createSession({ id: "stalled-sync" })
  await service.startScreencast("stalled-sync", () => undefined, { streamId: "consumer" })
  const old = chromium.launches[0].context.cdpSessions.at(-1).cdp
  const send = old.send.bind(old)
  old.send = (method, params) =>
    method === "Page.stopScreencast" ? new Promise(() => {}) : send(method, params)
  await service.emulate("stalled-sync", {
    viewport: { width: 1280, height: 720 },
    synchronizeFrame: true,
  })
  assert.notEqual(service.sessions.get("stalled-sync").screencast.cdp, old)
})

test("a stale attachment with a stalled detach releases the capture lane", async (t) => {
  const { service, chromium } = await fixture(t, { screencastTeardownTimeoutMs: 20 })
  await service.createSession({ id: "stale-detach" })
  const context = chromium.launches[0].context
  const attach = context.newCDPSession.bind(context)
  let finish
  context.newCDPSession = () =>
    new Promise((resolve) => {
      finish = resolve
    })
  const oldStart = service.startScreencast("stale-detach", () => undefined, { streamId: "old" })
  await tick()
  const stopping = service.stopScreencastConsumer("stale-detach", "old")
  const late = new FakeCdp()
  late.detach = () => new Promise(() => {})
  context.newCDPSession = attach
  finish(late)
  await Promise.all([oldStart, stopping])
  await service.startScreencast("stale-detach", () => undefined, { streamId: "new" })
  assert.notEqual(service.sessions.get("stale-detach").screencast.cdp, late)
})

test("failed cloud initialization closes Chromium and emits lifecycle release", async (t) => {
  const { service, context, events } = await cloudFixture(t)
  context.addInitScript = async () => {
    throw new Error("initialization failed")
  }
  await assert.rejects(() => service.createSession({ id: "partial" }), /initialization failed/)
  assert.equal(service.sessions.size, 0)
  assert.equal(context.closed, true)
  assert.equal(events.at(-1).type, "session.closed")
  assert.equal(events.at(-1).reason, "creation_failed")
})

test("a failed old launch cannot release a replacement session with the same id", async (t) => {
  const { service, chromium, events } = await fixture(t)
  const originalLaunch = chromium.launchPersistentContext.bind(chromium)
  let release
  let launched
  const ready = new Promise((resolve) => {
    launched = resolve
  })
  chromium.launchPersistentContext = async (...args) => {
    launched()
    await new Promise((resolve) => {
      release = resolve
    })
    return originalLaunch(...args)
  }
  const old = service.createSession({ id: "reused" })
  const rejected = assert.rejects(old, /closed/)
  await ready
  await service.closeSession("reused").catch(() => undefined)
  chromium.launchPersistentContext = originalLaunch
  await service.createSession({ id: "reused", profileId: "replacement" })
  const replacement = service.sessions.get("reused")
  const count = events.filter((event) => event.type === "session.closed").length
  release()
  await rejected
  assert.equal(service.sessions.get("reused"), replacement)
  assert.equal(
    events.filter((event) => event.type === "session.closed").length,
    count,
    "retired launch cleanup must not invalidate the new generation"
  )
  assert.equal(service.profileOwners.get("replacement"), "reused")
})

test("a pending capture attach cannot resurrect a closed session", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "pending-capture" })
  const session = service.sessions.get("pending-capture")
  const context = chromium.launches[0].context
  const cdp = new FakeCdp()
  let finish
  context.newCDPSession = () =>
    new Promise((resolve) => {
      finish = resolve
    })
  const starting = service.startScreencast("pending-capture", () => undefined)
  await tick()
  const closing = service.closeSession("pending-capture")
  finish(cdp)
  await Promise.all([starting, closing])
  assert.equal(service.sessions.has("pending-capture"), false)
  assert.equal(session.screencast, null)
  assert.equal(cdp.detached, true)
  assert.equal(
    cdp.commands.some(([method]) => method === "Page.startScreencast"),
    false
  )
})

test("a rejected capture start retires the listener and detaches the CDP session", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "reject-capture" })
  const context = chromium.launches[0].context
  const cdp = new FakeCdp((method) => {
    if (method === "Page.startScreencast") throw new Error("start failed")
  })
  context.newCDPSession = async () => cdp
  await assert.rejects(
    service.startScreencast("reject-capture", () => undefined),
    /start failed/
  )
  assert.equal(service.sessions.get("reject-capture").screencast, null)
  assert.equal(cdp.listenerCount("Page.screencastFrame"), 0)
  assert.equal(cdp.detached, true)
})

test("late frame ACKs cannot acknowledge a recreated session with the same id", async (t) => {
  const { service, chromium } = await fixture(t)
  const frames = []
  for (let generation = 0; generation < 2; generation += 1) {
    await service.createSession({ id: "recreated-capture" })
    await service.startScreencast("recreated-capture", (frame) => frames.push(frame))
    chromium.launches
      .at(-1)
      .context.cdpSessions.at(-1)
      .cdp.emit("Page.screencastFrame", {
        sessionId: 1,
        data: Buffer.from(String(generation)).toString("base64"),
      })
    await tick()
    if (generation === 0) await service.closeSession("recreated-capture")
  }
  assert.ok(frames[1].readUInt32BE(4) > frames[0].readUInt32BE(4))
  assert.equal(
    await service.ackScreencastFrame("recreated-capture", frames[0].readUInt32BE(4)),
    false
  )
})

test("late disconnect cleanup cannot remove a replacement session", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "disconnect-reuse" })
  const oldSession = service.sessions.get("disconnect-reuse")
  let finish
  let cleanups = 0
  service.fileBridge = {
    cleanupSession: async () => {
      if (cleanups++ === 0)
        await new Promise((resolve) => {
          finish = resolve
        })
    },
  }
  const disconnecting = service.handleConnectionClosed(oldSession)
  while (!finish) await tick()
  await service.closeSession("disconnect-reuse")
  await service.createSession({ id: "disconnect-reuse" })
  const replacement = service.sessions.get("disconnect-reuse")
  finish()
  await disconnecting
  assert.equal(service.sessions.get("disconnect-reuse"), replacement)
  assert.notEqual(replacement, oldSession)
})

test("same-scale drag resizes debounce screencast restarts instead of stopping on every tick", async (t) => {
  const { service } = await fixture(t, { screencastResizeDebounceMs: 40 })
  await service.createSession({ id: "debounce-resize", deviceScaleFactor: 2 })
  const session = service.sessions.get("debounce-resize")
  await service.startScreencast(session.id, () => {}, { streamId: "viewer" })
  const state = session.screencast
  await service.emulate(session.id, { viewport: { width: 900, height: 650, deviceScaleFactor: 2 } })
  await service.emulate(session.id, { viewport: { width: 950, height: 680, deviceScaleFactor: 2 } })
  await service.emulate(session.id, {
    viewport: { width: 1000, height: 700, deviceScaleFactor: 2 },
  })
  assert.equal(state.cdp.commands.filter(([m]) => m === "Page.stopScreencast").length, 0)
  await new Promise((resolve) => setTimeout(resolve, 75))
  assert.equal(state.cdp.commands.filter(([m]) => m === "Page.stopScreencast").length, 1)
  assert.equal(state.options.maxWidth, 2000)
  assert.equal(state.options.maxHeight, 1400)
})

test("human typing and credential fills redact only the affected tab and honor credentialFillApproved", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "tab-redact" })
  const session = service.sessions.get("tab-redact")
  const tab1Id = session.activePageId
  const tab1 = session.pages.get(tab1Id).page
  await tab1.goto("http://localhost:3000/login")
  const tab2Summary = await service.createPage("tab-redact", "http://localhost:3000/docs", {
    activate: false,
  })
  const tab2Id = tab2Summary.id
  const tab2 = session.pages.get(tab2Id).page
  tab1.evaluate = async () => 42
  tab2.evaluate = async () => 99

  // Simulate credential fill on tab 1.
  session.pages.get(tab1Id).credentialFilled = true
  session.humanKeyboardInputPages.add(tab1Id)

  await assert.rejects(
    () => service.withPageTarget("tab-redact", tab1Id, () => service.evaluate("tab-redact", "1+1")),
    { code: "browser_human_input_required" }
  )
  // Approved credential-fill evaluation succeeds on tab 1.
  assert.deepEqual(
    await service.withPageTarget("tab-redact", tab1Id, () =>
      service.evaluate("tab-redact", "1+1", { credentialFillApproved: true })
    ),
    { ok: true, value: 42 }
  )
  // Sibling tab 2 is NOT poisoned by tab 1's credential fill.
  assert.deepEqual(
    await service.withPageTarget("tab-redact", tab2Id, () => service.evaluate("tab-redact", "1+1")),
    { ok: true, value: 99 }
  )

  // Raw human typing on tab 1 cannot be bypassed even with credentialFillApproved.
  await service.withPageTarget("tab-redact", tab1Id, () =>
    service.dispatchInput("tab-redact", { kind: "key", payload: { type: "keyDown", key: "a" } })
  )
  await assert.rejects(
    () =>
      service.withPageTarget("tab-redact", tab1Id, () =>
        service.evaluate("tab-redact", "1+1", { credentialFillApproved: true })
      ),
    { code: "browser_human_input_required" }
  )
  // Sibling tab 2 remains unaffected.
  assert.deepEqual(
    await service.withPageTarget("tab-redact", tab2Id, () => service.evaluate("tab-redact", "1+1")),
    { ok: true, value: 99 }
  )
  assert.equal(chromium.launches.length, 1)
})

test("clearCookies on a subdomain also removes applicable parent-domain auth cookies (F18)", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "s-sub" })
  const context = chromium.launches[0].context
  const set = await service.setCookies("s-sub", [
    { name: "host", value: "1", domain: "www.github.com", path: "/" },
    { name: "parent", value: "2", domain: ".github.com", path: "/" },
    { name: "sibling", value: "3", domain: "gist.github.com", path: "/" },
    { name: "other", value: "4", domain: ".example.com", path: "/" },
  ])
  assert.equal(set.set, 4)

  const cleared = await service.clearCookies("s-sub", { domain: "www.github.com" })
  assert.equal(cleared.cleared, 2)
  assert.deepEqual(context.cookieJar.map((c) => c.name).sort(), ["other", "sibling"])
})

test("fillCredential never leaks raw password text when Playwright fill fails (F15)", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "s-fill" })
  const secret = "S3cr3t-Password-Never-Leak!"
  const failingFrame = { url: () => "https://login.example.com/signin" }
  service.collectLoginForms = async () => [
    {
      key: "f0",
      origin: "https://login.example.com",
      main: true,
      usernameRef: "u0",
      frame: failingFrame,
    },
  ]
  service.resolveLoginElement = async () => ({
    fill: async (val) => {
      throw new Error(`ElementHandle.fill: Element is disabled\nCall log:\n  fill("${val}")`)
    },
    dispose: async () => {},
  })

  const outcome = await service.fillCredential("s-fill", {
    username: "alice",
    password: secret,
    origin: "https://login.example.com",
  })
  assert.deepEqual(outcome, { filled: false, username: null, reason: "fill_failed" })
  assert.equal(JSON.stringify(outcome).includes(secret), false)
})

test("local and cloud profile ids require a child directory name", async (t) => {
  for (const { service } of [await fixture(t), await cloudFixture(t)]) {
    for (const profileId of [".", "..", ""]) {
      await assert.rejects(service.createSession({ id: "unsafe", profileId }), {
        code: "browser_profile_invalid",
      })
    }
  }
})

test("IPv6 loopback evaluation uses the bracketed URL hostname", async (t) => {
  const { service, chromium } = await fixture(t)
  await service.createSession({ id: "ipv6" })
  await chromium.launches[0].context._pages[0].goto("http://[::1]:3000/")
  assert.equal((await service.evaluate("ipv6", "1+1")).ok, true)
})

test("failed restarts are tracked and release the profile and context", async (t) => {
  const { service } = await fixture(t)
  await service.createSession({ id: "restart-fail" })
  const session = service.sessions.get("restart-fail")
  let closed = false
  service.launchLocalContext = async () => {
    session.context = {
      close: async () => {
        closed = true
      },
    }
    throw Error("init failed")
  }
  const restarting = service.restartLocalSession(session, [])
  const pending = service.pendingLaunches.size
  await assert.rejects(restarting, /init failed/)
  assert.equal(pending, 1)
  assert.equal(service.pendingLaunches.size, 0)
  assert.equal(closed, true)
  assert.equal(service.sessions.size, 0)
  assert.equal(service.profileOwners.size, 0)
})
