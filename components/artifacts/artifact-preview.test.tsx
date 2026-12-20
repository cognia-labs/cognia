/**
 * @jest-environment jsdom
 */

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"

import {
  ArtifactFrameCaptureError,
  ArtifactFrameCaptureTimeoutError,
  captureArtifactFrame,
  hasArtifactFrameCapturer,
  __resetArtifactFrameCapturersForTests,
} from "@/lib/artifacts/frame-capture-registry"
import {
  __resetArtifactPickersForTests,
  armArtifactPicker,
  canPickArtifactElements,
} from "@/lib/artifacts/element-pick-registry"
import { PICKER_NODE_ATTRIBUTE } from "@/lib/artifacts/runtime/element-pick"
import { ArtifactPreviewOutdatedError, findArtifactPreview } from "@/lib/artifacts/preview-registry"
import { isInteractiveHtmlGranted } from "@/lib/artifacts/interactive-grant"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("./artifact-renderers", () => ({
  ArtifactRenderer: ({ type }: { type: string }) => (
    <div data-testid={`artifact-renderer-${type}`} />
  ),
  PluginArtifactRendererHost: () => <div data-testid="plugin-host" />,
  // Inline implementation so we don't have to evaluate the real module
  // (which transitively pulls shiki — an ESM that Jest can't load).
  resolveArtifactRenderPlan: (artifact: { type: string }) => {
    if (artifact.type === "jupyter") return { owner: "jupyter" as const }
    if (
      artifact.type === "code" ||
      artifact.type === "document" ||
      artifact.type === "mermaid" ||
      artifact.type === "chart" ||
      artifact.type === "math"
    ) {
      const rendererTypeMap: Record<string, string | undefined> = {
        code: "code",
        document: "document",
        mermaid: "mermaid",
        chart: "chart",
        math: "math",
      }
      return {
        owner: "builtin" as const,
        rendererType: rendererTypeMap[artifact.type] as
          "code" | "document" | "mermaid" | "chart" | "math" | undefined,
      }
    }
    return { owner: "runtime" as const }
  },
}))

const mockSettings: { artifacts?: { interactiveHtml?: boolean } } = {}
jest.mock("@/stores/settings", () => ({
  useSettingsStore: <T,>(selector: (state: { settings: typeof mockSettings }) => T) =>
    selector({ settings: mockSettings }),
}))

const transformArtifactJsx = jest.fn(async (code: string) => ({ code, isModule: false }))
const loadArtifactReactRuntime = jest.fn(async () => ({
  origin: "https://app.test",
  reactRuntimeUrl: "https://app.test/artifact-runtime/react-runtime.js",
  shellUrl: "https://app.test/artifact-runtime/artifact-shell.js",
  reactVersion: "19.2.8",
}))
jest.mock("@/lib/artifacts/react-runtime-loader", () => ({
  loadArtifactReactRuntime: (...args: unknown[]) => loadArtifactReactRuntime(...(args as [])),
  transformArtifactJsx: (...args: [string]) => transformArtifactJsx(...args),
}))

jest.mock("./jupyter-renderer", () => ({
  JupyterRenderer: ({ content }: { content: string }) => (
    <div data-testid="jupyter">{content.slice(0, 8)}</div>
  ),
}))

import { ArtifactPreview } from "./artifact-preview"
import { loggers } from "@cognia/logging"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import type { Artifact } from "@cognia/plugin-contract/types/artifact/artifact"
import type { StorageEntry } from "@/lib/artifacts/runtime/storage-protocol"

const dummy = (overrides: Partial<Artifact> = {}): Artifact => ({
  id: "a1",
  sessionId: "s",
  messageId: "m",
  type: "code",
  title: "t",
  content: "x",
  version: 1,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
})

beforeEach(() => {
  transformArtifactJsx.mockClear()
  loadArtifactReactRuntime.mockClear()
  __resetArtifactFrameCapturersForTests()
  delete mockSettings.artifacts
})

function dispatchFrame(iframe: HTMLIFrameElement, data: Record<string, unknown>) {
  const event = new MessageEvent("message", { data })
  Object.defineProperty(event, "source", { value: iframe.contentWindow })
  act(() => window.dispatchEvent(event))
}

async function bootFrame(iframe: HTMLIFrameElement) {
  await waitFor(() => expect(iframe.srcdoc).toContain("artifact-shell.js"))
  const post = jest.fn()
  iframe.contentWindow!.postMessage = post
  dispatchFrame(iframe, { type: "artifact-shell-ready" })
  await waitFor(() =>
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "render-component" }), "*")
  )
  return post
}

function latestRender(post: jest.Mock): { revision: number } {
  return post.mock.calls.filter(([message]) => message.type === "render-component").at(-1)![0]
}

