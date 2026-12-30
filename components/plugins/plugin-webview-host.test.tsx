/**
 * @jest-environment jsdom
 */

import { render, act, fireEvent } from "@testing-library/react"
import { PluginWebviewHost } from "./plugin-webview-host"
import {
  getWebviewState,
  postMessageToWebview,
  onWebviewMessage,
  __resetWebviewsForTesting,
} from "@/lib/plugin/registries/webview-registry"

afterEach(() => __resetWebviewsForTesting())

describe("PluginWebviewHost", () => {
  it("merges separate frame patches and restores peers and a newly mounted frame", () => {
    const mount = () => render(<PluginWebviewHost fullId="p:dash" srcDoc="x" />)
    const first = mount(),
      second = mount()
    const a = first.container.querySelector("iframe")!.contentWindow!
    const b = second.container.querySelector("iframe")!.contentWindow!
    const postA = jest.spyOn(a, "postMessage")
    const postB = jest.spyOn(b, "postMessage")
    const patch = (source: Window, state: object) =>
      window.dispatchEvent(
        new MessageEvent("message", { source, data: { __cogniaWebview: "patch-state", state } })
      )
    patch(a, { handle: "id" })
    patch(b, { badge: 1 })
    const state = { handle: "id", badge: 1 }
    expect(getWebviewState("p:dash")).toEqual(state)
    for (const post of [postA, postB])
      expect(post).toHaveBeenCalledWith({ __cogniaWebview: "restore-state", state }, "*")
    first.unmount()
    const third = mount()
    const frame = third.container.querySelector("iframe")!
    const postC = jest.spyOn(frame.contentWindow!, "postMessage")
    fireEvent.load(frame)
    expect(postC).toHaveBeenCalledWith({ __cogniaWebview: "restore-state", state }, "*")
    postA.mockClear()
    patch(b, { handle: null })
    expect(postA).not.toHaveBeenCalled()
    expect(getWebviewState("p:dash")).toEqual({ badge: 1, handle: null })
  })

  it("renders a sandboxed iframe WITHOUT allow-same-origin", () => {
    const { container } = render(
      <PluginWebviewHost fullId="p:dash" srcDoc="<h1>Hi</h1>" title="Dash" />
    )
    const iframe = container.querySelector("iframe")!
    expect(iframe).not.toBeNull()
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts")
    // The critical security property: opaque origin (no same-origin escape).
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin")
    expect(iframe.getAttribute("srcdoc")).toContain("<h1>Hi</h1>")
    expect(iframe.getAttribute("data-plugin-webview")).toBe("p:dash")
  })

  it("installs a poster so the plugin can post into the iframe", () => {
    render(<PluginWebviewHost fullId="p:dash" srcDoc="x" />)
    // contentWindow.postMessage is a no-op in jsdom but the poster returns true.
    expect(postMessageToWebview("p:dash", { hello: 1 })).toBe(true)
  })

  it("forwards iframe→host messages from this frame to registry listeners", () => {
    const { container } = render(<PluginWebviewHost fullId="p:dash" srcDoc="x" />)
    const iframe = container.querySelector("iframe")!
    const got: unknown[] = []
    onWebviewMessage("p:dash", (m) => got.push(m.data))

    act(() => {
      const evt = new MessageEvent("message", {
        data: { __cogniaWebview: "post", data: { ok: true } },
        source: iframe.contentWindow,
      })
      window.dispatchEvent(evt)
    })
    expect(got).toEqual([{ ok: true }])
  })

  it("ignores messages whose source is not this iframe (anti-spoof)", () => {
    render(<PluginWebviewHost fullId="p:dash" srcDoc="x" />)
    const got: unknown[] = []
    onWebviewMessage("p:dash", (m) => got.push(m.data))
    act(() => {
      // source defaults to null (not the iframe) → must be ignored.
      window.dispatchEvent(
        new MessageEvent("message", { data: { __cogniaWebview: "post", data: "spoof" } })
      )
    })
    expect(got).toEqual([])
  })

  it("detaches the poster on unmount", () => {
    const { unmount } = render(<PluginWebviewHost fullId="p:dash" srcDoc="x" />)
    expect(postMessageToWebview("p:dash", {})).toBe(true)
    unmount()
    expect(postMessageToWebview("p:dash", {})).toBe(false)
  })

  it("stores set-state host-side and seeds the next frame on load", () => {
    // The frame dies with every panel unmount, so `setState` only means
    // something if it lands host-side — this used to be silently dropped.
    const first = render(<PluginWebviewHost fullId="p:dash" srcDoc="x" />)
    const firstFrame = first.container.querySelector("iframe")!
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { __cogniaWebview: "set-state", state: { count: 3 } },
          source: firstFrame.contentWindow,
        })
      )
    })
    expect(getWebviewState("p:dash")).toEqual({ count: 3 })
    first.unmount()

    const second = render(<PluginWebviewHost fullId="p:dash" srcDoc="x" />)
    const secondFrame = second.container.querySelector("iframe") as HTMLIFrameElement
    const postSpy = jest.spyOn(secondFrame.contentWindow as Window, "postMessage")
    fireEvent.load(secondFrame)
    expect(postSpy).toHaveBeenCalledWith(
      { __cogniaWebview: "restore-state", state: { count: 3 } },
      "*"
    )
  })

  it("hands a per-frame poster that can transfer a MessagePort into the frame", () => {
    let post: ((data: unknown, transfer?: Transferable[]) => boolean) | undefined
    const { container } = render(
      <PluginWebviewHost fullId="p:dash" srcDoc="x" onFrameReady={(poster) => (post = poster)} />
    )
    const iframe = container.querySelector("iframe") as HTMLIFrameElement
    const postSpy = jest
      .spyOn(iframe.contentWindow as Window, "postMessage")
      .mockImplementation(() => undefined)
    const channel = new MessageChannel()
    expect(post?.({ type: "cognia.remote-desktop.port" }, [channel.port2])).toBe(true)
    expect(postSpy).toHaveBeenLastCalledWith(
      { __cogniaWebview: "host", data: { type: "cognia.remote-desktop.port" } },
      "*",
      [channel.port2]
    )
    expect(post?.({ plain: true })).toBe(true)
    expect(postSpy).toHaveBeenLastCalledWith(
      { __cogniaWebview: "host", data: { plain: true } },
      "*",
      []
    )
    channel.port1.close()
  })

  it("does not post a restore when no state was ever saved", () => {
    const { container } = render(<PluginWebviewHost fullId="p:dash" srcDoc="x" />)
    const iframe = container.querySelector("iframe") as HTMLIFrameElement
    const postSpy = jest.spyOn(iframe.contentWindow as Window, "postMessage")
    fireEvent.load(iframe)
    expect(postSpy).not.toHaveBeenCalled()
  })

  it("does not detach or re-invoke onFrameReady when parent re-renders with a fresh callback", () => {
    const firstCb = jest.fn()
    const secondCb = jest.fn()
    const { rerender } = render(
      <PluginWebviewHost fullId="p:dash" srcDoc="x" onFrameReady={firstCb} />
    )
    expect(firstCb).toHaveBeenCalledTimes(1)
    rerender(<PluginWebviewHost fullId="p:dash" srcDoc="x" onFrameReady={secondCb} />)
    expect(firstCb).toHaveBeenCalledTimes(1)
    expect(secondCb).not.toHaveBeenCalled()
    expect(postMessageToWebview("p:dash", { ok: true })).toBe(true)
  })

  it("rejects oversized set-state payloads (> 1 MiB) to protect renderer memory", () => {
    const { container } = render(<PluginWebviewHost fullId="p:dash" srcDoc="x" />)
    const iframe = container.querySelector("iframe")!
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { __cogniaWebview: "set-state", state: { ok: true } },
          source: iframe.contentWindow,
        })
      )
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { __cogniaWebview: "set-state", state: { huge: "x".repeat(1_200_000) } },
          source: iframe.contentWindow,
        })
      )
    })
    expect(getWebviewState("p:dash")).toEqual({ ok: true })
  })
})
