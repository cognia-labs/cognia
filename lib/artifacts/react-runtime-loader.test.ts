/**
 * @jest-environment jsdom
 */

import {
  ARTIFACT_JSX_TRANSFORM_PATH,
  ARTIFACT_RUNTIME_MANIFEST_PATH,
  ArtifactRuntimeUnavailableError,
  loadArtifactReactRuntime,
  resetArtifactReactRuntimeForTests,
  transformArtifactJsx,
} from "./react-runtime-loader"

const MANIFEST = {
  schema: 1,
  reactVersion: "19.2.8",
  babelVersion: "8.0.4",
  files: {
    "react-runtime.js": { bytes: 1, sha256: "a" },
    "jsx-transform.js": { bytes: 1, sha256: "b" },
    "artifact-shell.js": { bytes: 1, sha256: "c" },
  },
}

const originalWorker = globalThis.Worker

function mockFetch(body: unknown, ok = true) {
  const fetchMock = jest.fn(async () => ({ ok, status: ok ? 200 : 404, json: async () => body }))
  globalThis.fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

beforeEach(() => {
  resetArtifactReactRuntimeForTests()
  jest.spyOn(console, "error").mockImplementation(() => undefined)
})

afterEach(() => {
  jest.restoreAllMocks()
  globalThis.Worker = originalWorker
})

describe("loadArtifactReactRuntime", () => {
  it("resolves absolute same-origin URLs for both bundles", async () => {
    mockFetch(MANIFEST)
    const runtime = await loadArtifactReactRuntime()
    expect(runtime.origin).toBe(window.location.origin)
    expect(runtime.reactRuntimeUrl).toBe(
      `${window.location.origin}/artifact-runtime/react-runtime.js`
    )
    expect(runtime.shellUrl).toBe(`${window.location.origin}/artifact-runtime/artifact-shell.js`)
    expect(runtime.reactVersion).toBe("19.2.8")
  })

  it("fetches the manifest once however many previews open", async () => {
    const fetchMock = mockFetch(MANIFEST)
    await Promise.all([loadArtifactReactRuntime(), loadArtifactReactRuntime()])
    await loadArtifactReactRuntime()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(ARTIFACT_RUNTIME_MANIFEST_PATH),
      expect.anything()
    )
  })

  it("fails loudly when the runtime is not being served", async () => {
    mockFetch(null, false)
    await expect(loadArtifactReactRuntime()).rejects.toBeInstanceOf(ArtifactRuntimeUnavailableError)
  })

  it("rejects a manifest that is missing a bundle instead of handing out a dead URL", async () => {
    mockFetch({ ...MANIFEST, files: { "react-runtime.js": { bytes: 1, sha256: "a" } } })
    await expect(loadArtifactReactRuntime()).rejects.toBeInstanceOf(ArtifactRuntimeUnavailableError)
  })

  it("does not cache the failure, so a mid-session rebuild is picked up", async () => {
    mockFetch(null, false)
    await expect(loadArtifactReactRuntime()).rejects.toThrow()
    mockFetch(MANIFEST)
    await expect(loadArtifactReactRuntime()).resolves.toMatchObject({ reactVersion: "19.2.8" })
  })

  it("retries a shared rejected manifest request once, then shares the successful runtime", async () => {
    const failedFetch = mockFetch(null, false)
    const first = loadArtifactReactRuntime()
    expect(loadArtifactReactRuntime()).toBe(first)
    await expect(first).rejects.toBeInstanceOf(ArtifactRuntimeUnavailableError)
    expect(failedFetch).toHaveBeenCalledTimes(1)
    const recoveredFetch = mockFetch(MANIFEST)
    const retry = loadArtifactReactRuntime()
    expect(retry).not.toBe(first)
    expect(loadArtifactReactRuntime()).toBe(retry)
    await expect(retry).resolves.toMatchObject({ reactVersion: "19.2.8" })
    expect(recoveredFetch).toHaveBeenCalledTimes(1)
  })
})