describe("scripted preview recovery", () => {
  it("B18 holds the first capture through delayed runtime startup until the current revision is ready", async () => {
    let start!: (value: Awaited<ReturnType<typeof loadArtifactReactRuntime>>) => void
    const runtime = await loadArtifactReactRuntime()
    const startup = new Promise<typeof runtime>((resolve) => {
      start = resolve
    })
    loadArtifactReactRuntime.mockReturnValueOnce(startup)
    const artifact = dummy({ type: "react" })
    const { container, unmount } = render(<ArtifactPreview artifact={artifact} />)
    const iframe = container.querySelector("iframe")!
    const post = jest.fn()
    iframe.contentWindow!.postMessage = post
    const capture = captureArtifactFrame(artifact.id, artifact.content)
    const settled = capture.catch(() => null)
    try {
      expect(post).not.toHaveBeenCalled()
      await act(async () => start(runtime))
      await bootFrame(iframe)
      const currentPost = iframe.contentWindow!.postMessage as jest.Mock
      expect(currentPost).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "capture-snapshot" }),
        "*"
      )
      dispatchFrame(iframe, { ...latestRender(currentPost), type: "artifact-preview-ready" })
      const request = currentPost.mock.calls.find(
        ([message]) => message.type === "capture-snapshot"
      )![0]
      dispatchFrame(iframe, {
        type: "artifact-capture-result",
        requestId: request.requestId,
        html: "<p>first capture</p>",
        width: 100,
        height: 40,
      })
      await expect(capture).resolves.toMatchObject({ html: "<p>first capture</p>" })
    } finally {
      unmount()
      await settled
    }
  })

  it("B18 waits for the new revision, ignoring an older revision's ready", async () => {
    const artifact = dummy({ type: "react", content: "one" })
    const { container, rerender } = render(<ArtifactPreview artifact={artifact} />)
    const iframe = container.querySelector("iframe")!
    const post = await bootFrame(iframe)
    const old = latestRender(post)
    dispatchFrame(iframe, { ...old, type: "artifact-preview-ready" })
    rerender(<ArtifactPreview artifact={{ ...artifact, content: "two" }} />)
    await waitFor(() => expect(latestRender(post)).toMatchObject({ code: "two" }))
    const capture = captureArtifactFrame(artifact.id, "two")
    dispatchFrame(iframe, { ...old, type: "artifact-preview-ready" })
    expect(post).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "capture-snapshot" }),
      "*"
    )
    dispatchFrame(iframe, { ...latestRender(post), type: "artifact-preview-ready" })
    const request = post.mock.calls.find(([message]) => message.type === "capture-snapshot")![0]
    dispatchFrame(iframe, {
      type: "artifact-capture-result",
      requestId: request.requestId,
      html: "<p>two</p>",
      width: 10,
      height: 10,
    })
    await expect(capture).resolves.toMatchObject({ html: "<p>two</p>" })
  })

  it("B18 rejects a waiting capture immediately when the current revision fails", async () => {
    const artifact = dummy({ type: "react" })
    const { container } = render(<ArtifactPreview artifact={artifact} />)
    const iframe = container.querySelector("iframe")!
    const post = await bootFrame(iframe)
    const capture = captureArtifactFrame(artifact.id, artifact.content)
    const rejected = expect(capture).rejects.toThrow("startup failed")
    dispatchFrame(iframe, {
      ...latestRender(post),
      type: "artifact-preview-error",
      message: "startup failed",
    })
    await rejected
    expect(post).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "capture-snapshot" }),
      "*"
    )
  })

  it("B18 bounds the readiness wait with the capture timeout and never sends an expired request", async () => {
    const artifact = dummy({ type: "react" })
    const { container } = render(<ArtifactPreview artifact={artifact} />)
    const iframe = container.querySelector("iframe")!
    const post = await bootFrame(iframe)
    jest.useFakeTimers()
    try {
      const capture = captureArtifactFrame(artifact.id, artifact.content, { timeoutMs: 100 })
      const rejected = expect(capture).rejects.toBeInstanceOf(ArtifactFrameCaptureTimeoutError)
      await act(async () => jest.advanceTimersByTime(100))
      await rejected
      dispatchFrame(iframe, { ...latestRender(post), type: "artifact-preview-ready" })
      expect(post).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "capture-snapshot" }),
        "*"
      )
    } finally {
      jest.useRealTimers()
    }
  })

  it("B13 keeps capture available after a non-terminal runtime diagnostic", async () => {
    const artifact = dummy({ type: "react" })
    const { container } = render(<ArtifactPreview artifact={artifact} />)
    const iframe = container.querySelector("iframe")!
    const post = await bootFrame(iframe)
    dispatchFrame(iframe, { ...latestRender(post), type: "artifact-preview-ready" })
    dispatchFrame(iframe, {
      ...latestRender(post),
      type: "artifact-preview-runtime-warning",
      message: "click failed",
    })
    expect(screen.queryByRole("alert")).toBeNull()
    const capture = captureArtifactFrame(artifact.id, artifact.content)
    const request = post.mock.calls.find(([message]) => message.type === "capture-snapshot")![0]
    dispatchFrame(iframe, {
      type: "artifact-capture-result",
      requestId: request.requestId,
      html: "<button>still usable</button>",
      width: 10,
      height: 10,
    })
    await expect(capture).resolves.toMatchObject({ html: "<button>still usable</button>" })
  })

  it("B14 settles initial loading when the frame reports an execution error", async () => {
    const { container } = render(<ArtifactPreview artifact={dummy({ type: "react" })} />)
    const iframe = container.querySelector("iframe")!
    const post = await bootFrame(iframe)
    dispatchFrame(iframe, {
      ...latestRender(post),
      type: "artifact-preview-error",
      message: "execution failed",
    })
    expect(screen.getByRole("alert")).toHaveTextContent("execution failed")
    expect(container.querySelector(".absolute.inset-0.backdrop-blur-sm")).toBeNull()
  })

  it("B15 reboots a replacement frame on Retry and posts the current code", async () => {
    const { container } = render(
      <ArtifactPreview artifact={dummy({ type: "react", content: "revision one" })} />
    )
    const first = container.querySelector("iframe")!
    const post = await bootFrame(first)
    dispatchFrame(first, {
      ...latestRender(post),
      type: "artifact-preview-error",
      message: "broken",
    })
    fireEvent.click(screen.getByRole("alert").querySelector("button")!)
    const second = container.querySelector("iframe")!
    expect(second).not.toBe(first)
    const repost = await bootFrame(second)
    expect(latestRender(repost)).toMatchObject({ code: "revision one" })
    dispatchFrame(second, { ...latestRender(repost), type: "artifact-preview-ready" })
    expect(screen.queryByRole("alert")).toBeNull()
    expect(container.querySelector(".backdrop-blur-sm")).toBeNull()
  })

  it("B16 retries the loader after an initial runtime failure", async () => {
    loadArtifactReactRuntime.mockRejectedValueOnce(new Error("temporarily missing"))
    const { container } = render(<ArtifactPreview artifact={dummy({ type: "react" })} />)
    await screen.findByRole("alert")
    fireEvent.click(screen.getByRole("alert").querySelector("button")!)
    await waitFor(() => expect(loadArtifactReactRuntime).toHaveBeenCalledTimes(2))
    const iframe = container.querySelector("iframe")!
    const post = await bootFrame(iframe)
    dispatchFrame(iframe, { ...latestRender(post), type: "artifact-preview-ready" })
    expect(screen.queryByRole("alert")).toBeNull()
    expect(container.querySelector(".backdrop-blur-sm")).toBeNull()
  })

  it("B17 clears the error and capture refusal only when the corrected revision commits", async () => {
    transformArtifactJsx.mockRejectedValueOnce(new Error("bad syntax"))
    const artifact = dummy({ type: "react", content: "bad" })
    const { container, rerender } = render(<ArtifactPreview artifact={artifact} />)
    const iframe = container.querySelector("iframe")!
    await waitFor(() => expect(iframe.srcdoc).toContain("artifact-shell.js"))
    const post = jest.fn()
    iframe.contentWindow!.postMessage = post
    dispatchFrame(iframe, { type: "artifact-shell-ready" })
    await screen.findByRole("alert")
    await expect(captureArtifactFrame(artifact.id, artifact.content)).rejects.toThrow("bad syntax")
    rerender(<ArtifactPreview artifact={{ ...artifact, content: "fixed" }} />)
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        expect.objectContaining({ type: "render-component", code: "fixed" }),
        "*"
      )
    )
    expect(screen.getByRole("alert")).toHaveTextContent("bad syntax")
    dispatchFrame(iframe, { ...latestRender(post), type: "artifact-preview-ready" })
    expect(screen.queryByRole("alert")).toBeNull()
    expect(screen.queryByTestId("runtime-health-badge")).toBeNull()
    const capture = captureArtifactFrame(artifact.id, "fixed")
    const request = post.mock.calls.find(([message]) => message.type === "capture-snapshot")![0]
    dispatchFrame(iframe, {
      type: "artifact-capture-result",
      requestId: request.requestId,
      html: "<p>fixed</p>",
      width: 10,
      height: 10,
    })
    await expect(capture).resolves.toMatchObject({ html: "<p>fixed</p>" })
  })

  it("B17 ignores an older ready/error after a newer revision fails", async () => {
    const artifact = dummy({ type: "react", content: "one" })
    const { container, rerender } = render(<ArtifactPreview artifact={artifact} />)
    const iframe = container.querySelector("iframe")!
    const post = await bootFrame(iframe)
    const old = latestRender(post)
    rerender(<ArtifactPreview artifact={{ ...artifact, content: "two" }} />)
    await waitFor(() => expect(transformArtifactJsx).toHaveBeenCalledTimes(2))
    dispatchFrame(iframe, {
      ...latestRender(post),
      type: "artifact-preview-error",
      message: "new failure",
    })
    dispatchFrame(iframe, { ...latestRender(post), type: "artifact-preview-ready" })
    dispatchFrame(iframe, { ...old, type: "artifact-preview-ready" })
    dispatchFrame(iframe, { ...old, type: "artifact-preview-error", message: "old failure" })
    expect(screen.getByRole("alert")).toHaveTextContent("new failure")
    await expect(captureArtifactFrame(artifact.id, "two")).rejects.toThrow("new failure")
  })

  it.each(["resolve", "reject"] as const)(
    "ignores an obsolete compilation that later %ss",
    async (outcome) => {
      let resolveOld!: (value: { code: string; isModule: boolean }) => void
      let rejectOld!: (reason: Error) => void
      transformArtifactJsx.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            resolveOld = resolve
            rejectOld = reject
          })
      )
      const artifact = dummy({ type: "react", content: "old" })
      const { container, rerender } = render(<ArtifactPreview artifact={artifact} />)
      const iframe = container.querySelector("iframe")!
      await waitFor(() => expect(iframe.srcdoc).toContain("artifact-shell.js"))
      const post = jest.fn()
      iframe.contentWindow!.postMessage = post
      dispatchFrame(iframe, { type: "artifact-shell-ready" })
      await waitFor(() => expect(transformArtifactJsx).toHaveBeenCalledTimes(1))
      rerender(<ArtifactPreview artifact={{ ...artifact, content: "current" }} />)
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith(
          expect.objectContaining({ type: "render-component", code: "current" }),
          "*"
        )
      )
      dispatchFrame(iframe, { ...latestRender(post), type: "artifact-preview-ready" })
      await act(async () => {
        if (outcome === "resolve") resolveOld({ code: "obsolete", isModule: false })
        else rejectOld(new Error("obsolete error"))
      })
      expect(screen.queryByRole("alert")).toBeNull()
      expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ code: "obsolete" }), "*")
    }
  )
})

