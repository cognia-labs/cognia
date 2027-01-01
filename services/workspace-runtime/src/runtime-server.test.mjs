import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { RemoteChromiumService } from "./browser-service.mjs"
import { AgentSupervisor } from "./supervisor.mjs"
import {
  createDispatcher,
  createRuntimeServer,
  MediaLatestStore,
  RuntimeEventJournal,
} from "./runtime-server.mjs"

test("document viewer policy runs before page targeting and ordinary handlers stay unchanged", async () => {
  const browser = serviceStub()
  browser.sessions = new Map([
    ["viewer", { purpose: "document-viewer" }],
    ["ordinary", { purpose: null }],
  ])
  browser.assertSessionOperation = RemoteChromiumService.prototype.assertSessionOperation
  let targeted = false
  browser.withPageTarget = () => {
    targeted = true
    throw new Error("must not target")
  }
  const dispatch = createDispatcher(browser, null, new MediaLatestStore(), { publish() {} })
  for (const op of [
    "browser.evaluate",
    "browser.screenshot",
    "browser.cookies.list",
    "browser.screencast.stop",
    "browser.future",
  ]) {
    await assert.rejects(
      () => dispatch(op, { sessionId: "viewer", pageId: "bad" }),
      (error) => error.code === "browser_document_viewer_op_refused"
    )
  }
  assert.equal(targeted, false)
  assert.deepEqual(await dispatch("browser.evaluate", { sessionId: "ordinary", expression: "1" }), {
    ok: true,
    value: null,
  })
  assert.deepEqual(await dispatch("browser.pages", { sessionId: "viewer" }), [])
})

test("private runtime checks the Host partition on every transport and refuses payload authority", async (t) => {
  const secret = "x".repeat(40)
  const partitionKey = "wrt_0123456789abcdef01234567_g2"
  const runtime = createRuntimeServer({
    secret,
    browserService: serviceStub(),
    partitionKey,
  })
  const { port } = await runtime.listen(0, "127.0.0.1")
  t.after(() => runtime.close())
  const base = `http://127.0.0.1:${port}`
  const headers = { authorization: `Bearer ${secret}` }
  for (const route of ["/v1/health", "/v1/events", "/v1/media/example", "/v1/control"]) {
    const response = await fetch(base + route, { headers })
    assert.equal(response.status, 403, route)
    const other = await fetch(base + route, {
      headers: { ...headers, "x-cognia-partition-key": partitionKey + "1" },
    })
    assert.equal(other.status, 403, route)
  }
  headers["x-cognia-partition-key"] = partitionKey
  assert.equal((await fetch(base + "/v1/health", { headers })).status, 200)
  const control = (type, payload) =>
    fetch(base + "/v1/control", {
      method: "POST",
      headers,
      body: JSON.stringify({ version: 1, type, payload }),
    })
  assert.equal((await control("browser.pages", { sessionId: "ok" })).status, 200)
  for (const [type, payload] of [
    [
      "browser.pages",
      { partitionTicket: { partitionKey, audience: "control" }, targetPartitionKey: partitionKey },
    ],
    ["browser.session.create", { options: { downloadsDir: "/tmp/shared" } }],
    ["agent.spawn", { id: "1" }],
    ["agent.kill-all", {}],
    ["browser.recording.control", { sessionId: "ok" }],
  ]) {
    assert.equal((await control(type, payload)).status, 400, type)
  }
})

function serviceStub() {
  return {
    createSession: async ({ id }) => ({ id, pages: [], activePageId: null }),
    closeSession: async () => {},
    navigate: async () => {},
    snapshot: async () => ({ generation: 1, url: "about:blank", title: "", nodes: [] }),
    act: async () => ({ ok: true, error: null, generation: 1 }),
    pressKey: async () => ({ ok: true, error: null, generation: 1 }),
    scroll: async () => ({ ok: true, error: null, generation: 1 }),
    evaluate: async () => ({ ok: true, value: null }),
    readConsole: async () => [],
    readNetwork: async () => [],
    back: async () => {},
    forward: async () => {},
    reload: async () => {},
    stop: async () => {},
    getPage: async () => ({ url: "about:blank", title: "" }),
    listPages: async () => [],
    createPage: async (_sessionId, url) => ({ id: "page-2", url, title: "", active: true }),
    activatePage: async () => {},
    closePage: async () => {},
    drag: async () => ({ ok: true, error: null, generation: 1 }),
    handleDialog: async () => ({ ok: true, error: null, generation: 1 }),
    waitForText: async () => ({ ok: true, timedOut: false }),
    waitForSelector: async () => ({ ok: true, timedOut: false }),
    waitForNetworkIdle: async () => ({ ok: true, timedOut: false }),
    waitForLoad: async () => ({ ok: true, timedOut: false }),
    screenshot: async () => ({ bytes: "", width: 1, height: 1, capturedAt: 0 }),
    setFiles: async () => {},
    listDownloads: () => [],
    startScreencast: async (_sessionId, onFrame) => {
      await onFrame(Buffer.from([1, 2, 3]))
    },
    ackScreencastFrame: async () => true,
    dispatchInput: async () => {},
    closeAll: async () => {},
  }
}

test("page close forwards beforeunload only when explicitly requested", async () => {
  const browser = serviceStub()
  const calls = []
  browser.closePage = async (...args) => calls.push(args)
  const dispatch = createDispatcher(browser, null, new MediaLatestStore(), { publish() {} })
  await dispatch("browser.page.close", { sessionId: "viewer", pageId: "p", runBeforeUnload: true })
  await dispatch("browser.page.close", { sessionId: "ordinary", pageId: "p" })
  assert.deepEqual(calls, [
    ["viewer", "p", { runBeforeUnload: true }],
    ["ordinary", "p", { runBeforeUnload: false }],
  ])
})

test("document viewer viewport policy sees the full payload before targeting", async () => {
  const browser = serviceStub()
  browser.sessions = new Map([["viewer", { purpose: "document-viewer" }]])
  browser.assertSessionOperation = RemoteChromiumService.prototype.assertSessionOperation
  const targeted = []
  const emulated = []
  browser.withPageTarget = async (sessionId, pageId, action) => {
    targeted.push([sessionId, pageId])
    return action()
  }
  browser.emulate = async (...args) => {
    emulated.push(args)
  }
  const dispatch = createDispatcher(browser, null, new MediaLatestStore(), { publish() {} })
  const payload = {
    sessionId: "viewer",
    pageId: "p",
    viewport: { width: 420, height: 700, deviceScaleFactor: 1 },
    synchronizeFrame: true,
  }
  await assert.rejects(() => dispatch("browser.emulate", { ...payload, locale: "en" }), {
    code: "browser_document_viewer_op_refused",
  })
  await assert.rejects(
    () =>
      dispatch("browser.emulate", {
        ...payload,
        viewport: { ...payload.viewport, userAgent: "forbidden" },
      }),
    { code: "browser_document_viewer_op_refused" }
  )
  assert.deepEqual(targeted, [])
  await dispatch("browser.emulate", payload)
  assert.deepEqual(targeted, [["viewer", "p"]])
  assert.deepEqual(emulated, [
    [
      "viewer",
      {
        pageId: "p",
        viewport: payload.viewport,
        synchronizeFrame: true,
      },
    ],
  ])
})

