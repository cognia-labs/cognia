/**
 * The one elkjs instance, loaded on first use.
 *
 * elkjs is ~250 KB and only a graph someone opened needs it, so it stays a
 * dynamic import. `null` when the chunk cannot be loaded; a caller keeps the
 * positions it has.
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

let cachedElk: ElkInstance | null = null

export async function loadElk(): Promise<ElkInstance | null> {
  if (cachedElk) return cachedElk
  try {
    const mod = await import("elkjs/lib/elk.bundled.js")
    type ElkCtor = new () => ElkInstance
    const ElkCtor = ((mod as unknown as { default?: ElkCtor }).default ??
      (mod as unknown as ElkCtor)) as ElkCtor
    cachedElk = new ElkCtor()
    return cachedElk
  } catch {
    return null
  }
}
