/** @jest-environment jsdom */
jest.mock("@/lib/browser/local-client", () => ({
  localBrowser: {
    onEvent: jest.fn(),
    createSession: jest.fn(),
    closeSession: jest.fn(),
    subscribeFrames: jest.fn(),
    rpc: jest.fn(),
  },
}))

import { localBrowser, type LocalBrowserEvent } from "@/lib/browser/local-client"
import type { BrowserPageSummary } from "@/lib/browser/session-types"

import {
  MAX_PAGES_PER_OWNER,
  SHARED_BROWSER_IDLE_CLOSE_MS,
  answerSharedDialog,
  chatPageOwner,
  chatSessionOfOwner,
  ensureOwnerFocusPage,
  ensureSharedLocalBrowser,
  ensureTaggedPage,
  openOwnedPage,
  OwnerReleasedError,
  ownedPageEngine,
  ownerPages,
  releaseOwner,
  resetSharedLocalBrowserForTests,
  setFocusPageTagResolver,
  sharedLocalBrowserStore,
  subscribeSharedFrames,
  taggedPage,
} from "./shared-local-browser"

const client = localBrowser as unknown as Record<string, jest.Mock>

/** A runtime with one session: pages in order, one in front. */
let pages: BrowserPageSummary[] = []
let nextPage = 0
let emit: (event: LocalBrowserEvent) => void = () => undefined
const unsubscribeFrames = jest.fn()

function summary() {
  return pages.map((page) => ({ ...page }))
}

function pagesChanged() {
  emit({
    type: "pages.changed",
    sessionId: "shared-1",
    pages: summary(),
    activePageId: pages.find((page) => page.active)?.id ?? null,
  })
}

function addPage(url = "about:blank", active = false, openerId?: string): BrowserPageSummary {
  nextPage += 1
  const page: BrowserPageSummary = {
    id: `p${nextPage}`,
    url,
    title: "",
    active,
    ...(openerId ? { openerId } : {}),
  }
  if (active) for (const other of pages) other.active = false
  pages.push(page)
  return page
}

beforeEach(() => {
  jest.useRealTimers()
  jest.clearAllMocks()
  pages = []
  nextPage = 0
  resetSharedLocalBrowserForTests({ createSessionId: () => "shared-1", renderScale: 2 })
  client.onEvent.mockImplementation(async (callback) => {
    emit = callback
    return jest.fn()
  })
  client.createSession.mockImplementation(async ({ id }) => {
    addPage("about:blank", true)
    return { id }
  })
  client.closeSession.mockResolvedValue(undefined)
  client.subscribeFrames.mockResolvedValue(unsubscribeFrames)
  client.rpc.mockImplementation(async (op: string, payload: Record<string, unknown>) => {
    switch (op) {
      case "browser.pages":
        return summary()
      case "browser.page.create":
        return { ...addPage("about:blank", payload.activate !== false) }
      case "browser.page.activate":
        for (const page of pages) page.active = page.id === payload.pageId
        return undefined
      case "browser.page.close":
        pages = pages.filter((page) => page.id !== payload.pageId)
        return undefined
      default:
        return { ok: true }
    }
  })
})

describe("owners", () => {
  it("names a conversation's pages and reads the conversation back", () => {
    expect(chatPageOwner("s1")).toBe("chat:s1")
    expect(chatSessionOfOwner("chat:s1")).toBe("s1")
    expect(chatSessionOfOwner("pane:x")).toBeNull()
  })
})

describe("ensureSharedLocalBrowser", () => {
  it("creates one headless local session for every concurrent caller", async () => {
    const [a, b] = await Promise.all([ensureSharedLocalBrowser(), ensureSharedLocalBrowser()])
    expect(a).toBe("shared-1")
    expect(b).toBe("shared-1")
    expect(client.createSession).toHaveBeenCalledTimes(1)
    expect(client.createSession).toHaveBeenCalledWith({
      id: "shared-1",
      kind: "local",
      headless: true,
      allowFileUrls: true,
      // Launched at the display density so the screencast is Retina-sharp.
      deviceScaleFactor: 2,
    })
    expect(sharedLocalBrowserStore.getState()).toMatchObject({
      status: "ready",
      pages: [{ id: "p1" }],
    })
  })

  it("reports the runtime's error code when the session cannot be created", async () => {
    client.createSession.mockRejectedValueOnce("chromium_not_installed: install it first")
    await expect(ensureSharedLocalBrowser()).rejects.toMatchObject({
      code: "chromium_not_installed",
    })
    expect(sharedLocalBrowserStore.getState()).toMatchObject({
      status: "failed",
      sessionId: null,
      error: "chromium_not_installed: install it first",
    })
  })
})