function supervisorStub() {
  return {
    spawn: async ({ id }) => ({ id, state: "running" }),
    send: async () => {},
    kill: async () => {},
    killAll: async () => {},
    close: async () => {},
    status: (id) => ({ id, state: "running" }),
    list: () => [],
  }
}

async function fixture(t, browserService = serviceStub()) {
  const runtime = createRuntimeServer({
    secret: "x".repeat(32),
    browserService,
    supervisor: supervisorStub(),
  })
  const address = await runtime.listen(0, "127.0.0.1")
  t.after(() => runtime.close())
  return `http://127.0.0.1:${address.port}`
}

test("dispatches new page, drag, dialog, and scoped screenshot operations", async (t) => {
  const calls = []
  const browser = serviceStub()
  browser.createPage = async (...args) => {
    calls.push(["createPage", ...args])
    return { id: "page-2", url: args[1], title: "", active: true }
  }
  browser.drag = async (...args) => {
    calls.push(["drag", ...args])
    return { ok: true, error: null, generation: 1 }
  }
  browser.handleDialog = async (...args) => {
    calls.push(["handleDialog", ...args])
    return { ok: true, error: null, generation: 1 }
  }
  browser.screenshot = async (...args) => {
    calls.push(["screenshot", ...args])
    return { bytes: "", width: 1, height: 1, capturedAt: 0 }
  }
  const baseUrl = await fixture(t, browser)
  const headers = {
    authorization: `Bearer ${"x".repeat(32)}`,
    "content-type": "application/json",
  }
  const control = (type, payload) =>
    fetch(`${baseUrl}/v1/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ version: 1, type, payload }),
    })
  await control("browser.page.create", { sessionId: "session-1", url: "https://example.com" })
  await control("browser.drag", { sessionId: "session-1", sourceRef: "a", targetRef: "b" })
  await control("browser.dialog.handle", { sessionId: "session-1", accept: false })
  await control("browser.screenshot", {
    sessionId: "session-1",
    options: { scope: "element", ref: "b" },
  })
  assert.deepEqual(calls, [
    ["createPage", "session-1", "https://example.com"],
    ["drag", "session-1", "a", "b"],
    ["handleDialog", "session-1", { accept: false }],
    ["screenshot", "session-1", { scope: "element", ref: "b" }],
  ])
})

test("private runtime endpoints reject missing or wrong secrets", async (t) => {
  const baseUrl = await fixture(t)
  assert.equal((await fetch(`${baseUrl}/v1/health`)).status, 401)
  assert.equal(
    (await fetch(`${baseUrl}/v1/health`, { headers: { authorization: "Bearer wrong" } })).status,
    401
  )
})

test("health and control use a versioned authenticated protocol", async (t) => {
  const baseUrl = await fixture(t)
  const headers = {
    authorization: `Bearer ${"x".repeat(32)}`,
    "content-type": "application/json",
  }
  const health = await fetch(`${baseUrl}/v1/health`, { headers }).then((response) =>
    response.json()
  )
  assert.deepEqual(health, {
    version: 1,
    status: "ready",
    browser: "ready",
    supervisor: "ready",
    // No bundle staged: the runtime says it carries no agent CLIs.
    agentBundle: null,
  })

  const response = await fetch(`${baseUrl}/v1/control`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      version: 1,
      type: "browser.session.create",
      requestId: "req-1",
      payload: { id: "session-1" },
    }),
  }).then((result) => result.json())
  assert.deepEqual(response, {
    version: 1,
    type: "result",
    requestId: "req-1",
    payload: { id: "session-1", pages: [], activePageId: null },
  })
})

test("media endpoint returns only the latest frame and acknowledges by sequence", async (t) => {
  const baseUrl = await fixture(t)
  const headers = {
    authorization: `Bearer ${"x".repeat(32)}`,
    "content-type": "application/json",
  }
  await fetch(`${baseUrl}/v1/control`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      version: 1,
      type: "browser.screencast.start",
      payload: { sessionId: "session-1" },
    }),
  })
  const frame = await fetch(`${baseUrl}/v1/media/session-1?after=0`, { headers })
  assert.equal(frame.status, 200)
  assert.deepEqual(Buffer.from(await frame.arrayBuffer()), Buffer.from([1, 2, 3]))
})

test("a media read with waitMs is answered by the next published frame", async (t) => {
  let publish = null
  const browser = serviceStub()
  browser.startScreencast = async (_sessionId, onFrame) => {
    publish = onFrame
  }
  const baseUrl = await fixture(t, browser)
  const headers = {
    authorization: `Bearer ${"x".repeat(32)}`,
    "content-type": "application/json",
  }
  await fetch(`${baseUrl}/v1/control`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      version: 1,
      type: "browser.screencast.start",
      payload: { sessionId: "session-1" },
    }),
  })
  const started = Date.now()
  const pending = fetch(`${baseUrl}/v1/media/session-1?after=0&waitMs=1000`, { headers })
  setTimeout(() => void publish(Buffer.from([7, 8])), 50)
  const frame = await pending
  assert.equal(frame.status, 200)
  assert.equal(frame.headers.get("x-cognia-media-sequence"), "1")
  assert.deepEqual(Buffer.from(await frame.arrayBuffer()), Buffer.from([7, 8]))
  assert.ok(Date.now() - started < 900, "the frame wakes the read before its deadline")

  // Nothing newer than the cursor: the read waits out its (capped) deadline.
  const idleStart = Date.now()
  const idle = await fetch(`${baseUrl}/v1/media/session-1?after=1&waitMs=60`, { headers })
  assert.equal(idle.status, 204)
  assert.ok(Date.now() - idleStart >= 50)
  // A reader without waitMs keeps the immediate 204 older Rust shells expect.
  const immediate = await fetch(`${baseUrl}/v1/media/session-1?after=1`, { headers })
  assert.equal(immediate.status, 204)
})

test("audit events retain operation metadata without URLs, file paths, or human key input", async (t) => {
  const baseUrl = await fixture(t)
  const headers = {
    authorization: `Bearer ${"x".repeat(32)}`,
    "content-type": "application/json",
  }
  const control = (type, payload) =>
    fetch(`${baseUrl}/v1/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ version: 1, type, payload }),
    })
  await control("browser.navigate", {
    sessionId: "session-1",
    url: "https://app.example.com/private?token=do-not-log",
  })
  await control("browser.files.set", {
    sessionId: "session-1",
    ref: "opaque",
    paths: ["private/secret.txt"],
  })
  await control("browser.input", {
    sessionId: "session-1",
    input: { kind: "key", payload: { text: "human-secret" } },
  })

  const events = await fetch(`${baseUrl}/v1/events?after=0`, { headers }).then((response) =>
    response.json()
  )
  const serialized = JSON.stringify(events)
  assert.match(serialized, /app\.example\.com/)
  assert.match(serialized, /"fileCount":1/)
  assert.doesNotMatch(serialized, /do-not-log|private\/secret|human-secret/)
})

