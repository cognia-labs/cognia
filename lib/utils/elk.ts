/**
 * The one elkjs instance, loaded on first use.
 *
 * elkjs is large and only a graph someone opened needs it, so it stays a
 * dynamic import. It lays out in a worker: a dense graph of 500 nodes takes
 * about 220 ms, which would hold up every click and frame meanwhile. `null`
 * when it cannot be loaded; a caller keeps the positions it has.
 */

export interface ElkNodeShape {
  id: string
  width?: number
  height?: number
  children?: ElkNodeShape[]
  edges?: ElkEdgeShape[]
  layoutOptions?: Record<string, string>
  x?: number
  y?: number
}

export interface ElkEdgeShape {
  id: string
  sources: string[]
  targets: string[]
}

export interface ElkInstance {
  layout(graph: ElkNodeShape): Promise<ElkNodeShape>
}

type ElkConstructor = new (options?: { workerFactory: () => Worker }) => ElkInstance & {
  knownLayoutAlgorithms(): Promise<unknown>
}

const constructorOf = (mod: unknown): ElkConstructor =>
  (mod as { default?: ElkConstructor }).default ?? (mod as ElkConstructor)

async function startElk(): Promise<ElkInstance> {
  if (typeof Worker === "undefined") {
    return new (constructorOf(await import("elkjs/lib/elk.bundled.js")))()
  }
  const Elk = constructorOf(await import("elkjs/lib/elk-api.js"))
  const worker = new Worker(new URL("./elk-worker.ts", import.meta.url), { type: "module" })
  // elkjs never settles a request to a worker that did not load, so the first
  // answer is awaited here, against the worker's own error.
  const failed = new Promise<never>((_resolve, reject) => {
    worker.addEventListener("error", (event) => {
      reject(new Error(event.message || "The layout worker could not be loaded"))
    })
  })
  const elk = new Elk({ workerFactory: () => worker })
  try {
    await Promise.race([elk.knownLayoutAlgorithms(), failed])
  } catch (error) {
    worker.terminate()
    throw error
  }
  return elk
}

let cachedElk: Promise<ElkInstance | null> | null = null

export function loadElk(): Promise<ElkInstance | null> {
  // A failed load is tried again the next time someone asks.
  cachedElk ??= startElk().catch(() => {
    cachedElk = null
    return null
  })
  return cachedElk
}