describe("openOwnedPage", () => {
  it("hands the session's first blank page to the first owner, then opens behind", async () => {
    const first = await openOwnedPage("chat:a", { tag: "t1", activate: true })
    expect(first.id).toBe("p1")
    expect(client.rpc).not.toHaveBeenCalledWith("browser.page.create", expect.anything())

    const second = await openOwnedPage("chat:b", { tag: "t2" })
    expect(client.rpc).toHaveBeenCalledWith("browser.page.create", {
      sessionId: "shared-1",
      activate: false,
    })
    // Listed at once, before the runtime's debounced page list arrives.
    expect(taggedPage("chat:b", "t2")?.id).toBe(second.id)
    expect(ownerPages("chat:a").map((page) => page.id)).toEqual(["p1"])
    expect(sharedLocalBrowserStore.getState().focus).toEqual({
      "chat:a": "p1",
      "chat:b": second.id,
    })
  })

  it("refuses an owner past its page budget", async () => {
    for (let index = 0; index < MAX_PAGES_PER_OWNER; index += 1) await openOwnedPage("chat:a")
    await expect(openOwnedPage("chat:a")).rejects.toMatchObject({
      code: "browser_page_quota_exceeded",
    })
  })
})

describe("page list", () => {
  it("keeps the creator and focus when an older inventory finishes after an open", async () => {
    const front = await openOwnedPage("chat:a")
    const stale = summary().map((page) => ({ ...page, inventoryRevision: 1 }))
    const created = { ...addPage(), inventoryRevision: 2 }
    client.rpc.mockResolvedValueOnce(created)
    await openOwnedPage("chat:b", { tag: "background" })
    emit({ type: "pages.changed", sessionId: "shared-1", pages: stale })
    expect(sharedLocalBrowserStore.getState().focus["chat:b"]).toBe(created.id)
    emit({
      type: "pages.changed",
      sessionId: "shared-1",
      pages: summary().map((page) => ({ ...page, inventoryRevision: 2 })),
    })
    expect(taggedPage("chat:b", "background")?.id).toBe(created.id)
    expect(ownerPages("chat:a").map((p) => p.id)).toEqual([front.id])
  })

  it("gives a popup to its opener's owner, and a stray to the owner in front", async () => {
    const front = await openOwnedPage("chat:a", { activate: true })
    const behind = await openOwnedPage("chat:b")
    addPage("https://popup.test/", false, behind.id)
    addPage("https://stray.test/")
    pagesChanged()
    expect(ownerPages("chat:b").map((page) => page.url)).toEqual([
      "about:blank",
      "https://popup.test/",
    ])
    expect(ownerPages("chat:a").map((page) => page.id)).toEqual([front.id, "p4"])
    expect(sharedLocalBrowserStore.getState().owned.p3).toEqual({ owner: "chat:b", tag: null })
  })

  it("moves an owner's focus to a page it still has when its focus closes", async () => {
    const first = await openOwnedPage("chat:a")
    const second = await openOwnedPage("chat:a")
    expect(sharedLocalBrowserStore.getState().focus["chat:a"]).toBe(second.id)
    pages = pages.filter((page) => page.id !== second.id)
    pagesChanged()
    expect(sharedLocalBrowserStore.getState().focus["chat:a"]).toBe(first.id)
  })

  it("keeps a dialog against the page that raised it until it is answered", async () => {
    const page = await openOwnedPage("chat:a")
    emit({
      type: "dialog.opened",
      sessionId: "shared-1",
      pageId: page.id,
      dialog: { type: "confirm", message: "Sure?" },
    })
    expect(sharedLocalBrowserStore.getState().dialogs[page.id]).toEqual({
      type: "confirm",
      message: "Sure?",
    })
    await answerSharedDialog(page.id, { accept: true })
    expect(sharedLocalBrowserStore.getState().dialogs).toEqual({})
    expect(client.rpc).toHaveBeenCalledWith("browser.dialog.handle", {
      sessionId: "shared-1",
      pageId: page.id,
      accept: true,
    })
  })

  it("forgets everything when the runtime closes the session", async () => {
    await openOwnedPage("chat:a")
    emit({ type: "session.closed", sessionId: "shared-1" })
    expect(sharedLocalBrowserStore.getState()).toMatchObject({
      sessionId: null,
      status: "idle",
      owned: {},
    })
  })

  it("ignores another session's events", async () => {
    await openOwnedPage("chat:a")
    emit({ type: "session.closed", sessionId: "other" })
    expect(sharedLocalBrowserStore.getState().sessionId).toBe("shared-1")
  })
})