test("dispatches every ADR-0201 browser operation to the service", async (t) => {
  const calls = []
  const browser = serviceStub()
  const record =
    (name, result = { ok: true }) =>
    async (...args) => {
      calls.push([name, ...args])
      return result
    }
  Object.assign(browser, {
    cancelDownload: record("cancelDownload"),
    deleteDownload: record("deleteDownload"),
    saveDownload: record("saveDownload"),
    reloadExtensions: record("reloadExtensions"),
    openExtensionPage: record("openExtensionPage"),
    setCookies: record("setCookies", { set: 1, skipped: 0 }),
    listCookies: record("listCookies"),
    clearCookies: record("clearCookies"),
    detectLoginForms: record("detectLoginForms"),
    fillCredential: record("fillCredential", { filled: true, username: "ada" }),
    pdf: record("pdf"),
    emulate: record("emulate"),
    storageGet: record("storageGet"),
    storageSet: record("storageSet"),
    storageClear: record("storageClear"),
    networkRequest: record("networkRequest"),
    finalizeTabs: record("finalizeTabs"),
    setFileChooserFiles: record("setFileChooserFiles", { ok: true, cancelled: false }),
  })
  const baseUrl = await fixture(t, browser)
  const headers = {
    authorization: `Bearer ${"x".repeat(32)}`,
    "content-type": "application/json",
  }
  const control = async (type, payload) => {
    const response = await fetch(`${baseUrl}/v1/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ version: 1, type, payload }),
    })
    assert.equal(response.status, 200, type)
    return (await response.json()).payload
  }
  const s = "session-1"
  await control("browser.download.cancel", { sessionId: s, downloadId: "d1" })
  await control("browser.download.delete", { sessionId: s, downloadId: "d1" })
  await control("browser.download.save", { sessionId: s, downloadId: "d1", targetPath: "/t" })
  await control("browser.extensions.reload", { extensionPaths: ["/e"] })
  await control("browser.extension.open", {
    sessionId: s,
    extensionId: "abc",
    page: "popup",
    path: "p.html",
  })
  await control("browser.cookies.set", { sessionId: s, cookies: [{ name: "a", value: "v" }] })
  await control("browser.cookies.list", { sessionId: s, domain: "example.com" })
  await control("browser.cookies.clear", { sessionId: s })
  await control("browser.forms.detect-login", { sessionId: s, pageId: "p1" })
  const filled = await control("browser.credential.fill", {
    sessionId: s,
    pageId: "p1",
    username: "ada",
    password: "pw",
  })
  assert.deepEqual(filled, { filled: true, username: "ada" })
  await control("browser.pdf", { sessionId: s, options: { landscape: true } })
  await control("browser.emulate", { sessionId: s, device: "Pixel 7", offline: true })
  await control("browser.storage.get", { sessionId: s, area: "local", key: "k" })
  await control("browser.storage.set", { sessionId: s, area: "local", key: "k", value: "v" })
  await control("browser.storage.clear", { sessionId: s, area: "session" })
  await control("browser.network.request", { sessionId: s, requestId: "r1" })
  await control("browser.tabs.finalize", { sessionId: s })
  await control("browser.filechooser.set", { sessionId: s, chooserId: "c1", paths: ["/u/a"] })
  assert.deepEqual(calls, [
    ["cancelDownload", s, "d1"],
    ["deleteDownload", s, "d1"],
    ["saveDownload", s, "d1", "/t"],
    ["reloadExtensions", ["/e"]],
    ["openExtensionPage", s, { extensionId: "abc", page: "popup", path: "p.html" }],
    ["setCookies", s, [{ name: "a", value: "v" }]],
    ["listCookies", s, { domain: "example.com" }],
    ["clearCookies", s, { domain: undefined }],
    ["detectLoginForms", s, { pageId: "p1" }],
    ["fillCredential", s, { pageId: "p1", username: "ada", password: "pw", origin: undefined }],
    ["pdf", s, { landscape: true }],
    ["emulate", s, { device: "Pixel 7", offline: true }],
    ["storageGet", s, { area: "local", key: "k", pageId: undefined }],
    ["storageSet", s, { area: "local", key: "k", value: "v", pageId: undefined }],
    ["storageClear", s, { area: "session", pageId: undefined }],
    ["networkRequest", s, "r1"],
    ["finalizeTabs", s],
    ["setFileChooserFiles", s, "c1", ["/u/a"]],
  ])
})

test("audit events never carry cookie values, credentials, storage values or local paths", async (t) => {
  const browser = serviceStub()
  Object.assign(browser, {
    setCookies: async () => ({ set: 1, skipped: 0 }),
    fillCredential: async () => ({ filled: true, username: "ada" }),
    storageSet: async () => ({ origin: "https://x", key: "k" }),
    createSession: async ({ id }) => ({ id, pages: [], activePageId: null }),
  })
  const baseUrl = await fixture(t, browser)
  const headers = {
    authorization: `Bearer ${"x".repeat(32)}`,
    "content-type": "application/json",
  }
  const control = (type, payload) =>
    fetch(`${baseUrl}/v1/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ version: 1, type, payload }),
    })
  await control("browser.session.create", {
    id: "s1",
    kind: "user-chrome",
    headless: true,
    cdpEndpoint: "ws://127.0.0.1:9222/devtools/browser/SECRET-ENDPOINT",
    proxy: "http://PRIVATE-PROXY",
    downloadsDir: "/Users/me/PRIVATE-DOWNLOADS",
    uploadRoots: ["/Users/me/PRIVATE-UPLOADS"],
    extensionPaths: ["/Users/me/PRIVATE-EXT"],
    allowFileUrls: false,
  })
  await control("browser.cookies.set", {
    sessionId: "s1",
    cookies: [{ name: "sid", value: "COOKIE-VALUE", domain: "COOKIE-DOMAIN.test" }],
  })
  await control("browser.credential.fill", {
    sessionId: "s1",
    username: "USER-NAME",
    password: "PASS-WORD",
  })
  await control("browser.storage.set", {
    sessionId: "s1",
    area: "local",
    key: "STORAGE-KEY",
    value: "STORAGE-VALUE",
  })
  const events = await fetch(`${baseUrl}/v1/events?after=0`, { headers }).then((response) =>
    response.json()
  )
  const serialized = JSON.stringify(events)
  assert.doesNotMatch(
    serialized,
    /SECRET-ENDPOINT|PRIVATE-|COOKIE-VALUE|COOKIE-DOMAIN|USER-NAME|PASS-WORD|STORAGE-KEY|STORAGE-VALUE/
  )
  const create = events.payload.find((event) => event.operation === "browser.session.create")
  assert.equal(create.kind, "user-chrome")
  assert.equal(create.hasProxy, true)
  assert.equal(create.extensionCount, 1)
  assert.equal(
    events.payload.find((event) => event.operation === "browser.cookies.set").cookieCount,
    1
  )
  assert.equal(
    events.payload.find((event) => event.operation === "browser.storage.set").area,
    "local"
  )
})

