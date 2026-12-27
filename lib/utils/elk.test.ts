import * as elkWorker from "elkjs/lib/elk-worker.js"

import type { ElkInstance } from "./elk"

/** A fresh module, because the instance is kept for the life of the page. */
async function freshLoadElk(): Promise<() => Promise<ElkInstance | null>> {
  jest.resetModules()
  return (await import("./elk")).loadElk
}

const pair = {
  id: "root",
  layoutOptions: { "elk.algorithm": "layered", "elk.direction": "RIGHT" },
  children: [
    { id: "a", width: 10, height: 10 },
    { id: "b", width: 10, height: 10 },
  ],
  edges: [{ id: "a-b", sources: ["a"], targets: ["b"] }],
}

// The package types its worker module as a type only.
const { Worker: InlineElkWorker } = elkWorker as unknown as {
  Worker: new () => {
    onmessage: (event: { data: unknown }) => void
    postMessage(message: unknown): void
  }
}

/** Answers like a browser worker that runs elkjs, or fails to load. */
class FakeWorker extends EventTarget {
  static loads = true
  static started: FakeWorker[] = []
  terminated = false
  onmessage: ((event: { data: unknown }) => void) | null = null
  private readonly inner = new InlineElkWorker()

  constructor() {
    super()
    FakeWorker.started.push(this)
    this.inner.onmessage = (event) => this.onmessage?.(event)
    if (!FakeWorker.loads) {
      setTimeout(() => this.dispatchEvent(new Event("error")), 0)
    }
  }
  postMessage(message: unknown): void {
    if (FakeWorker.loads) this.inner.postMessage(message)
  }
  terminate(): void {
    this.terminated = true
  }
}

const scope = globalThis as { Worker?: unknown }
const nativeWorker = scope.Worker
afterEach(() => {
  scope.Worker = nativeWorker
  FakeWorker.loads = true
  FakeWorker.started = []
})

describe("loadElk", () => {
  it("lays a small graph out left to right, and is one instance", async () => {
    scope.Worker = undefined
    const loadElk = await freshLoadElk()
    const elk = await loadElk()
    const result = await elk!.layout(pair)
    const [a, b] = result.children!
    expect(a.x!).toBeLessThan(b.x!)
    expect(await loadElk()).toBe(elk)
  })

  it("lays out in one worker where there are workers (WF70)", async () => {
    scope.Worker = FakeWorker
    const loadElk = await freshLoadElk()
    const [elk, again] = await Promise.all([loadElk(), loadElk()])
    expect(again).toBe(elk)
    const { children } = await elk!.layout(pair)
    expect(children![0].x!).toBeLessThan(children![1].x!)
    expect(FakeWorker.started).toHaveLength(1)
  })

  it("answers null when the worker cannot be loaded, and tries again when asked again", async () => {
    scope.Worker = FakeWorker
    FakeWorker.loads = false
    const loadElk = await freshLoadElk()
    expect(await loadElk()).toBeNull()
    expect(FakeWorker.started.map((worker) => worker.terminated)).toEqual([true])
    FakeWorker.loads = true
    expect(await loadElk()).not.toBeNull()
  })
})