describe("ArtifactPreview", () => {
  it("delegates to a built-in renderer for code", () => {
    render(<ArtifactPreview artifact={dummy({ type: "code" })} />)
    expect(screen.getByTestId("artifact-renderer-code")).toBeInTheDocument()
  })

  it("delegates to ChartRenderer for chart artifacts", () => {
    render(<ArtifactPreview artifact={dummy({ type: "chart" })} />)
    expect(screen.getByTestId("artifact-renderer-chart")).toBeInTheDocument()
  })

  it("renders the JupyterRenderer for jupyter artifacts", () => {
    render(<ArtifactPreview artifact={dummy({ type: "jupyter", content: "{}" })} />)
    expect(screen.getByTestId("jupyter")).toBeInTheDocument()
  })

  it("renders an iframe sandbox for HTML artifacts", () => {
    const { container } = render(
      <ArtifactPreview artifact={dummy({ type: "html", content: "<html></html>" })} />
    )
    expect(container.querySelector("iframe")).not.toBeNull()
  })

  it("updates diagram theme variables without regenerating iframe content", async () => {
    document.documentElement.style.setProperty("--primary", "#3366ff")
    const { container } = render(
      <ArtifactPreview
        artifact={dummy({
          type: "html",
          content: "<html><body><p id='diagram-node'>diagram</p></body></html>",
          metadata: { rendererProfile: "diagram-design-v1" },
        })}
      />
    )
    const iframe = container.querySelector("iframe") as HTMLIFrameElement

    await waitFor(() =>
      expect(iframe.contentDocument?.documentElement.style.getPropertyValue("--primary")).toBe(
        "#3366ff"
      )
    )
    const diagramNode = iframe.contentDocument?.getElementById("diagram-node")

    document.documentElement.style.setProperty("--primary", "#ff3366")

    await waitFor(() =>
      expect(iframe.contentDocument?.documentElement.style.getPropertyValue("--primary")).toBe(
        "#ff3366"
      )
    )
    expect(iframe.contentDocument?.getElementById("diagram-node")).toBe(diagramNode)
    document.documentElement.style.removeProperty("--primary")
  })

  it("serves the React shell from the local runtime, with no external origin", async () => {
    const { container } = render(
      <ArtifactPreview artifact={dummy({ type: "react", content: "function App(){}" })} />
    )
    const iframe = container.querySelector("iframe") as HTMLIFrameElement | null
    expect(iframe).not.toBeNull()
    // The renderer schedules srcdoc population after a queueMicrotask + rAF in
    // production. waitFor polls until React's effect runs without race conditions.
    await waitFor(() => expect(loadArtifactReactRuntime).toHaveBeenCalled())
    await waitFor(() => {
      expect(iframe!.srcdoc).toContain("/artifact-runtime/react-runtime.js")
    })
    expect(iframe!.srcdoc).toContain("/artifact-runtime/artifact-shell.js")
    // React 19 publishes no UMD build; the CDN tags this replaced were a 404.
    expect(iframe!.srcdoc).not.toMatch(/unpkg\.com|cdn\.tailwindcss\.com/)
    expect(iframe!.getAttribute("sandbox")).toBe("allow-scripts")
  })

  it("pushes transformed code only after the frame's bootstrap says it is listening", async () => {
    const { container } = render(
      <ArtifactPreview artifact={dummy({ type: "react", content: "const App = () => <p/>" })} />
    )
    const iframe = container.querySelector("iframe") as HTMLIFrameElement
    await waitFor(() => expect(iframe.srcdoc).toContain("artifact-shell.js"))
    // Nothing is pushed on `load`: the script tags may still be executing.
    expect(transformArtifactJsx).not.toHaveBeenCalled()

    const post = jest.fn()
    const frameWindow = iframe.contentWindow as Window
    frameWindow.postMessage = post
    const event = new MessageEvent("message", { data: { type: "artifact-shell-ready" } })
    // The host filters by source, exactly as it does for a real frame.
    Object.defineProperty(event, "source", { value: frameWindow })
    window.dispatchEvent(event)

    await waitFor(() => expect(transformArtifactJsx).toHaveBeenCalledWith("const App = () => <p/>"))
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ type: "artifact-shell-config" }),
      expect.objectContaining({ targetOrigin: "*" })
    )
  })

  it("re-renders an edited React artifact in place, without re-navigating the frame", async () => {
    // The old shell built a NEW root per message, so the only way to show an
    // edit was to rebuild the whole document.
    const { container, rerender } = render(
      <ArtifactPreview artifact={dummy({ type: "react", content: "const App = () => 1" })} />
    )
    const iframe = container.querySelector("iframe") as HTMLIFrameElement
    await waitFor(() => expect(iframe.srcdoc).toContain("artifact-shell.js"))
    const frameWindow = iframe.contentWindow as Window
    frameWindow.postMessage = jest.fn()
    const ready = new MessageEvent("message", { data: { type: "artifact-shell-ready" } })
    Object.defineProperty(ready, "source", { value: frameWindow })
    window.dispatchEvent(ready)
    await waitFor(() => expect(transformArtifactJsx).toHaveBeenCalledTimes(1))
    const srcdocBefore = iframe.srcdoc

    rerender(
      <ArtifactPreview artifact={dummy({ type: "react", content: "const App = () => 2" })} />
    )
    await waitFor(() => expect(transformArtifactJsx).toHaveBeenCalledTimes(2))
    expect(container.querySelector("iframe")).toBe(iframe)
    expect(iframe.srcdoc).toBe(srcdocBefore)
  })

  describe("export capture", () => {
    it("asks the live frame for a snapshot and resolves with it", async () => {
      // The exporter cannot read this frame (opaque origin) and the frame
      // cannot rasterise itself, so PNG export is a conversation.
      const { container } = render(
        <ArtifactPreview artifact={dummy({ id: "r1", type: "react", content: "x" })} />
      )
      await waitFor(() => expect(hasArtifactFrameCapturer("r1")).toBe(true))
      const iframe = container.querySelector("iframe") as HTMLIFrameElement
      const post = await bootFrame(iframe)
      dispatchFrame(iframe, { ...latestRender(post), type: "artifact-preview-ready" })
      post.mockClear()

      const pending = captureArtifactFrame("r1", "x")
      await waitFor(() => expect(post).toHaveBeenCalled())
      const requestId = post.mock.calls[0][0].requestId
      expect(post.mock.calls[0][0].type).toBe("capture-snapshot")

      act(() => {
        const event = new MessageEvent("message", {
          data: {
            type: "artifact-capture-result",
            requestId,
            html: "<!DOCTYPE html><html><body>drawn</body></html>",
            width: 900,
            height: 400,
          },
        })
        // `source` is getter-only, and the component filters on it.
        Object.defineProperty(event, "source", { value: iframe.contentWindow })
        fireEvent(window, event)
      })
      await expect(pending).resolves.toEqual({
        html: "<!DOCTYPE html><html><body>drawn</body></html>",
        width: 900,
        height: 400,
      })
    })

    it("refuses rather than exporting a blank image when the frame failed", async () => {
      // A frame that never rendered would happily serialise its empty body.
      loadArtifactReactRuntime.mockRejectedValueOnce(new Error("gone"))
      render(<ArtifactPreview artifact={dummy({ id: "r2", type: "react", content: "x" })} />)
      await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument())
      await expect(captureArtifactFrame("r2", "x")).rejects.toBeInstanceOf(
        ArtifactFrameCaptureError
      )
    })

    it("stops answering once the preview unmounts", async () => {
      const { unmount } = render(
        <ArtifactPreview artifact={dummy({ id: "r3", type: "react", content: "x" })} />
      )
      await waitFor(() => expect(hasArtifactFrameCapturer("r3")).toBe(true))
      unmount()
      expect(await captureArtifactFrame("r3", "x")).toBeNull()
    })

    it("binds a renderer node to the revision it has committed (C08)", () => {
      const artifact = dummy({ id: "c2", type: "chart", content: "[]" })
      const { rerender } = render(<ArtifactPreview artifact={artifact} />)
      expect(findArtifactPreview("c2", "[]")).toMatchObject({ node: expect.any(HTMLElement) })
      const next = '[{"name":"a","value":1}]'
      rerender(<ArtifactPreview artifact={{ ...artifact, content: next }} />)
      // An export of the old revision must not get the new one's pixels.
      expect(findArtifactPreview("c2", "[]")).toBe("outdated")
      expect(findArtifactPreview("c2", next)).toMatchObject({ node: expect.any(HTMLElement) })
    })

    it("refuses to answer for a revision its frame no longer shows (C08)", async () => {
      const artifact = dummy({ id: "r4", type: "react", content: "one" })
      const { rerender } = render(<ArtifactPreview artifact={artifact} />)
      await waitFor(() => expect(hasArtifactFrameCapturer("r4")).toBe(true))
      rerender(<ArtifactPreview artifact={{ ...artifact, content: "two" }} />)
      await expect(captureArtifactFrame("r4", "one", { catchUpMs: 50 })).rejects.toBeInstanceOf(
        ArtifactPreviewOutdatedError
      )
    })

    it("never registers for a renderer type, which is read from the DOM instead", () => {
      render(<ArtifactPreview artifact={dummy({ id: "c1", type: "chart", content: "[]" })} />)
      expect(hasArtifactFrameCapturer("c1")).toBe(false)
    })
  })

  it("surfaces a specific failure when the local runtime is missing", async () => {
    loadArtifactReactRuntime.mockRejectedValueOnce(new Error("gone"))
    render(<ArtifactPreview artifact={dummy({ type: "react", content: "x" })} />)
    // Immediately, not after a 15 second CDN timeout.
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("runtimeInitFailed"))
  })

  describe("interactive HTML", () => {
    const scripted = () =>
      dummy({
        id: "html-1",
        type: "html",
        content: `<html><body><button onclick="go()">go</button><script>function go(){}</script></body></html>`,
      })

    it("B01 shares the live grant and releases it when the granting preview closes", () => {
      mockSettings.artifacts = { interactiveHtml: true }
      const artifact = scripted()
      const view = render(<ArtifactPreview artifact={artifact} />)
      expect(isInteractiveHtmlGranted(artifact, true)).toBe(false)
      fireEvent.click(screen.getByRole("button", { name: "interactiveRunAction" }))
      expect(isInteractiveHtmlGranted(artifact, true)).toBe(true)
      view.unmount()
      expect(isInteractiveHtmlGranted(artifact, true)).toBe(false)
    })

    it("B01 keeps the per-artifact grant across live content revisions", () => {
      mockSettings.artifacts = { interactiveHtml: true }
      const artifact = scripted()
      const view = render(<ArtifactPreview artifact={artifact} />)
      fireEvent.click(screen.getByRole("button", { name: "interactiveRunAction" }))
      const revised = { ...artifact, content: "<script>changed()</script>" }
      view.rerender(<ArtifactPreview artifact={revised} />)
      expect(isInteractiveHtmlGranted(artifact, true)).toBe(true)
      expect(isInteractiveHtmlGranted(revised, true)).toBe(true)
      expect(view.container.querySelector("iframe")).toHaveAttribute("sandbox", "allow-scripts")
      const passive = { ...artifact, content: "<p>Static revision</p>" }
      view.rerender(<ArtifactPreview artifact={passive} />)
      expect(isInteractiveHtmlGranted(passive, true)).toBe(false)
      view.rerender(<ArtifactPreview artifact={artifact} />)
      expect(isInteractiveHtmlGranted(artifact, true)).toBe(true)
      expect(view.container.querySelector("iframe")).toHaveAttribute("sandbox", "allow-scripts")
    })

    it("B01 revokes the grant when switching artifacts or disabling the setting", () => {
      mockSettings.artifacts = { interactiveHtml: true }
      const artifact = scripted()
      const view = render(<ArtifactPreview artifact={artifact} />)
      fireEvent.click(screen.getByRole("button", { name: "interactiveRunAction" }))
      view.rerender(<ArtifactPreview artifact={{ ...artifact, id: "other-html" }} />)
      expect(isInteractiveHtmlGranted(artifact, true)).toBe(false)
      view.rerender(<ArtifactPreview artifact={artifact} />)
      expect(isInteractiveHtmlGranted(artifact, true)).toBe(false)
      fireEvent.click(screen.getByRole("button", { name: "interactiveRunAction" }))
      mockSettings.artifacts = { interactiveHtml: false }
      view.rerender(<ArtifactPreview artifact={artifact} />)
      expect(isInteractiveHtmlGranted(artifact, true)).toBe(false)
      mockSettings.artifacts = { interactiveHtml: true }
      view.rerender(<ArtifactPreview artifact={artifact} />)
      expect(isInteractiveHtmlGranted(artifact, true)).toBe(false)
    })

    it("offers nothing while the setting is off", () => {
      render(<ArtifactPreview artifact={scripted()} />)
      expect(screen.queryByTestId("artifact-interactive-bar")).toBeNull()
    })

    it("offers nothing for a document with no scripts, even with the setting on", () => {
      mockSettings.artifacts = { interactiveHtml: true }
      render(<ArtifactPreview artifact={dummy({ type: "html", content: "<p>report</p>" })} />)
      expect(screen.queryByTestId("artifact-interactive-bar")).toBeNull()
    })

    it("explains the scripts are inert and keeps the sanitised render until asked", () => {
      mockSettings.artifacts = { interactiveHtml: true }
      const { container } = render(<ArtifactPreview artifact={scripted()} />)
      expect(screen.getByTestId("artifact-interactive-bar")).toHaveTextContent(
        "interactiveOfferHint"
      )
      expect(screen.getByTestId("artifact-interactive-run")).toBeInTheDocument()
      // Still the static frame: same-origin, written in through contentDocument.
      expect(container.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-same-origin")
    })

    it("authorises one artifact only, and drops same-origin when it does", async () => {
      mockSettings.artifacts = { interactiveHtml: true }
      const { container } = render(<ArtifactPreview artifact={scripted()} />)
      fireEvent.click(screen.getByTestId("artifact-interactive-run"))
      await waitFor(() =>
        expect(container.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-scripts")
      )
      // Opaque origin: no host access, no cookies, no storage.
      expect(container.querySelector("iframe")?.getAttribute("sandbox")).not.toContain(
        "allow-same-origin"
      )
      await waitFor(() =>
        expect(container.querySelector("iframe")?.srcdoc).toContain("artifact-shell.js")
      )
      const srcdoc = container.querySelector("iframe")!.srcdoc
      // The handler was rewritten out of the markup; it comes back as a script.
      expect(srcdoc).not.toContain("onclick")
      expect(srcdoc).toContain("data-cognia-handler")
    })

    it("hands the lifted scripts over once the frame's bootstrap is listening", async () => {
      mockSettings.artifacts = { interactiveHtml: true }
      const { container } = render(<ArtifactPreview artifact={scripted()} />)
      fireEvent.click(screen.getByTestId("artifact-interactive-run"))
      const iframe = container.querySelector("iframe") as HTMLIFrameElement
      await waitFor(() => expect(iframe.srcdoc).toContain("artifact-shell.js"))
      const post = jest.fn()
      const frameWindow = iframe.contentWindow as Window
      frameWindow.postMessage = post
      const event = new MessageEvent("message", { data: { type: "artifact-shell-ready" } })
      Object.defineProperty(event, "source", { value: frameWindow })
      window.dispatchEvent(event)
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "run-scripts",
            scripts: expect.arrayContaining([expect.objectContaining({ code: "function go(){}" })]),
          }),
          "*"
        )
      )
    })

    it("hands the frame its storage before any of its code (ADR-0261 §4)", async () => {
      mockSettings.artifacts = { interactiveHtml: true }
      const seed: StorageEntry[] = [["todos", ["a"]]]
      const { container } = render(<ArtifactPreview artifact={scripted()} storageSeed={seed} />)
      fireEvent.click(screen.getByTestId("artifact-interactive-run"))
      const iframe = container.querySelector("iframe") as HTMLIFrameElement
      await waitFor(() => expect(iframe.srcdoc).toContain("artifact-shell.js"))
      const post = jest.fn()
      const frameWindow = iframe.contentWindow as Window
      frameWindow.postMessage = post
      const event = new MessageEvent("message", { data: { type: "artifact-shell-ready" } })
      Object.defineProperty(event, "source", { value: frameWindow })
      window.dispatchEvent(event)
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "run-scripts" }), "*")
      )
      const types = post.mock.calls.map(([message]) => (message as { type: string }).type)
      expect(types.indexOf("artifact-storage-init")).toBeGreaterThanOrEqual(0)
      expect(types.indexOf("artifact-storage-init")).toBeLessThan(types.indexOf("run-scripts"))
      const init = post.mock.calls.find(
        ([message]) => (message as { type: string }).type === "artifact-storage-init"
      )!
      // A copy of the seed, plus the port the frame's requests travel on.
      expect(init[0]).toEqual({ type: "artifact-storage-init", entries: [["todos", ["a"]]] })
      expect(init[2]).toHaveLength(1)
    })

    it("says so when a third-party script had to be dropped", async () => {
      mockSettings.artifacts = { interactiveHtml: true }
      render(
        <ArtifactPreview
          artifact={dummy({
            type: "html",
            content: `<html><body><script src="https://cdn.example/a.js"></script></body></html>`,
          })}
        />
      )
      fireEvent.click(screen.getByTestId("artifact-interactive-run"))
      await waitFor(() =>
        expect(screen.getByTestId("artifact-interactive-dropped")).toHaveTextContent(
          "interactiveDroppedScripts"
        )
      )
    })
  })

  it("stops spinning and says so when a scripted frame never announces itself", async () => {
    // The shape a CSP refusal takes: the bundles are served, the frame loads,
    // and nothing inside it ever runs. Without a deadline the panel spins.
    jest.useFakeTimers()
    try {
      render(<ArtifactPreview artifact={dummy({ type: "react", content: "x" })} />)
      await act(async () => {
        await Promise.resolve()
      })
      act(() => {
        jest.advanceTimersByTime(200)
      })
      await act(async () => {
        await Promise.resolve()
      })
      act(() => {
        jest.advanceTimersByTime(9000)
      })
      expect(screen.getByRole("alert")).toHaveTextContent("runtimeInitFailed")
    } finally {
      jest.useRealTimers()
    }
  })

  it("logs a warning when the iframe posts an artifact-preview-error", () => {
    const warnSpy = jest.spyOn(loggers.ui, "warn").mockImplementation()
    const { container } = render(
      <ArtifactPreview artifact={dummy({ type: "html", content: "<html></html>" })} />
    )
    const iframe = container.querySelector("iframe") as HTMLIFrameElement
    // Dispatch a fake "artifact-preview-error" message originating from the iframe.
    const event = new MessageEvent("message", {
      data: { type: "artifact-preview-error", message: "boom" },
      source: iframe.contentWindow,
    })
    Object.defineProperty(event, "source", { value: iframe.contentWindow })
    window.dispatchEvent(event)
    expect(warnSpy).toHaveBeenCalledWith(
      "artifacts.preview.iframe-error",
      expect.objectContaining({ message: "boom" })
    )
    warnSpy.mockRestore()
  })

  describe("persisting how the preview settled", () => {
    function seedArtifact(overrides: Partial<Artifact> = {}) {
      return useArtifactStore.getState().createArtifact({
        sessionId: "s",
        messageId: "m",
        type: "code",
        title: "t",
        content: "x",
        ...overrides,
      })
    }

    beforeEach(() => {
      useArtifactStore.setState({ artifacts: {} })
    })

    it("records a settled render so the workspace runtime filter has something to match", async () => {
      const artifact = seedArtifact()
      render(<ArtifactPreview artifact={artifact} />)

      await waitFor(() =>
        expect(useArtifactStore.getState().artifacts[artifact.id]?.metadata?.runtimeHealth).toBe(
          "ready"
        )
      )
      // Settling is not an edit: routing this through updateArtifact would spin
      // the version counter every time the panel opens.
      expect(useArtifactStore.getState().artifacts[artifact.id]?.version).toBe(artifact.version)
    })

    it("never writes the transient loading state", async () => {
      // An iframe artifact starts out loading; only the settled value lands.
      const artifact = seedArtifact({ type: "html", content: "<html></html>" })
      const written: Array<string | undefined> = []
      const unsubscribe = useArtifactStore.subscribe((state) =>
        written.push(state.artifacts[artifact.id]?.metadata?.runtimeHealth)
      )
      render(<ArtifactPreview artifact={artifact} />)

      await waitFor(() =>
        expect(
          useArtifactStore.getState().artifacts[artifact.id]?.metadata?.runtimeHealth
        ).toBeDefined()
      )
      expect(written).not.toContain("loading")
      unsubscribe()
    })

    it("leaves synthetic previews alone", async () => {
      // Canvas documents are projected onto a throwaway Artifact that has no
      // row in the store.
      render(<ArtifactPreview artifact={dummy({ id: "canvas-doc-1" })} />)

      await waitFor(() => expect(screen.getByTestId("artifact-renderer-code")).toBeInTheDocument())
      expect(useArtifactStore.getState().artifacts["canvas-doc-1"]).toBeUndefined()
    })
  })
})