test("sensitive journal events are scrubbed once acknowledged or expired", async () => {
  const { RuntimeEventJournal } = await import("./runtime-server.mjs")
  let now = 0
  const journal = new RuntimeEventJournal(512, { sensitiveTtlMs: 1000, now: () => now })
  journal.publish({
    kind: "browser.event",
    type: "credential.submitted",
    sessionId: "s1",
    origin: "https://x",
    username: "ada",
    password: "pw-1",
    sensitive: true,
  })
  journal.publish({ kind: "browser.event", type: "pages.changed", sessionId: "s1" })
  const [first] = journal.after(0).events
  assert.equal(first.password, "pw-1")
  assert.equal("sensitive" in first, false)
  // Polling again from 0 (no acknowledgement) still delivers it inside the TTL.
  assert.equal(journal.after(0).events[0].password, "pw-1")
  // Acknowledged: the reader moved past it.
  journal.after(1)
  assert.equal(journal.after(0).events[0].password, undefined)
  assert.equal(journal.after(0).events[0].scrubbed, true)
  assert.equal(journal.after(0).events[0].username, "ada")

  journal.publish({ type: "credential.submitted", password: "pw-2", sensitive: true })
  now = 1000
  const expired = journal.after(0).events.find((event) => event.sequence === 3)
  assert.equal(expired.password, undefined)

  const small = new RuntimeEventJournal(1)
  small.publish({ type: "credential.submitted", password: "pw-3", sensitive: true })
  const evicted = small.events[0]
  small.publish({ type: "pages.changed" })
  assert.equal(evicted.password, undefined)
  assert.equal(small.sensitive.size, 0)
})

test("runs without a supervisor and refuses agent operations", async (t) => {
  const browserService = { ...serviceStub(), mode: "local" }
  const runtime = createRuntimeServer({ secret: "x".repeat(32), browserService })
  const address = await runtime.listen(0, "127.0.0.1")
  t.after(() => runtime.close())
  const headers = {
    authorization: `Bearer ${"x".repeat(32)}`,
    "content-type": "application/json",
  }
  const health = await fetch(`http://127.0.0.1:${address.port}/v1/health`, { headers }).then(
    (response) => response.json()
  )
  assert.equal(health.supervisor, "absent")
  assert.equal(health.mode, "local")
  assert.equal("agentBundle" in health, false)
  for (const type of ["agent.spawn", "agent.resolve", "agent.list", "toString", "__proto__"]) {
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ version: 1, type, payload: {} }),
    })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).code, "unknown_operation")
  }
})

test("agent output survives browser journal wrap and is scoped to its run", async (t) => {
  const eventJournal = new RuntimeEventJournal()
  const supervisor = new AgentSupervisor({ onEvent: (event) => eventJournal.publish(event) })
  const secret = "x".repeat(32)
  const runtime = createRuntimeServer({
    secret,
    browserService: serviceStub(),
    supervisor,
    eventJournal,
  })
  const { port } = await runtime.listen(0, "127.0.0.1")
  t.after(() => runtime.close())
  const control = async (type, payload) => {
    const response = await fetch(`http://127.0.0.1:${port}/v1/control`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ version: 1, type, payload }),
    })
    assert.equal(response.status, 200)
    return (await response.json()).payload
  }
  for (const id of ["a", "b"]) {
    const { streamId } = await control("agent.spawn", {
      id,
      command: process.execPath,
      args: ["-e", `process.stdout.write('${id}')`],
      outputStream: true,
    })
    await supervisor.agents.get(id).done
    for (let i = 0; i < 513; i++) eventJournal.publish({ type: "browser.event" })
    const events = await control("agent.events", { id, streamId, after: 0 })
    assert.deepEqual(
      events.map((e) => e.type),
      ["state", "stdout", "exit"]
    )
    assert.equal(events[1].data, id)
    assert.deepEqual(
      await control("agent.events", { id, streamId, after: events.at(-1).sequence }),
      []
    )
  }
})

