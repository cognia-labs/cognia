/**
 * Recording and canvas input against a real Chromium: what counts as one
 * gesture, and which page an input belongs to, is decided by events no fake
 * reproduces.
 */
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { appendSteps } from "../../../lib/browser/recording/protocol.ts"
import { RemoteChromiumService } from "./browser-service.mjs"
import { WorkspaceFileBridge } from "./file-bridge.mjs"

/** Resolves once `ready` holds; a real browser gets there on its own time. */
async function until(ready, what) {
  const deadline = Date.now() + 5_000
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const source = (name) =>
  fs.readFile(new URL(`../../../lib/browser/${name}`, import.meta.url), "utf8")

/** A service with session `s`, its first page showing `html`. */
async function recording(t, html) {
  const { chromium } = await import("playwright-core")
  const executablePath =
    process.env.COGNIA_TEST_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath()
  try {
    await fs.access(executablePath)
  } catch (error) {
    if (process.env.COGNIA_TEST_CHROMIUM_EXECUTABLE_PATH) throw error
    t.skip("Playwright Chromium is not installed")
    return null
  }
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cognia-recording-"))
  let id = 0
  const service = new RemoteChromiumService({
    chromium: {
      launch: (options) => chromium.launch({ ...options, executablePath }),
      launchPersistentContext: (profile, options) =>
        chromium.launchPersistentContext(profile, { ...options, executablePath }),
    },
    mode: "local",
    overlayScript: await source("overlay.injected.js"),
    automationCoreScript: await source("automation-core.injected.js"),
    workspaceRoot,
    profilesRoot: path.join(workspaceRoot, ".profiles"),
    createId: () => `id-${++id}`,
    fileBridge: new WorkspaceFileBridge({ workspaceRoot }),
  })
  t.after(async () => {
    await service.closeAll()
    await fs.rm(workspaceRoot, { recursive: true, force: true })
  })
  await service.createSession({ id: "s", headless: true })
  const session = service.sessions.get("s")
  const { page, pageId, record } = service.activeRecord(session)
  await page.goto("about:blank")
  await page.setContent(html)
  const take = async (steps = []) =>
    appendSteps(steps, await service.recordingControl("s", "drain"))
  const brief = (steps) =>
    steps
      .filter((step) => step.act !== "hover")
      .map((step) => [step.act, step.target?.selector, step.value ?? step.key ?? step.amount])
  return { service, session, page, pageId, record, take, brief }
}

const FORM = `<form onsubmit="event.preventDefault();log.push(q.value)">
  <input id="q"><button id="send">Send</button></form><script>window.log=[]</script>`

test("Enter in a form is one fill and one key press", async (t) => {
  const { service, page, take, brief } = (await recording(t, FORM)) ?? {}
  if (!service) return
  await service.recordingControl("s", "start")
  await page.focus("#q")
  await page.keyboard.type("apple")
  await page.keyboard.press("Enter")
  assert.deepEqual(await page.evaluate(() => window.log), ["apple"])
  assert.deepEqual(brief(await take()), [
    ["fill", "#q", "apple"],
    ["press_key", "#q", "Enter"],
  ])
})

test("text still being typed is part of the recording", async (t) => {
  const { service, page, take, brief } = (await recording(t, FORM)) ?? {}
  if (!service) return
  await service.recordingControl("s", "start")
  await page.focus("#q")
  await page.keyboard.type("app")
  let steps = await take()
  await page.keyboard.type("le")
  steps = await take(steps)
  assert.deepEqual(brief(steps), [["fill", "#q", "apple"]])
})

test("a label, a double click and a scrolled box are one step each", async (t) => {
  const { service, page, take, brief } =
    (await recording(
      t,
      `<label id="l" for="flag">Flag</label><input type="checkbox" id="flag"><button id="b">Open</button>
       <div id="box" style="height:80px;overflow:auto"><div style="height:900px">Rows</div></div>`
    )) ?? {}
  if (!service) return
  await page.mouse.move(100, 60)
  await service.recordingControl("s", "start")
  await page.click("#l")
  assert.equal(await page.isChecked("#flag"), true)
  let steps = await take()
  assert.deepEqual(brief(steps), [["click", "#l", undefined]])

  await page.click("#b")
  steps = await take([])
  await page.click("#b", { delay: 0, clickCount: 1 })
  steps = await take(steps)
  assert.equal(brief(steps).length, 2)

  await page.waitForTimeout(600)
  await page.dblclick("#b")
  assert.deepEqual(brief(await take()), [["double_click", "#b", undefined]])

  await page.hover("#box")
  await take()
  await page.mouse.wheel(0, 50)
  await page.mouse.wheel(0, 30)
  await page.waitForFunction(() => document.querySelector("#box").scrollTop === 80)
  assert.deepEqual(brief(await take()), [["scroll", "#box", 80]])

  await page.evaluate(() => (document.querySelector("#box").scrollTop = 0))
  const ref = await service.resolveRecordedTarget("s", "#box")
  await service.act("s", ref, "scroll_by", { direction: "down", amount: 80 })
  assert.equal(await page.evaluate(() => document.querySelector("#box").scrollTop), 80)
})

test("a stopped recording leaves nothing behind in the next document", async (t) => {
  const { service, page } = (await recording(t, `<button id="b">Go</button>`)) ?? {}
  if (!service) return
  const pointer = () =>
    page.evaluate(() => Boolean(document.querySelector("#__cognia-click-pointer")))
  const open = async () => {
    await page.goto(`data:text/html,<button id=b>Go</button>`)
    await page.click("#b")
    return pointer()
  }
  await service.recordingControl("s", "start")
  assert.equal(await open(), true)
  assert.equal((await service.recordingControl("s", "drain")).at(-1).act, "click")
  await service.recordingControl("s", "stop")
  assert.equal(await open(), false)
  await service.recordingControl("s", "start")
  assert.equal(await open(), true)
})

test("a drain sends the page helpers to a new document only", async (t) => {
  const { service, record, page } = (await recording(t, `<button id="b">Go</button>`)) ?? {}
  if (!service) return
  await service.recordingControl("s", "start")
  const { cdp } = await record.recordingWorld
  const sent = []
  const send = cdp.send.bind(cdp)
  cdp.send = (method, params) => {
    sent.push(JSON.stringify(params ?? {}).length)
    return send(method, params)
  }
  for (let i = 0; i < 3; i++) await service.recordingControl("s", "drain")
  assert(Math.max(...sent) < 500, `largest message: ${Math.max(...sent)}`)
  await page.goto(`data:text/html,<button id=b>Go</button>`)
  await page.click("#b")
  assert.equal((await service.recordingControl("s", "drain")).at(-1).act, "click")
})

test("the click that opened a dialog can be read while the dialog waits", async (t) => {
  const { service, page, record } =
    (await recording(t, `<button id="b" onclick="confirm('Sure?')">Delete</button>`)) ?? {}
  if (!service) return
  await service.recordingControl("s", "start")
  const click = page.click("#b").catch(() => undefined)
  await until(() => record.pendingDialog, "the dialog")
  assert.equal((await service.recordingControl("s", "drain")).at(-1).act, "click")
  await service.recordingControl("s", "stop")
  assert.equal(record.recordingActive, false)
  await service.handleDialog("s", { accept: true })
  await click
})

test("each page records for itself, whichever is in front", async (t) => {
  const { service, page, pageId } = (await recording(t, `<button id="b">Go</button>`)) ?? {}
  if (!service) return
  const onFirst = (action) =>
    service.withPageTarget("s", pageId, () => service.recordingControl("s", action))
  await onFirst("start")
  await page.click("#b")
  await service.createPage("s")
  assert.notEqual(service.sessions.get("s").activePageId, pageId)
  assert.equal((await onFirst("drain")).at(-1).act, "click")
  await onFirst("stop")
  assert.equal(service.sessions.get("s").pages.get(pageId).recordingActive, false)
})

test("a recorded element is found by its name after the order changed", async (t) => {
  const { service, page } =
    (await recording(
      t,
      `<ul id="items"><li><button onclick="document.title='First'">First</button></li>
       <li><button onclick="document.title='Second'">Second</button></li></ul>`
    )) ?? {}
  if (!service) return
  await service.recordingControl("s", "start")
  await page.click("text=First")
  const { target } = (await service.recordingControl("s", "drain")).at(-1)
  await page.evaluate(() => {
    const list = document.querySelector("#items")
    list.prepend(list.lastElementChild)
    document.title = ""
  })
  const ref = await service.resolveRecordedTarget("s", target.selector, target)
  await service.act("s", ref, "click", {})
  assert.equal(await page.title(), "First")

  await page.evaluate(() => document.querySelector("li:last-child").remove())
  assert.equal(await service.resolveRecordedTarget("s", target.selector, target), "")
})

test("a button that every row has is found in the row it was recorded in", async (t) => {
  const row = (name) =>
    `<tr><td>${name}</td><td><button onclick="document.title='${name}'">Delete</button></td></tr>`
  const { service, page } =
    (await recording(t, `<table><tbody id="rows">${row("Ann")}${row("Bob")}</tbody></table>`)) ?? {}
  if (!service) return
  await service.recordingControl("s", "start")
  await page.click("tr:first-child button")
  const { target } = (await service.recordingControl("s", "drain")).at(-1)
  assert.equal(target.row, "Ann Delete")
  await page.evaluate(() => {
    const rows = document.querySelector("#rows")
    rows.prepend(rows.lastElementChild)
    document.title = ""
  })
  const ref = await service.resolveRecordedTarget("s", target.selector, target)
  await service.act("s", ref, "click", {})
  assert.equal(await page.title(), "Ann")

  // Only the button of the other row is left, in the place of the recorded one.
  await page.evaluate(() => document.querySelector("tr:last-child").remove())
  assert.equal(await service.resolveRecordedTarget("s", target.selector, target), "")
})

test("input goes to the page in the picture it was made on", async (t) => {
  const counter = `<body style="margin:0"><button style="width:200px;height:80px" onclick="document.title+='x'">Go</button>`
  const { service, session, page, pageId } = (await recording(t, counter)) ?? {}
  if (!service) return
  const frames = []
  await service.startScreencast("s", (bytes) => {
    const sequence = bytes.readUInt32BE(4)
    frames.push(sequence)
    void service.ackScreencastFrame("s", sequence)
  })
  await until(() => frames.length, "a frame")
  const first = frames.at(-1)
  const created = await service.createPage("s")
  const second = session.pages.get(created.id).page
  await second.setContent(counter)
  await until(() => session.framePages.at(-1).pageId === created.id, "the second page")

  const click = async (aim) => {
    const point = { x: 20, y: 20, button: "left", clickCount: 1 }
    for (const type of ["mousePressed", "mouseReleased"])
      await service.dispatchInput("s", { kind: "mouse", payload: { type, ...point }, ...aim })
  }
  await click({ frameSequence: first })
  await page.waitForFunction(() => document.title === "x")
  assert.equal(await second.title(), "")
  await click({ frameSequence: frames.at(-1) })
  await second.waitForFunction(() => document.title === "x")
  await click()
  await second.waitForFunction(() => document.title === "xx")

  // Nothing had been painted yet, but the client knew which page it showed.
  await click({ pageId })
  await page.waitForFunction(() => document.title === "xx")

  await service.closePage("s", pageId)
  await assert.rejects(() => click({ frameSequence: first }), { code: "browser_page_not_found" })
  assert.equal(await second.title(), "xx")
})

test("keys from the canvas edit and submit like a keyboard", async (t) => {
  const { service, page } = (await recording(t, FORM)) ?? {}
  if (!service) return
  await page.focus("#q")
  for (const [key, code] of [
    ["a", "KeyA"],
    ["b", "KeyB"],
    ["Backspace", "Backspace"],
    ["Enter", "Enter"],
  ]) {
    const text = key.length === 1 ? { text: key } : {}
    await service.dispatchInput("s", {
      kind: "key",
      payload: { type: "keyDown", key, code, modifiers: 0, ...text },
    })
    await service.dispatchInput("s", {
      kind: "key",
      payload: { type: "keyUp", key, code, modifiers: 0 },
    })
  }
  assert.deepEqual(await page.evaluate(() => window.log), ["a"])
})

test("documented key chords work, and a list keeps its choice when none is given", async (t) => {
  const { service, page } =
    (await recording(
      t,
      `<input id="p"><input id="q" value="text"><select id="s"><option>a</option><option selected>b</option></select>`
    )) ?? {}
  if (!service) return
  const ref = await service.resolveRecordedTarget("s", "#q")
  assert.equal((await service.pressKey("s", "shift+Tab", ref)).ok, true)
  assert.equal(await page.evaluate(() => document.activeElement.id), "p")
  await page.focus("#q")
  assert.equal((await service.pressKey("s", "ctrl+a")).ok, true)
  assert.equal((await service.pressKey("s", "end")).ok, true)

  const list = await service.resolveRecordedTarget("s", "#s")
  await assert.rejects(() => service.act("s", list, "select", {}), {
    code: "browser_option_invalid",
  })
  assert.equal(await page.inputValue("#s"), "b")
})