describe("ArtifactPreview element picking", () => {
  beforeEach(() => {
    __resetArtifactPickersForTests()
  })

  it("does not claim the pick slot unless asked", () => {
    // The same artifact is previewed by the dock, the message stream, the
    // canvas pane and anything a plugin mounts. If every mount registered, the
    // dock's toolbar would arm whichever happened to mount last.
    render(<ArtifactPreview artifact={dummy({ type: "chart" })} />)
    expect(canPickArtifactElements("a1")).toBe(false)
  })

  it("claims it when the host renders the toggle", () => {
    render(<ArtifactPreview pickable artifact={dummy({ type: "chart" })} />)
    expect(canPickArtifactElements("a1")).toBe(true)
  })

  it("gives a jupyter notebook a pick root, so the toggle is not a lie", async () => {
    // `jupyter` is previewable, so the toolbar shows an ENABLED toggle for it.
    // Its render branch was the only renderer-transport one with no registered
    // node, so arming installed nothing at all: highlight never appeared,
    // clicks never picked, and Escape could not cancel.
    render(<ArtifactPreview pickable artifact={dummy({ type: "jupyter", content: "{}" })} />)

    const armed = armArtifactPicker("a1", { onPick: jest.fn() })
    expect(armed).toEqual(expect.any(Function))
    await waitFor(() =>
      expect(document.querySelectorAll(`[${PICKER_NODE_ATTRIBUTE}]`).length).toBeGreaterThan(0)
    )
    armed!()
    expect(document.querySelectorAll(`[${PICKER_NODE_ATTRIBUTE}]`)).toHaveLength(0)
  })

  it("installs a picker for the other renderer transports too", async () => {
    render(<ArtifactPreview pickable artifact={dummy({ type: "chart" })} />)
    const armed = armArtifactPicker("a1", { onPick: jest.fn() })!
    await waitFor(() =>
      expect(document.querySelectorAll(`[${PICKER_NODE_ATTRIBUTE}]`).length).toBeGreaterThan(0)
    )
    armed()
  })

  it("releases the picker when the preview unmounts", async () => {
    const view = render(<ArtifactPreview pickable artifact={dummy({ type: "chart" })} />)
    armArtifactPicker("a1", { onPick: jest.fn() })
    await waitFor(() =>
      expect(document.querySelectorAll(`[${PICKER_NODE_ATTRIBUTE}]`).length).toBeGreaterThan(0)
    )
    view.unmount()
    // A leaked picker swallows clicks in the capture phase — the artifact
    // would stay uninteractive with no visible cause.
    expect(document.querySelectorAll(`[${PICKER_NODE_ATTRIBUTE}]`)).toHaveLength(0)
    expect(canPickArtifactElements("a1")).toBe(false)
  })
})