test("health names the staged agent bundle and agent.resolve answers without running anything", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cognia-runtime-resolve-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const bin = path.join(root, "bin")
  await fs.mkdir(bin)
  const marker = path.join(root, "ran")
  await fs.writeFile(path.join(bin, "codex"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 })
  const supervisor = {
    ...supervisorStub(),
    workspaceRoot: root,
    baseEnv: { PATH: `${bin}:/nonexistent` },
    resolveCwd: async (cwd) => cwd,
  }
  const runtime = createRuntimeServer({
    secret: "x".repeat(32),
    browserService: serviceStub(),
    supervisor,
    agentBundle: { releaseTag: "v1.2.3", libc: "glibc", commands: ["codex"], bin: [bin] },
  })
  const address = await runtime.listen(0, "127.0.0.1")
  t.after(() => runtime.close())
  const baseUrl = `http://127.0.0.1:${address.port}`
  const headers = {
    authorization: `Bearer ${"x".repeat(32)}`,
    "content-type": "application/json",
  }
  const health = await fetch(`${baseUrl}/v1/health`, { headers }).then((r) => r.json())
  assert.deepEqual(health.agentBundle, {
    releaseTag: "v1.2.3",
    libc: "glibc",
    commands: ["codex"],
  })
  const resolve = (payload) =>
    fetch(`${baseUrl}/v1/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ version: 1, type: "agent.resolve", payload }),
    }).then((r) => r.json())
  assert.equal(
    (await resolve({ command: "codex", cwd: root })).payload.path,
    path.join(bin, "codex")
  )
  assert.equal((await resolve({ command: "claude", cwd: root })).payload.path, null)
  // The request's own PATH wins over the runtime's.
  assert.equal(
    (await resolve({ command: "codex", env: { PATH: "/nonexistent" }, cwd: root })).payload.path,
    null
  )
  await assert.rejects(fs.access(marker), "resolving never runs the command")
})

function loginFrame(url, filled) {
  const element = {
    asElement() {
      return this
    },
    async fill(value) {
      filled.push([url, value])
    },
    async dispose() {},
  }
  return {
    url: () => url,
    evaluate: async (fn) =>
      fn.name === "detectLoginFormsInPage" ? [{ key: "lf1", hasUsername: true }] : null,
    evaluateHandle: async () => element,
  }
}

test("browser.credential.fill forwards origin, pageId, username and password; the service fills only a matching origin", async (t) => {
  // Pin the payload keys Rust sends.
  const forwarded = []
  const stub = serviceStub()
  stub.fillCredential = async (...args) => {
    forwarded.push(args)
    return { filled: true, username: "ada" }
  }
  const stubUrl = await fixture(t, stub)
  const headers = {
    authorization: `Bearer ${"x".repeat(32)}`,
    "content-type": "application/json",
  }
  const payload = {
    sessionId: "s1",
    pageId: "p1",
    origin: "https://login.example.com",
    username: "ada",
    password: "pw",
  }
  const stubbed = await fetch(`${stubUrl}/v1/control`, {
    method: "POST",
    headers,
    body: JSON.stringify({ version: 1, type: "browser.credential.fill", payload }),
  })
  assert.equal(stubbed.status, 200)
  assert.deepEqual(forwarded, [
    ["s1", { pageId: "p1", username: "ada", password: "pw", origin: "https://login.example.com" }],
  ])

  // The real service behind the control plane: a mismatched origin fills nothing.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cognia-runtime-fill-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const service = new RemoteChromiumService({
    chromium: {},
    overlayScript: "",
    profilesRoot: path.join(root, "profiles"),
    mode: "local",
  })
  t.after(() => clearInterval(service.reaper))
  const filled = []
  const mainFrame = loginFrame("https://login.example.com/signin", filled)
  const iframe = loginFrame("https://evil.example.net/frame", filled)
  const page = { mainFrame: () => mainFrame, frames: () => [mainFrame, iframe], url: () => "" }
  const session = service.newSessionRecord({ id: "s1", kind: "local" })
  session.id = "s1"
  session.pages.set("p1", { page })
  service.sessions.set("s1", session)
  const runtime = createRuntimeServer({ secret: "x".repeat(32), browserService: service })
  const address = await runtime.listen(0, "127.0.0.1")
  t.after(() => runtime.close())
  const fill = async (overrides) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        version: 1,
        type: "browser.credential.fill",
        payload: { ...payload, ...overrides },
      }),
    })
    return { status: response.status, body: await response.json() }
  }

  const mismatch = await fill({ origin: "https://other.example.org" })
  assert.equal(mismatch.status, 200)
  assert.deepEqual(mismatch.body.payload, {
    filled: false,
    username: null,
    reason: "origin_mismatch",
  })
  assert.deepEqual(filled, [])

  const invalid = await fill({ origin: "not a url" })
  assert.equal(invalid.body.code, "browser_credential_invalid")
  assert.deepEqual(filled, [])

  // A matching origin fills the same-origin main-frame form; the
  // cross-origin iframe never receives the credential.
  const matched = await fill({ origin: "https://login.example.com" })
  assert.deepEqual(matched.body.payload, { filled: true, username: "ada" })
  assert.deepEqual(filled, [
    ["https://login.example.com/signin", "ada"],
    ["https://login.example.com/signin", "pw"],
  ])
  assert.doesNotMatch(JSON.stringify(matched.body), /"pw"/)
})

test("a named pageId addresses that tab, except where the page is the op's subject", async (t) => {
  const calls = []
  const browser = serviceStub()
  browser.withPageTarget = async (sessionId, pageId, operation) => {
    calls.push(["target", sessionId, pageId])
    return operation()
  }
  browser.navigate = async (...args) => {
    calls.push(["navigate", ...args])
    return { ok: true, error: null, generation: 1 }
  }
  browser.activatePage = async (...args) => {
    calls.push(["activatePage", ...args])
  }
  browser.createPage = async (...args) => {
    calls.push(["createPage", ...args])
    return { id: "page-3", url: "about:blank", title: "", active: false }
  }
  browser.recordingControl = async (...args) => {
    calls.push(["recordingControl", ...args])
    return null
  }
  browser.resolveRecordedTarget = async (...args) => {
    calls.push(["resolveRecordedTarget", ...args])
    return "opaque-ref"
  }
  const baseUrl = await fixture(t, browser)
  const control = (type, payload) =>
    fetch(`${baseUrl}/v1/control`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${"x".repeat(32)}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ version: 1, type, payload }),
    })
  await control("browser.navigate", { sessionId: "s", pageId: "p2", url: "http://localhost/" })
  await control("browser.page.activate", { sessionId: "s", pageId: "p2" })
  await control("browser.navigate", { sessionId: "s", url: "http://localhost/x" })
  await control("browser.page.create", { sessionId: "s", activate: false })
  await control("browser.recording.control", { sessionId: "s", pageId: "p2", action: "drain" })
  await control("browser.recording.ref", {
    sessionId: "s",
    pageId: "p2",
    selector: "#submit",
    role: "button",
    name: "Send",
    row: "Draft Send",
  })
  assert.deepEqual(calls, [
    ["target", "s", "p2"],
    ["navigate", "s", "http://localhost/"],
    ["activatePage", "s", "p2"],
    ["navigate", "s", "http://localhost/x"],
    ["createPage", "s", undefined, { activate: false }],
    ["target", "s", "p2"],
    ["recordingControl", "s", "drain"],
    ["target", "s", "p2"],
    ["resolveRecordedTarget", "s", "#submit", { role: "button", name: "Send", row: "Draft Send" }],
  ])
})

test("pick and adjust ops reach the service on the tab they name", async (t) => {
  const calls = []
  const browser = serviceStub()
  browser.withPageTarget = async (sessionId, pageId, operation) => {
    calls.push(["target", sessionId, pageId])
    return operation()
  }
  for (const method of [
    "setSelectMode",
    "drainSelection",
    "clearSelection",
    "selectionForRef",
    "adjust",
  ]) {
    browser[method] = async (...args) => {
      calls.push([method, ...args])
      return { ok: true }
    }
  }
  const baseUrl = await fixture(t, browser)
  const control = (type, payload) =>
    fetch(`${baseUrl}/v1/control`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${"x".repeat(32)}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ version: 1, type, payload }),
    })
  const labels = { details: "Details", collapse: "Hide" }
  await control("browser.select-mode", { sessionId: "s", pageId: "p2", on: true, labels })
  await control("browser.selection.drain", { sessionId: "s", pageId: "p2" })
  await control("browser.selection.clear", { sessionId: "s", pageId: "p2" })
  await control("browser.selection.for-ref", { sessionId: "s", pageId: "p2", ref: "r1" })
  await control("browser.adjust", {
    sessionId: "s",
    pageId: "p2",
    action: "revert",
    input: { previewId: "x" },
  })
  assert.deepEqual(calls, [
    ["target", "s", "p2"],
    ["setSelectMode", "s", true, labels],
    ["target", "s", "p2"],
    ["drainSelection", "s"],
    ["target", "s", "p2"],
    ["clearSelection", "s"],
    ["target", "s", "p2"],
    ["selectionForRef", "s", "r1"],
    ["target", "s", "p2"],
    ["adjust", "s", "revert", { previewId: "x" }],
  ])
})

test("media generations release retained bytes and reject late publishers without tombstones", async () => {
  const { MediaLatestStore } = await import("./runtime-server.mjs")
  const media = new MediaLatestStore()
  const first = media.publisher("reused")
  first(Buffer.alloc(1024 * 1024))
  const cursor = media.latest("reused", 0).sequence
  const pending = media.next("reused", cursor, 1000)
  media.release("reused")
  const replacement = media.publisher("reused")
  replacement(Buffer.from("new"))
  first(Buffer.from("stale"))
  media.release("reused", first)
  assert.equal(await pending, null, "old polls cannot consume a replacement session's frame")
  const frame = media.latest("reused", cursor)
  assert.equal(frame.bytes.toString(), "new")
  assert.ok(frame.sequence > cursor, "cursor remains monotonic after a session id is reused")
  media.release("reused")
  for (let i = 0; i < 100; i += 1) {
    media.publisher(`closed-${i}`)(Buffer.alloc(1024))
    media.release(`closed-${i}`)
  }
  assert.equal(media.sessions.size, 0, "closed sessions leave neither bytes nor tombstones")
})

test("media waiter timeout and abort remove empty session state", async () => {
  const { MediaLatestStore } = await import("./runtime-server.mjs")
  const media = new MediaLatestStore()
  assert.equal(await media.next("timeout", 0, 5), null)
  assert.equal(media.sessions.size, 0)
  const abort = new AbortController()
  const pending = media.next("abort", 0, 1000, abort.signal)
  abort.abort()
  assert.equal(await pending, null)
  assert.equal(media.sessions.size, 0)
  const publish = media.publisher("shutdown")
  publish(Buffer.alloc(1024))
  const waiting = media.next("shutdown", media.latest("shutdown", 0).sequence, 1000)
  media.clear()
  publish(Buffer.from("late"))
  assert.equal(await waiting, null)
  assert.equal(media.sessions.size, 0)
})

test("runtime releases media on lifecycle events and explicit close with legacy services", async (t) => {
  const browser = serviceStub()
  let publish
  let listener
  let unsubscribed = false
  browser.subscribeEvents = (sink) => {
    listener = sink
    return () => {
      unsubscribed = true
    }
  }
  browser.startScreencast = async (_id, sink) => {
    publish = sink
  }
  const runtime = createRuntimeServer({ secret: "x".repeat(32), browserService: browser })
  const address = await runtime.listen(0, "127.0.0.1")
  const baseUrl = `http://127.0.0.1:${address.port}`
  const headers = { authorization: `Bearer ${"x".repeat(32)}`, "content-type": "application/json" }
  t.after(() => runtime.close())
  const control = (type) =>
    fetch(`${baseUrl}/v1/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ version: 1, type, payload: { sessionId: "s" } }),
    })
  await control("browser.screencast.start")
  publish(Buffer.from("old"))
  assert.equal((await fetch(`${baseUrl}/v1/media/s`, { headers })).status, 200)
  assert.equal(typeof listener, "function")
  listener({ type: "session.closed", sessionId: "s", reason: "disconnected" })
  publish(Buffer.from("late"))
  assert.equal((await fetch(`${baseUrl}/v1/media/s`, { headers })).status, 204)
  await control("browser.screencast.start")
  publish(Buffer.from("next"))
  await control("browser.session.close")
  publish(Buffer.from("late close"))
  assert.equal((await fetch(`${baseUrl}/v1/media/s`, { headers })).status, 204)
  await runtime.close()
  assert.equal(unsubscribed, true)
})

test("explicit close releases media for services without subscriptions", async (t) => {
  const browser = serviceStub()
  let publish
  browser.startScreencast = async (_id, sink) => {
    publish = sink
  }
  const baseUrl = await fixture(t, browser)
  const headers = { authorization: `Bearer ${"x".repeat(32)}`, "content-type": "application/json" }
  for (const type of ["browser.screencast.start", "browser.session.close"]) {
    await fetch(`${baseUrl}/v1/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ version: 1, type, payload: { sessionId: "legacy" } }),
    })
    publish(Buffer.from(type))
  }
  assert.equal((await fetch(`${baseUrl}/v1/media/legacy`, { headers })).status, 204)
})

