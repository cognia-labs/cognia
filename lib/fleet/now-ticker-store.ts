"use client"

export interface NowTickerStore {
  /** React `useSyncExternalStore` contract. */
  subscribe(onChange: () => void): () => void
  getSnapshot(): number
  /** SSR/static-export fallback (stable, matches the pre-subscribe snapshot). */
  getServerSnapshot(): number
  /** Drop the interval + listeners (tests/HMR). */
  resetForTests(): void
}

function createTicker(resolution: number): NowTickerStore {
  const listeners = new Set<() => void>()
  let now = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  function schedule() {
    const current = Date.now()
    const remainder = current % resolution
    now = resolution === 60_000 ? current - remainder : current
    timer = setTimeout(() => {
      schedule()
      for (const listener of listeners) listener()
    }, resolution - remainder)
  }
  function stop() {
    clearTimeout(timer)
    timer = undefined
  }
  return {
    subscribe(listener) {
      if (!listeners.size) schedule()
      listeners.add(listener)
      return () => {
        if (listeners.delete(listener) && !listeners.size) stop()
      }
    },
    getSnapshot: () => now,
    getServerSnapshot: () => 0,
    resetForTests() {
      stop()
      listeners.clear()
      now = 0
    },
  }
}

export const nowTickerStore = createTicker(1_000)
export const minuteTickerStore = createTicker(60_000)