describe("ArtifactPreview post-ready runtime errors", () => {
  it("shows a visible dismissible runtime error alert after ready while keeping the iframe mounted", async () => {
    const view = render(
      <ArtifactPreview
        artifact={dummy({
          id: "react-runtime-err",
          type: "react",
          content: "export default function App() { return <button>Hi</button> }",
        })}
      />
    )
    const iframe = view.container.querySelector("iframe") as HTMLIFrameElement
    const post = await bootFrame(iframe)
    const { revision } = latestRender(post)

    dispatchFrame(iframe, { type: "artifact-preview-ready", revision })

    // Stale revision or missing revision runtime error must be ignored.
    dispatchFrame(iframe, {
      type: "artifact-preview-runtime-error",
      revision: revision - 1,
      message: "stale boom",
    })
    dispatchFrame(iframe, {
      type: "artifact-preview-runtime-error",
      message: "missing revision boom",
    })
    expect(screen.queryByTestId("artifact-runtime-error")).not.toBeInTheDocument()

    // Current revision runtime error surfaces an alert while preserving the iframe.
    dispatchFrame(iframe, {
      type: "artifact-preview-runtime-error",
      revision,
      message: "Click exploded",
    })
    const alert = await screen.findByTestId("artifact-runtime-error")
    expect(alert).toHaveAttribute("role", "alert")
    expect(alert).toHaveTextContent("runtimeError")
    expect(view.container.querySelector("iframe")).toBe(iframe)

    // Dismissing clears the alert without unmounting the preview.
    fireEvent.click(within(alert).getByRole("button", { name: "dismissRuntimeError" }))
    expect(screen.queryByTestId("artifact-runtime-error")).not.toBeInTheDocument()
  })
})