test("a failed capture start invalidates its publisher without releasing a replacement generation", async (t) => {
  const browser = serviceStub()
  let fail
  let oldPublisher
  let newPublisher
  let starts = 0
  browser.startScreencast = (_id, publish) => {
    if (starts++ === 0) {
      oldPublisher = publish
      return new Promise((_resolve, reject) => {
        fail = reject
      })
    }
    newPublisher = publish
    publish(Buffer.from("replacement"))
    return Promise.resolve()
  }
  const baseUrl = await fixture(t, browser)
  const headers = { authorization: `Bearer ${"x".repeat(32)}`, "content-type": "application/json" }
  const control = (type) =>
    fetch(`${baseUrl}/v1/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ version: 1, type, payload: { sessionId: "reused" } }),
    })
  const starting = control("browser.screencast.start")
  while (!fail) await new Promise((resolve) => setImmediate(resolve))
  oldPublisher(Buffer.from("old"))
  await control("browser.session.close")
  await control("browser.screencast.start")
  fail(new Error("old capture failed"))
  assert.equal((await starting).status, 500)
  oldPublisher(Buffer.from("late"))
  const response = await fetch(`${baseUrl}/v1/media/reused`, { headers })
  assert.equal(await response.text(), "replacement")
  await control("browser.session.close")
  newPublisher(Buffer.from("late replacement"))
  assert.equal((await fetch(`${baseUrl}/v1/media/reused`, { headers })).status, 204)
})

test("consumer retirement releases media even when CDP cleanup rejects and cannot release a replacement", async (t) => {
  const browser = serviceStub()
  let owner = null
  const publishers = []
  const retired = new Set()
  browser.isScreencastConsumerRetired = (_id, streamId) => retired.has(streamId)
  browser.startScreencast = async (_id, publish, { streamId }) => {
    owner = streamId
    publishers.push(publish)
  }
  browser.stopScreencastConsumer = async (_id, streamId, onRetired) => {
    retired.add(streamId)
    if (owner !== streamId) return false
    owner = null
    onRetired()
    throw new Error("CDP cleanup failed after retirement")
  }
  const baseUrl = await fixture(t, browser)
  const headers = { authorization: `Bearer ${"x".repeat(32)}`, "content-type": "application/json" }
  const control = (type, streamId) =>
    fetch(`${baseUrl}/v1/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ version: 1, type, payload: { sessionId: "s", streamId } }),
    })
  await control("browser.screencast.start", "old")
  assert.equal((await control("browser.screencast.stop", "old")).status, 500)
  publishers[0](Buffer.from("late"))
  assert.equal((await fetch(`${baseUrl}/v1/media/s`, { headers })).status, 204)
  await control("browser.screencast.start", "new")
  publishers[1](Buffer.from("new frame"))
  await control("browser.screencast.stop", "old")
  await control("browser.screencast.start", "old")
  assert.equal(publishers.length, 2)
  assert.equal(await (await fetch(`${baseUrl}/v1/media/s`, { headers })).text(), "new frame")
})