describe("releaseOwner", () => {
  it("closes the owner's pages and leaves the others and the session", async () => {
    const a = await openOwnedPage("chat:a")
    const b = await openOwnedPage("chat:b")
    await releaseOwner("chat:a")
    expect(client.rpc).toHaveBeenCalledWith("browser.page.close", {
      sessionId: "shared-1",
      pageId: a.id,
    })
    expect(client.rpc).not.toHaveBeenCalledWith("browser.page.close", {
      sessionId: "shared-1",
      pageId: b.id,
    })
    expect(sharedLocalBrowserStore.getState().focus).toEqual({ "chat:b": b.id })
    expect(client.closeSession).not.toHaveBeenCalled()
  })
})

describe("releaseOwner while a page is opening (A05)", () => {
  it("hands no page over when the owner is released while the session starts", async () => {
    let finish!: () => void
    const started = new Promise<void>((resolve) => {
      finish = resolve
    })
    client.createSession.mockImplementation(async ({ id }) => {
      await started
      addPage("about:blank", true)
      return { id }
    })
    const opening = ensureTaggedPage("chat:a", "t1", { activate: true })
    await releaseOwner("chat:a")
    finish()

    await expect(opening).rejects.toBeInstanceOf(OwnerReleasedError)
    await expect(opening).rejects.toMatchObject({ code: "browser_page_not_found" })
    expect(taggedPage("chat:a", "t1")).toBeNull()
    // The session's blank page stays a spare for whoever needs a page next.
    expect(sharedLocalBrowserStore.getState().owned).toEqual({})
    const next = await ensureTaggedPage("chat:a", "t1", { activate: true })
    expect(next.created).toBe(true)
    expect(sharedLocalBrowserStore.getState().owned[next.page.id]).toEqual({
      owner: "chat:a",
      tag: "t1",
    })
  })

  it("closes a page the runtime created after its owner was released, and never adopts it", async () => {
    await openOwnedPage("chat:z", { activate: true })
    const rpc = client.rpc.getMockImplementation()!
    let created!: () => void
    const creating = new Promise<void>((resolve) => {
      created = resolve
    })
    client.rpc.mockImplementation(async (op: string, payload: Record<string, unknown>) => {
      if (op === "browser.page.create") {
        await creating
        // The runtime lists the page before the opening hears back.
        const page = await rpc(op, payload)
        pagesChanged()
        return page
      }
      return rpc(op, payload)
    })
    const opening = openOwnedPage("chat:a", { tag: "t1" })
    await new Promise((resolve) => setTimeout(resolve, 0))
    await releaseOwner("chat:a")
    created()

    await expect(opening).rejects.toBeInstanceOf(OwnerReleasedError)
    const closed = client.rpc.mock.calls.filter(([op]) => op === "browser.page.close")
    expect(closed).toHaveLength(1)
    const pageId = (closed[0]![1] as { pageId: string }).pageId
    expect(pages.some((page) => page.id === pageId)).toBe(false)
    expect(sharedLocalBrowserStore.getState().owned[pageId]).toBeUndefined()
    // A page list still naming it (sent before the close landed) hands it to nobody.
    emit({
      type: "pages.changed",
      sessionId: "shared-1",
      pages: [...summary(), { id: pageId, url: "about:blank", title: "", active: false }],
      activePageId: summary().find((page) => page.active)?.id ?? null,
    })
    expect(sharedLocalBrowserStore.getState().owned[pageId]).toBeUndefined()
    expect(taggedPage("chat:a", "t1")).toBeNull()
  })

  it("leaves an opening that started after the release alone", async () => {
    await releaseOwner("chat:a")
    const page = await openOwnedPage("chat:a", { tag: "t1" })
    expect(sharedLocalBrowserStore.getState().owned[page.id]).toEqual({
      owner: "chat:a",
      tag: "t1",
    })
  })
})

