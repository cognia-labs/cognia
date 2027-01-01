import {
  registerWebview,
  unregisterWebviewsByPlugin,
  getWebview,
  getWebviewSnapshot,
  listWebviewsForContainer,
  subscribeWebviews,
  attachWebviewPoster,
  postMessageToWebview,
  dispatchWebviewMessage,
  onWebviewMessage,
  onWebviewFrameMessage,
  patchWebviewState,
  getWebviewState,
  setWebviewState,
  __resetWebviewsForTesting,
} from "./webview-registry"
import type { ResolvedPluginWebview } from "../../../types/plugin/plugin-webview"

function wv(over?: Partial<ResolvedPluginWebview>): ResolvedPluginWebview {
  return {
    pluginId: "p",
    viewId: "dash",
    containerId: "p:explorer",
    surface: "panel",
    srcDoc: "<html></html>",
    ...over,
  }
}

describe("webview-registry", () => {
  afterEach(() => __resetWebviewsForTesting())

  it("registers and lists webviews by container", () => {
    registerWebview(wv())
    expect(getWebview("p:dash")).toMatchObject({ viewId: "dash" })
    expect(listWebviewsForContainer("p:explorer").map((w) => w.viewId)).toEqual(["dash"])
    expect(listWebviewsForContainer("none")).toEqual([])
  })

  it("snapshot is identity-stable until mutation", () => {
    registerWebview(wv())
    const a = getWebviewSnapshot()
    expect(getWebviewSnapshot()).toBe(a)
    registerWebview(wv({ viewId: "other" }))
    expect(getWebviewSnapshot()).not.toBe(a)
  })

  it("disposer + bulk unregister remove webviews", () => {
    const dispose = registerWebview(wv())
    registerWebview(wv({ viewId: "two" }))
    dispose()
    expect(getWebview("p:dash")).toBeUndefined()
    registerWebview(wv({ pluginId: "q", viewId: "z", containerId: "q:c" }))
    expect(unregisterWebviewsByPlugin("p")).toBe(1)
    expect(getWebviewSnapshot().map((w) => w.pluginId)).toEqual(["q"])
  })

  it("a replaced webview's disposer leaves the one that replaced it", () => {
    const disposeFirst = registerWebview(wv())
    const disposeSecond = registerWebview(wv({ srcDoc: "<p></p>" }))
    setWebviewState("p:dash", { tab: 1 })
    disposeFirst()
    expect(getWebview("p:dash")?.srcDoc).toBe("<p></p>")
    expect(getWebviewState("p:dash")).toEqual({ tab: 1 })
    disposeSecond()
    expect(getWebview("p:dash")).toBeUndefined()
  })

  it("notifies subscribers", async () => {
    let calls = 0
    const unsub = subscribeWebviews(() => calls++)
    registerWebview(wv())
    await Promise.resolve()
    unsub()
    registerWebview(wv({ viewId: "x" }))
    await Promise.resolve()
    expect(calls).toBe(1)
  })

  describe("messaging", () => {
    it("posts to a webview only when a poster is attached", () => {
      registerWebview(wv())
      expect(postMessageToWebview("p:dash", { a: 1 })).toBe(false)
      const received: unknown[] = []
      const detach = attachWebviewPoster("p:dash", (data) => {
        received.push(data)
        return true
      })
      expect(postMessageToWebview("p:dash", { a: 1 })).toBe(true)
      expect(received).toEqual([{ a: 1 }])
      detach()
      expect(postMessageToWebview("p:dash", { a: 2 })).toBe(false)
    })

    it("limits replies to a frame and never passes its poster to ordinary plugin subscribers", () => {
      const first = jest.fn(() => true)
      const second = jest.fn(() => true)
      const offA = attachWebviewPoster("p:dash", first)
      const offB = attachWebviewPoster("p:dash", second)
      const subscriber = jest.fn()
      const off = onWebviewMessage("p:dash", subscriber)
      const detach = onWebviewFrameMessage("p:dash", (m, reply) => reply?.(m.data))
      dispatchWebviewMessage("p:dash", { data: "a" }, first)
      dispatchWebviewMessage("p:dash", { data: "b" }, second)
      dispatchWebviewMessage("p:dash", { data: "ambiguous" })
      expect(subscriber).toHaveBeenCalledWith({ data: "a" })
      expect(first.mock.calls).toEqual([["a"]])
      expect(second.mock.calls).toEqual([["b"]])
      detach()
      off()
      offA()
      offB()
    })

    it("merges changed fields at the owner and distributes accepted patches only to attached frames", () => {
      const first = jest.fn()
      const second = jest.fn()
      const offA = attachWebviewPoster("p:dash", () => true, first)
      const offB = attachWebviewPoster("p:dash", () => true, second)
      expect(patchWebviewState("p:dash", { probe: "id" })).toBe(true)
      offA()
      expect(patchWebviewState("p:dash", { badge: 4 })).toBe(true)
      expect(patchWebviewState("p:dash", { raw: "x".repeat(1024 * 1024) })).toBe(false)
      expect(getWebviewState("p:dash")).toEqual({ probe: "id", badge: 4 })
      expect(first.mock.calls).toEqual([[{ probe: "id" }]])
      expect(second.mock.calls).toEqual([[{ probe: "id" }], [{ probe: "id", badge: 4 }]])
      offB()
    })

    it("dispatches inbound messages to subscribers", () => {
      registerWebview(wv())
      const got: unknown[] = []
      const off = onWebviewMessage("p:dash", (m) => got.push(m.data))
      dispatchWebviewMessage("p:dash", { data: "hi" })
      off()
      dispatchWebviewMessage("p:dash", { data: "ignored" })
      expect(got).toEqual(["hi"])
    })

    it("a throwing poster is caught and returns false", () => {
      registerWebview(wv())
      attachWebviewPoster("p:dash", () => {
        throw new Error("boom")
      })
      expect(postMessageToWebview("p:dash", {})).toBe(false)
    })

    it("fans a message out to every attached poster", () => {
      // The mobile sheet force-mounts a second workbench, so the same webview
      // can have two live iframes; both must receive pushes.
      registerWebview(wv())
      const first: unknown[] = []
      const second: unknown[] = []
      const detachFirst = attachWebviewPoster("p:dash", (data) => {
        first.push(data)
        return true
      })
      attachWebviewPoster("p:dash", (data) => {
        second.push(data)
        return true
      })

      expect(postMessageToWebview("p:dash", { n: 1 })).toBe(true)
      expect(first).toEqual([{ n: 1 }])
      expect(second).toEqual([{ n: 1 }])

      detachFirst()
      expect(postMessageToWebview("p:dash", { n: 2 })).toBe(true)
      expect(first).toEqual([{ n: 1 }])
      expect(second).toEqual([{ n: 1 }, { n: 2 }])
    })

    it("keeps set-state across frame remounts but drops it with the plugin", () => {
      const dispose = registerWebview(wv())
      setWebviewState("p:dash", { draft: "hello" })
      // Posters/frames come and go; state survives them (it lives here, not on
      // the frame) …
      expect(getWebviewState("p:dash")).toEqual({ draft: "hello" })
      // … but not past the webview itself.
      dispose()
      expect(getWebviewState("p:dash")).toBeUndefined()

      registerWebview(wv())
      setWebviewState("p:dash", 1)
      unregisterWebviewsByPlugin("p")
      expect(getWebviewState("p:dash")).toBeUndefined()
    })

    it("one throwing poster does not starve the others", () => {
      registerWebview(wv())
      attachWebviewPoster("p:dash", () => {
        throw new Error("boom")
      })
      const received: unknown[] = []
      attachWebviewPoster("p:dash", (data) => {
        received.push(data)
        return true
      })
      expect(postMessageToWebview("p:dash", { ok: true })).toBe(true)
      expect(received).toEqual([{ ok: true }])
    })
  })
})