test("submission ops reach the service; a drain addresses its tab and is not audited", async (t) => {
  const calls = []
  const browser = serviceStub()
  browser.withPageTarget = async (sessionId, pageId, operation) => {
    calls.push(["target", sessionId, pageId])
    return operation()
  }
  browser.configureSubmissionGuard = async (...args) => {
    calls.push(["configure", ...args])
    return { mode: args[1] }
  }
  browser.drainSubmissions = async (...args) => {
    calls.push(["drain", ...args])
    return { pageId: "p2", reports: [], windowOpen: false }
  }
  browser.resolveSubmission = (...args) => {
    calls.push(["resolve", ...args])
    return { id: args[1], decision: args[2] }
  }
  const baseUrl = await fixture(t, browser)
  const headers = {
    authorization: `Bearer ${"x".repeat(32)}`,
    "content-type": "application/json",
  }
  const control = (type, payload) =>
    fetch(`${baseUrl}/v1/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ version: 1, type, payload }),
    }).then((response) => response.json())
  await control("browser.submission.configure", { sessionId: "s", mode: "hold" })
  const drained = await control("browser.submission.drain", {
    sessionId: "s",
    pageId: "p2",
    waitMs: 200,
  })
  await control("browser.submission.resolve", { sessionId: "s", holdId: "h1", decision: "refuse" })
  assert.deepEqual(calls, [
    ["configure", "s", "hold"],
    ["target", "s", "p2"],
    ["drain", "s", { waitMs: 200 }],
    ["resolve", "s", "h1", "refuse"],
  ])
  assert.deepEqual(drained.payload, { pageId: "p2", reports: [], windowOpen: false })

  const events = await fetch(`${baseUrl}/v1/events?after=0`, { headers }).then((response) =>
    response.json()
  )
  const operations = events.payload
    .filter((event) => event.kind === "runtime.operation")
    .map(({ operation, submissionMode, submissionDecision }) => ({
      operation,
      ...(submissionMode ? { submissionMode } : {}),
      ...(submissionDecision ? { submissionDecision } : {}),
    }))
  assert.deepEqual(operations, [
    { operation: "browser.submission.configure", submissionMode: "hold" },
    { operation: "browser.submission.resolve", submissionDecision: "refuse" },
  ])
})

test("RuntimeEventJournal.waitAfter wakes immediately on new events and resolves cleanly on close", async () => {
  const journal = new RuntimeEventJournal()
  const waiting = journal.waitAfter(0, 500)
  queueMicrotask(() => {
    journal.publish({ kind: "browser.event", type: "pages.changed", sessionId: "s1" })
  })
  const first = await waiting
  assert.equal(first.events.length, 1)
  assert.equal(first.events[0].type, "pages.changed")

  const closingWait = journal.waitAfter(first.cursor, 500)
  journal.close()
  assert.deepEqual(await closingWait, { events: [], cursor: 1, gap: false })
})

/** A runtime whose browser shutdown waits for `release`, plus the calls a Host makes on it. */
async function drainable(t, { browser = serviceStub(), supervisor = null, ...options } = {}) {
  let release
  const released = new Promise((resolve) => {
    release = resolve
  })
  const order = []
  browser.closeAll = async () => {
    order.push("browsers")
    await released
  }
  const eventJournal = new RuntimeEventJournal()
  const secret = "x".repeat(32)
  const runtime = createRuntimeServer({
    secret,
    browserService: browser,
    supervisor,
    eventJournal,
    ...options,
  })
  const { port } = await runtime.listen(0, "127.0.0.1")
  t.after(() => {
    release()
    return runtime.close()
  })
  const base = `http://127.0.0.1:${port}/v1`
  const headers = { authorization: `Bearer ${secret}`, "content-type": "application/json" }
  return {
    runtime,
    eventJournal,
    order,
    release,
    get: (route) => fetch(base + route, { headers }),
    control: (type, payload = {}) =>
      fetch(`${base}/control`, {
        method: "POST",
        headers,
        body: JSON.stringify({ version: 1, type, payload }),
      }),
  }
}

test("a stopping runtime is not ready and starts nothing new", async (t) => {
  const supervisor = new AgentSupervisor({ workspaceRoot: os.tmpdir(), killGraceMs: 200 })
  const host = await drainable(t, { supervisor })
  assert.equal((await host.get("/health")).status, 200)
  const closing = host.runtime.close()
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const health = await host.get("/health")
    assert.equal(health.status, 503)
    assert.equal((await health.json()).status, "draining")
    for (const [type, payload] of [
      ["agent.spawn", { id: `late-${attempt}`, command: process.execPath, args: ["-e", "0"] }],
      ["agent.send", { id: "late", message: "hi" }],
      ["browser.session.create", { id: "late" }],
      ["browser.navigate", { sessionId: "s", url: "https://example.com" }],
    ]) {
      const refused = await host.control(type, payload)
      assert.equal(refused.status, 503, type)
      const body = await refused.json()
      assert.equal(body.code, "runtime_draining", type)
      assert.equal(body.retryable, true, type)
    }
  }
  assert.deepEqual(supervisor.list(), [])
  // The Host can still read how accepted work ended, and end more of it.
  assert.equal((await host.control("agent.list")).status, 200)
  assert.equal((await host.control("browser.session.close", { sessionId: "s" })).status, 200)
  assert.equal((await host.get("/events?after=0")).status, 200)
  host.release()
  await closing
  await assert.rejects(() => host.get("/health"))
})

test("accepted work finishes before its browser closes, up to the drain deadline", async (t) => {
  const browser = serviceStub()
  const pending = []
  browser.navigate = () => new Promise((resolve) => pending.push(resolve))
  const host = await drainable(t, { browser, drainMs: 2_000 })
  const accepted = host.control("browser.navigate", { sessionId: "s", url: "https://a.example" })
  while (pending.length === 0) await new Promise((resolve) => setImmediate(resolve))
  const closing = host.runtime.close()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.deepEqual(host.order, [], "the browser stays open while accepted work runs")
  pending[0]()
  assert.equal((await accepted).status, 200)
  while (host.order.length === 0) await new Promise((resolve) => setImmediate(resolve))
  host.release()
  await closing

  const stuck = serviceStub()
  stuck.navigate = () => new Promise(() => {})
  const late = await drainable(t, { browser: stuck, drainMs: 40 })
  const abandoned = late.control("browser.navigate", { sessionId: "s", url: "https://a.example" })
  abandoned.catch(() => undefined)
  await new Promise((resolve) => setTimeout(resolve, 30))
  const started = Date.now()
  const stopping = late.runtime.close()
  while (late.order.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(Date.now() - started >= 35, "waits for the deadline")
  late.release()
  await stopping
  assert.ok(Date.now() - started < 5_000, "work that never ends cannot hold the runtime open")
  await assert.rejects(abandoned)
})

test("a browser that hangs on close does not keep agents running, and their exit is delivered", async (t) => {
  const supervisor = new AgentSupervisor({ workspaceRoot: os.tmpdir(), killGraceMs: 2_000 })
  const host = await drainable(t, { supervisor })
  const spawned = await host.control("agent.spawn", {
    id: "a",
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
    outputStream: true,
  })
  const { streamId } = (await spawned.json()).payload
  const closing = host.runtime.close()
  let exit
  for (let after = 0; !exit;) {
    const batch = await host.control("agent.events", { id: "a", streamId, after })
    assert.equal(batch.status, 200)
    const events = (await batch.json()).payload
    exit = events.find((event) => event.type === "exit")
    after = events.at(-1)?.sequence ?? after
  }
  assert.equal(exit.signal, "SIGTERM")
  assert.deepEqual(host.order, ["browsers"], "the browser close is still pending")
  host.release()
  await closing
})

test("a reader behind the event ring is told so and given the cursor to go on from", async (t) => {
  const host = await drainable(t)
  const events = async (query) => (await host.get(`/events?${query}`)).json()
  assert.deepEqual(await events("after=0"), { version: 1, type: "events", payload: [], cursor: 0 })
  host.eventJournal.publish({ type: "session.closed", sessionId: "s0" })
  const first = await events("after=0")
  assert.equal(first.gap, undefined)
  assert.equal(first.cursor, 1)
  for (let index = 0; index < 512; index += 1) {
    host.eventJournal.publish({ type: "pages.changed", sessionId: `s${index % 8}` })
  }
  const late = await events("after=0")
  assert.equal(late.payload.length, 512)
  assert.equal(JSON.stringify(late).includes("session.closed"), false)
  assert.equal(late.gap, true)
  assert.equal(late.cursor, 513)
  // A reader that has read everything dropped so far lost nothing.
  assert.equal((await events("after=1")).gap, undefined)
  // A cursor from before a restart is ahead of the new journal.
  const restarted = await events("after=9000&waitMs=1000")
  assert.equal(restarted.gap, true)
  assert.deepEqual(restarted.payload, [])
  assert.equal(restarted.cursor, 513)
  for (const after of ["-1", "x", "1.5"]) {
    const refused = await host.get(`/events?after=${after}`)
    assert.equal(refused.status, 400, after)
    assert.equal((await refused.json()).code, "invalid_cursor")
  }
})

test("an event reader gets only its session's events, without losing its place", async (t) => {
  const host = await drainable(t)
  const pages = [{ title: "local".repeat(60) }]
  for (let index = 0; index < 512; index += 1) {
    host.eventJournal.publish({ type: "pages.changed", sessionId: `s${index % 8}`, pages })
  }
  const all = Buffer.byteLength(await (await host.get("/events?after=0")).text())
  let scoped = 0
  const sequences = []
  for (let session = 0; session < 8; session += 1) {
    const text = await (await host.get(`/events?after=0&sessionId=s${session}`)).text()
    scoped += Buffer.byteLength(text)
    const batch = JSON.parse(text)
    assert.ok(batch.payload.every((event) => event.sessionId === `s${session}`))
    assert.equal(batch.cursor, 512)
    sequences.push(...batch.payload.map((event) => event.sequence))
  }
  assert.ok(scoped < all * 1.1, `8 readers moved ${scoped} bytes, one full read is ${all}`)
  assert.deepEqual(
    sequences.sort((a, b) => a - b),
    Array.from({ length: 512 }, (_, index) => index + 1)
  )

  // Another session's event neither wakes this reader nor ends its wait.
  let settled = false
  const waiting = host.get("/events?after=512&waitMs=1000&sessionId=quiet").then((response) => {
    settled = true
    return response.json()
  })
  await new Promise((resolve) => setTimeout(resolve, 50))
  host.eventJournal.publish({ type: "pages.changed", sessionId: "s1" })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(settled, false)
  host.eventJournal.publish({ type: "dialog.opened", sessionId: "quiet" })
  const woken = await waiting
  assert.deepEqual(
    woken.payload.map((event) => event.type),
    ["dialog.opened"]
  )
  assert.equal(woken.cursor, 514)
})

test("one session's reader does not acknowledge another session's credential", () => {
  const journal = new RuntimeEventJournal()
  journal.publish({ type: "credential.submitted", sessionId: "a", password: "pw", sensitive: true })
  journal.after(1, "b")
  assert.equal(journal.after(0, "a").events[0].password, "pw")
  journal.after(1, "a")
  assert.equal(journal.after(0, "a").events[0].password, undefined)
})

test("refused input, a busy runtime and an internal failure are told apart", async (t) => {
  const browser = serviceStub()
  const host = await drainable(t, { browser })
  const coded = (code) => Object.assign(new Error(`${code} happened`), { code })
  for (const [error, status, code] of [
    [coded("browser_option_invalid"), 400, "browser_option_invalid"],
    [coded("browser_session_not_found"), 400, "browser_session_not_found"],
    [coded("browser_session_quota_exceeded"), 409, "browser_session_quota_exceeded"],
    [coded("browser_profile_in_use"), 409, "browser_profile_in_use"],
    [coded("browser_dialog_pending"), 409, "browser_dialog_pending"],
    [coded("browser_runtime_shutting_down"), 503, "browser_runtime_shutting_down"],
    [coded("browser_snapshot_failed"), 500, "browser_snapshot_failed"],
    [new Error("page crashed"), 500, "runtime_error"],
    [new TypeError("x is not a function"), 500, "runtime_error"],
    // A Node code says what broke inside, not what the caller did wrong.
    [coded("ENOSPC"), 500, "runtime_error"],
    [coded("ERR_STREAM_DESTROYED"), 500, "runtime_error"],
  ]) {
    browser.navigate = async () => {
      throw error
    }
    const response = await host.control("browser.navigate", { sessionId: "s", url: "https://a" })
    const body = await response.json()
    assert.equal(response.status, status, code)
    assert.equal(body.code, code)
    assert.equal(body.message, error.message)
    assert.equal(body.retryable, status === 503 ? true : undefined)
  }
})

test("a malformed control request is the caller's error", async (t) => {
  const runtime = createRuntimeServer({ secret: "x".repeat(32), browserService: serviceStub() })
  const { port } = await runtime.listen(0, "127.0.0.1")
  t.after(() => runtime.close())
  const headers = { authorization: `Bearer ${"x".repeat(32)}` }
  const post = (body) =>
    fetch(`http://127.0.0.1:${port}/v1/control`, { method: "POST", headers, body })
  for (const body of ["", "{", "null", "[]", '"x"', '{"version":2,"type":"browser.pages"}']) {
    const response = await post(body)
    assert.equal(response.status, 400, body)
    assert.equal((await response.json()).code, "invalid_envelope", body)
  }
  const large = await post(JSON.stringify({ version: 1, type: "x", payload: "y".repeat(5e6) }))
  assert.equal(large.status, 413)
  assert.equal((await large.json()).code, "request_too_large")
  const media = await fetch(`http://127.0.0.1:${port}/v1/media/%E0%A4%A`, { headers })
  assert.equal(media.status, 400)
  assert.equal((await media.json()).code, "invalid_session_id")
})
