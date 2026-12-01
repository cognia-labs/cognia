import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"

import { WarmBrowserPool } from "./warm-pool.mjs"

class FakeWarmBrowser extends EventEmitter {
  constructor(id) {
    super()
    this.id = id
    this.closed = false
    this.connected = true
  }
  isConnected() {
    return this.connected && !this.closed
  }
  async close() {
    this.closed = true
    this.connected = false
  }
}

test("WarmBrowserPool serves warm standby hits by launch key and replenishes asynchronously", async () => {
  let seq = 0
  const pool = new WarmBrowserPool({ maxSize: 2, ttlMs: 60_000 })
  const launch = async () => new FakeWarmBrowser(`b-${++seq}`)

  assert.equal(await pool.prewarm("key-a", launch), true)
  assert.equal(pool.stats().ready, 1)

  const acquired = await pool.acquire("key-a", launch)
  assert.equal(acquired.id, "b-1")
  assert.equal(pool.stats().hits, 1)
  assert.equal(pool.stats().misses, 0)

  // Allow background replenishment microtask to complete.
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(pool.stats().ready, 1)
  assert.equal(seq, 2)

  // A different launch key misses and never steals key-a's browser.
  const other = await pool.acquire("key-b", launch, { replenish: false })
  assert.equal(other.id, "b-3")
  assert.equal(pool.stats().misses, 1)

  await pool.closeAll()
  assert.equal(pool.stats().ready, 0)
})

test("WarmBrowserPool evicts expired or disconnected standby browsers", async () => {
  let now = 1_000
  let seq = 0
  const browsers = []
  const pool = new WarmBrowserPool({ maxSize: 2, ttlMs: 5_000, now: () => now })
  const launch = async () => {
    const b = new FakeWarmBrowser(`b-${++seq}`)
    browsers.push(b)
    return b
  }

  await pool.prewarm("k1", launch)
  await pool.prewarm("k2", launch)
  assert.equal(pool.stats().ready, 2)

  // Unexpected disconnect removes entry immediately.
  browsers[0].connected = false
  browsers[0].emit("disconnected")
  assert.equal(pool.stats().ready, 1)
  assert.equal(pool.stats().evicted, 1)

  // Advancing clock past ttlMs closes and evicts remaining standby browser.
  now += 6_000
  const pruned = await pool.pruneExpired()
  assert.equal(pruned, 1)
  assert.equal(browsers[1].closed, true)
  assert.equal(pool.stats().ready, 0)
})

test("WarmBrowserPool closes late-arriving launches after closeAll", async () => {
  let resolveLaunch
  const pool = new WarmBrowserPool({ maxSize: 1 })
  const pending = pool.prewarm(
    "k",
    () =>
      new Promise((resolve) => {
        resolveLaunch = resolve
      })
  )
  const lateBrowser = new FakeWarmBrowser("late")
  const closing = pool.closeAll()
  resolveLaunch(lateBrowser)
  await Promise.all([pending, closing])
  assert.equal(lateBrowser.closed, true)
  assert.equal(pool.stats().ready, 0)
})