describe("ownedPageEngine", () => {
  it("acts on the owner's focus page, opening one behind the user's on first use", async () => {
    const userPage = await openOwnedPage("chat:a", { activate: true })
    const engine = ownedPageEngine("chat:b")
    expect(engine.backend).toBe("local-chromium")
    await engine.navigate("https://b.test/")
    const focus = sharedLocalBrowserStore.getState().focus["chat:b"]
    expect(focus).not.toBe(userPage.id)
    expect(client.rpc).toHaveBeenCalledWith("browser.navigate", {
      sessionId: "shared-1",
      pageId: focus,
      url: "https://b.test/",
    })
    expect(pages.find((page) => page.active)?.id).toBe(userPage.id)
  })

  it("lists, switches and closes only the owner's own pages", async () => {
    const other = await openOwnedPage("chat:a")
    const engine = ownedPageEngine("chat:b")
    const created = (await engine.createPage("https://one.test/")) as BrowserPageSummary
    await engine.createPage()
    expect((await engine.listPages()).map((page) => page.id)).toEqual(
      ownerPages("chat:b").map((page) => page.id)
    )
    await engine.activatePage(created.id)
    expect(sharedLocalBrowserStore.getState().focus["chat:b"]).toBe(created.id)
    // Switching moves the agent's focus, never the page in front.
    expect(client.rpc).not.toHaveBeenCalledWith("browser.page.activate", expect.anything())
    await expect(engine.activatePage(other.id)).rejects.toMatchObject({
      code: "browser_page_not_found",
    })
    await expect(engine.closePage(other.id)).rejects.toMatchObject({
      code: "browser_page_not_found",
    })
  })

  it("reuses the owner's last page when it has no focus yet", async () => {
    const page = await openOwnedPage("chat:a")
    sharedLocalBrowserStore.setState({ focus: {} })
    expect(await ensureOwnerFocusPage("chat:a")).toBe(page.id)
  })

  it("caches ownedPageEngine identity per owner and evicts it on releaseOwner", async () => {
    const first = ownedPageEngine("chat:cache")
    const second = ownedPageEngine("chat:cache")
    const other = ownedPageEngine("chat:other")
    expect(second).toBe(first)
    expect(other).not.toBe(first)
    await releaseOwner("chat:cache")
    expect(ownedPageEngine("chat:cache")).not.toBe(first)
  })
})

describe("ensureTaggedPage", () => {
  it("opens one page per tag however many ask at once", async () => {
    await openOwnedPage("chat:z")
    const [a, b] = await Promise.all([
      ensureTaggedPage("chat:a", "t1"),
      ensureTaggedPage("chat:a", "t1"),
    ])
    expect(a.page.id).toBe(b.page.id)
    expect([a.created, b.created].sort()).toEqual([false, true])
    expect(await ensureTaggedPage("chat:a", "t1")).toEqual({ page: a.page, created: false })
  })

  it("gives an agent the tab on screen for its first page", async () => {
    await openOwnedPage("chat:z")
    setFocusPageTagResolver((owner) => (owner === "chat:a" ? "shown" : null))
    const pageId = await ensureOwnerFocusPage("chat:a")
    expect(taggedPage("chat:a", "shown")?.id).toBe(pageId)
    // Without a tab to take, it opens an untagged page of its own.
    const other = await ensureOwnerFocusPage("chat:b")
    expect(sharedLocalBrowserStore.getState().owned[other]).toEqual({ owner: "chat:b", tag: null })
  })
})

describe("frames and idle close", () => {
  it("subscribes the runtime once for every listener and stops with the last", async () => {
    await ensureSharedLocalBrowser()
    const one = jest.fn()
    const two = jest.fn()
    const offOne = subscribeSharedFrames(one)
    const offTwo = subscribeSharedFrames(two)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(client.subscribeFrames).toHaveBeenCalledTimes(1)
    const deliver = client.subscribeFrames.mock.calls[0][1] as (bytes: Uint8Array) => void
    deliver(new Uint8Array([1]))
    expect(one).toHaveBeenCalled()
    expect(two).toHaveBeenCalled()
    offOne()
    offTwo()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(unsubscribeFrames).toHaveBeenCalledTimes(1)
  })

  it("closes a session nobody holds a page in or watches", async () => {
    jest.useFakeTimers()
    await openOwnedPage("chat:a")
    await releaseOwner("chat:a")
    pagesChanged()
    jest.advanceTimersByTime(SHARED_BROWSER_IDLE_CLOSE_MS)
    expect(client.closeSession).toHaveBeenCalledWith("shared-1")
    expect(sharedLocalBrowserStore.getState().sessionId).toBeNull()
  })

  it("keeps a session that still holds an owned page", async () => {
    jest.useFakeTimers()
    await openOwnedPage("chat:a")
    pagesChanged()
    jest.advanceTimersByTime(SHARED_BROWSER_IDLE_CLOSE_MS * 2)
    expect(client.closeSession).not.toHaveBeenCalled()
  })
})