describe("transformArtifactJsx", () => {
  it("rejects an immediate reset before a Worker post and lets the same source retry", async () => {
    const post = jest.fn()
    class TestWorker {
      reply!: (event: MessageEvent) => void
      addEventListener(type: string, handler: (event: MessageEvent) => void) {
        if (type === "message") this.reply = handler
      }
      postMessage({ id }: { id: number }) {
        post()
        this.reply({
          data: { type: "cognia-artifact-jsx-result", id, code: "fresh" },
        } as MessageEvent)
      }
      terminate() {}
    }
    globalThis.Worker = TestWorker as unknown as typeof Worker
    const stale = transformArtifactJsx("pending")
    resetArtifactReactRuntimeForTests()
    const fresh = transformArtifactJsx("pending")
    await expect(stale).rejects.toThrow("reset")
    await expect(fresh).resolves.toMatchObject({ code: "fresh" })
    expect(post).toHaveBeenCalledTimes(1)
  })

  it("shares concurrent work by source and retries after a syntax failure", async () => {
    const post = jest.fn()
    class DeferredWorker {
      addEventListener(type: string, handler: (event: MessageEvent) => void) {
        if (type === "message") this.reply = handler
      }
      reply!: (event: MessageEvent) => void
      postMessage(message: { id: number; code: string }) {
        post(message.code)
        this.reply({
          data: {
            type: "cognia-artifact-jsx-result",
            id: message.id,
            ...(message.code === "invalid" ? { error: "bad JSX" } : { code: message.code }),
          },
        } as MessageEvent)
      }
      terminate() {}
    }
    globalThis.Worker = DeferredWorker as unknown as typeof Worker
    const calls = Array.from({ length: 8 }, () => transformArtifactJsx("first"))
    calls.push(transformArtifactJsx("second"))
    expect((await Promise.all(calls)).map((item) => item.code)).toEqual([
      ...Array(8).fill("first"),
      "second",
    ])
    expect(post.mock.calls).toEqual([["first"], ["second"]])
    const failures = await Promise.allSettled([
      transformArtifactJsx("invalid"),
      transformArtifactJsx("invalid"),
    ])
    expect(failures.map((r) => r.status)).toEqual(["rejected", "rejected"])
    await expect(transformArtifactJsx("invalid")).rejects.toThrow("bad JSX")
    expect(post.mock.calls.slice(2)).toEqual([["invalid"], ["invalid"]])
  })

  it("round-trips through a Worker so Babel never enters the preview frame", async () => {
    // 2.4 MB of @babel/standalone per frame — and 'unsafe-eval' to run it —
    // is exactly what putting the transform in the parent avoids.
    const posted: unknown[] = []
    class FakeWorker {
      listeners: Record<string, Array<(event: MessageEvent) => void>> = {}
      addEventListener(type: string, handler: (event: MessageEvent) => void) {
        ;(this.listeners[type] ??= []).push(handler)
      }
      postMessage(message: { id: number; code: string }) {
        posted.push(message)
        for (const handler of this.listeners.message ?? []) {
          handler({
            data: {
              type: "cognia-artifact-jsx-result",
              id: message.id,
              code: `transformed:${message.code}`,
              isModule: true,
            },
          } as MessageEvent)
        }
      }
      terminate() {}
    }
    globalThis.Worker = FakeWorker as unknown as typeof Worker

    await expect(transformArtifactJsx("<div/>")).resolves.toEqual({
      code: "transformed:<div/>",
      isModule: true,
    })
    expect(posted).toHaveLength(1)
  })

  it("surfaces a transform error rather than rendering nothing", async () => {
    class FailingWorker {
      listeners: Record<string, Array<(event: MessageEvent) => void>> = {}
      addEventListener(type: string, handler: (event: MessageEvent) => void) {
        ;(this.listeners[type] ??= []).push(handler)
      }
      postMessage(message: { id: number }) {
        for (const handler of this.listeners.message ?? []) {
          handler({
            data: { type: "cognia-artifact-jsx-result", id: message.id, error: "Unexpected token" },
          } as MessageEvent)
        }
      }
      terminate() {}
    }
    globalThis.Worker = FailingWorker as unknown as typeof Worker
    await expect(transformArtifactJsx("const = ")).rejects.toThrow("Unexpected token")
  })

  it("falls back to the main thread when a Worker cannot be constructed", async () => {
    globalThis.Worker = class {
      constructor() {
        throw new Error("workers disabled")
      }
    } as unknown as typeof Worker
    ;(globalThis as { CogniaArtifactJsx?: unknown }).CogniaArtifactJsx = {
      transform: (code: string) => ({ code: `inline:${code}`, isModule: false }),
    }
    await expect(transformArtifactJsx("<p/>")).resolves.toEqual({
      code: "inline:<p/>",
      isModule: false,
    })
  })

  it("reports the bundle path it could not load", async () => {
    globalThis.Worker = undefined as unknown as typeof Worker
    const appended: HTMLScriptElement[] = []
    jest.spyOn(document.head, "appendChild").mockImplementation(((node: HTMLScriptElement) => {
      appended.push(node)
      queueMicrotask(() => node.dispatchEvent(new Event("error")))
      return node
    }) as never)
    await expect(transformArtifactJsx("<p/>")).rejects.toBeInstanceOf(
      ArtifactRuntimeUnavailableError
    )
    expect(appended[0].src).toContain(ARTIFACT_JSX_TRANSFORM_PATH)
  })

  it("caches transformed JSX by source and shuts down an idle Worker", async () => {
    jest.useFakeTimers()
    const posted: unknown[] = []
    let terminated = 0
    let created = 0
    class CountingWorker {
      listeners: Record<string, Array<(event: MessageEvent) => void>> = {}
      constructor() {
        created += 1
      }
      addEventListener(type: string, handler: (event: MessageEvent) => void) {
        ;(this.listeners[type] ??= []).push(handler)
      }
      postMessage(message: { id: number; code: string }) {
        posted.push(message)
        for (const handler of this.listeners.message ?? []) {
          handler({
            data: {
              type: "cognia-artifact-jsx-result",
              id: message.id,
              code: `cached:${message.code}`,
              isModule: true,
            },
          } as MessageEvent)
        }
      }
      terminate() {
        terminated += 1
      }
    }
    globalThis.Worker = CountingWorker as unknown as typeof Worker
    try {
      const first = await transformArtifactJsx("const App = () => <div/>")
      const second = await transformArtifactJsx("const App = () => <div/>")
      expect(second).toEqual(first)
      expect(posted).toHaveLength(1)
      expect(created).toBe(1)

      jest.advanceTimersByTime(60_000)
      await Promise.resolve()
      expect(terminated).toBe(1)

      // A fresh cache-miss transform spins up a new Worker cleanly.
      await transformArtifactJsx("const App = () => <span/>")
      expect(created).toBe(2)
      expect(posted).toHaveLength(2)
    } finally {
      jest.useRealTimers()
    }
  })
})
