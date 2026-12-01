/**
 * Standby pool of pre-launched Chromium processes keyed by launch configuration
 * (DNS resolver rules + egress proxy fingerprint).
 *
 * Ephemeral cloud browser sessions acquire a warm browser matching their exact
 * launch key in milliseconds (only `browser.newContext()` + `newPage()` remain
 * on the critical path) while strictly preserving DNS pinning and proxy
 * isolation across sessions.
 */
export class WarmBrowserPool {
  constructor({ maxSize = 0, ttlMs = 5 * 60 * 1000, now = () => Date.now() } = {}) {
    this.maxSize = Math.max(0, Math.trunc(Number(maxSize) || 0))
    this.ttlMs = Math.max(1_000, Math.trunc(Number(ttlMs) || 5 * 60 * 1000))
    this.now = now
    this.entries = []
    this.inflight = new Set()
    this.closed = false
    this.hits = 0
    this.misses = 0
    this.launches = 0
    this.evicted = 0
  }

  stats() {
    return {
      maxSize: this.maxSize,
      ready: this.entries.length,
      inflight: this.inflight.size,
      hits: this.hits,
      misses: this.misses,
      launches: this.launches,
      evicted: this.evicted,
    }
  }

  detachEntry(entry) {
    if (entry.onDisconnected && typeof entry.browser?.off === "function") {
      entry.browser.off("disconnected", entry.onDisconnected)
    }
  }

  /** Close and evict standby browsers older than `ttlMs` or already disconnected. */
  async pruneExpired() {
    if (this.entries.length === 0) return 0
    const cutoff = this.now()
    const keep = []
    const drop = []
    for (const entry of this.entries) {
      const disconnected =
        typeof entry.browser?.isConnected === "function" && !entry.browser.isConnected()
      if (disconnected || cutoff - entry.createdAt >= this.ttlMs) {
        drop.push(entry)
      } else {
        keep.push(entry)
      }
    }
    this.entries = keep
    if (drop.length === 0) return 0
    this.evicted += drop.length
    await Promise.allSettled(
      drop.map((entry) => {
        this.detachEntry(entry)
        return entry.browser?.close?.()
      })
    )
    return drop.length
  }

  /**
   * Launch one standby browser for `key` if the pool has spare capacity.
   * Returns `true` when a warm browser was parked in the pool, `false` otherwise.
   */
  prewarm(key, launchFn) {
    if (this.closed || this.maxSize <= 0) return Promise.resolve(false)
    if (this.entries.length + this.inflight.size >= this.maxSize) {
      return Promise.resolve(false)
    }
    const task = (async () => {
      let browser
      try {
        browser = await launchFn()
      } catch {
        return false
      }
      if (this.closed || this.entries.length >= this.maxSize) {
        await browser?.close?.().catch(() => undefined)
        return false
      }
      const entry = {
        key,
        browser,
        createdAt: this.now(),
        onDisconnected: null,
      }
      if (typeof browser?.on === "function") {
        entry.onDisconnected = () => {
          const idx = this.entries.indexOf(entry)
          if (idx !== -1) {
            this.entries.splice(idx, 1)
            this.evicted += 1
          }
        }
        browser.on("disconnected", entry.onDisconnected)
      }
      this.entries.push(entry)
      this.launches += 1
      return true
    })()
    this.inflight.add(task)
    void task.finally(() => this.inflight.delete(task))
    return task
  }

  /**
   * Acquire a browser matching `key`, returning a standby hit immediately or
   * falling back to `launchFn()`. Triggers asynchronous replenishment when the
   * pool has capacity (`maxSize > 0`).
   */
  async acquire(key, launchFn, { replenish = true } = {}) {
    if (this.maxSize > 0 && !this.closed) {
      await this.pruneExpired()
      const idx = this.entries.findIndex((entry) => entry.key === key)
      if (idx !== -1) {
        const [entry] = this.entries.splice(idx, 1)
        this.detachEntry(entry)
        this.hits += 1
        if (replenish) void this.prewarm(key, launchFn)
        return entry.browser
      }
      this.misses += 1
    }
    const browser = await launchFn()
    if (replenish && this.maxSize > 0 && !this.closed) {
      void this.prewarm(key, launchFn)
    }
    return browser
  }

  /** Drain and close every parked and in-flight standby browser. */
  async closeAll() {
    this.closed = true
    const parked = this.entries.splice(0, this.entries.length)
    await Promise.allSettled([
      ...parked.map((entry) => {
        this.detachEntry(entry)
        return entry.browser?.close?.()
      }),
      ...this.inflight,
    ])
  }
}