jest.mock("@/lib/browser/extensions-client", () => ({
  listExtensions: async () => [{ id: "ext", enabled: true, popupPath: "popup.html" }],
}))

describe("owner lifecycle", () => {
  it("coalesces untagged first calls even while the runtime is starting", async () => {
    const engine = ownedPageEngine("workflow:w")
    await Promise.all([engine.getPage(), engine.getPage()])
    expect(ownerPages("workflow:w")).toHaveLength(1)
  })
  it("does not recreate a released workflow's page after startup", async () => {
    const opening = ownedPageEngine("workflow:w").getPage()
    await releaseOwner("workflow:w")
    await expect(opening).rejects.toBeInstanceOf(OwnerReleasedError)
    expect(ownerPages("workflow:w")).toHaveLength(0)
  })
  it("never hands a blank tab from another pending create to a new owner", async () => {
    await openOwnedPage("chat:a")
    const { promise: pending, resolve } = Promise.withResolvers<BrowserPageSummary>()
    const opening = addPage()
    client.rpc.mockImplementationOnce(() => {
      pagesChanged()
      return pending
    })
    const first = openOwnedPage("chat:b")
    await Promise.resolve()
    const second = await openOwnedPage("chat:c")
    resolve(opening)
    expect((await first).id).toBe(opening.id)
    expect(second.id).not.toBe(opening.id)
    expect(ownerPages("chat:c")).toContainEqual(second)
  })
  it("reserves capacity before concurrent opens and closes excess popups", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 9 }, () => openOwnedPage("chat:a"))
    )
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(8)
    const popup = addPage("https://popup.test/", false, ownerPages("chat:a")[0].id)
    pagesChanged()
    expect(ownerPages("chat:a")).toHaveLength(8)
    expect(client.rpc).toHaveBeenCalledWith("browser.page.close", {
      sessionId: "shared-1",
      pageId: popup.id,
    })
    await ownedPageEngine("chat:a").closePage(ownerPages("chat:a")[0].id)
    await openOwnedPage("chat:a")
    expect(ownerPages("chat:a")).toHaveLength(8)
  })
  it("reclaims the session after failed discovery before retrying", async () => {
    client.rpc.mockRejectedValueOnce(new Error("no pages"))
    await expect(ensureSharedLocalBrowser()).rejects.toThrow()
    expect(client.closeSession).toHaveBeenCalledWith("shared-1")
    await ensureSharedLocalBrowser()
    expect(client.createSession).toHaveBeenCalledTimes(2)
  })
  it("retargets immediately after close even if a delayed stale listing arrives", async () => {
    const engine = ownedPageEngine("chat:a")
    const first = await openOwnedPage("chat:a")
    const second = await openOwnedPage("chat:a")
    const stale = summary()
    await engine.closePage(second.id)
    expect(await ensureOwnerFocusPage("chat:a")).toBe(first.id)
    emit({ type: "pages.changed", sessionId: "shared-1", pages: stale })
    expect(ownerPages("chat:a")).toEqual([first])
  })
  it("does not invent unsupported extension capabilities", () => {
    const engine = ownedPageEngine("chat:a")
    expect(engine.recordings).toBeUndefined()
    expect(engine.networkRules).toBeUndefined()
  })
  it("claims an extension tab for the caller without taking the foreground", async () => {
    const front = await openOwnedPage("chat:a", { activate: true })
    const agent = ownedPageEngine("chat:b")
    const rpc = client.rpc.getMockImplementation()!
    client.rpc.mockImplementation(async (op: string, payload: Record<string, unknown>) => {
      if (op !== "browser.extension.open") return rpc(op, payload)
      const page = addPage("chrome-extension://ext/popup.html", payload.activate !== false)
      pagesChanged()
      return page
    })
    const popup = (await agent.openExtension("ext", "popup")) as BrowserPageSummary
    expect((await agent.listPages()).map((p) => p.id)).toContain(popup.id)
    expect(sharedLocalBrowserStore.getState().activePageId).toBe(front.id)
    expect(await ensureOwnerFocusPage("chat:b")).toBe(popup.id)
  })
})
