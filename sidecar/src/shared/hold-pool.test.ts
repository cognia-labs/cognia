import { test } from "node:test"
import assert from "node:assert/strict"

import { createHoldPool, type PoolHold } from "./hold-pool.ts"

test("a reservation takes everything left, and a sibling waits for it to settle", async () => {
  const pool = createHoldPool(0.25)
  const first = (await pool.reserve()) as PoolHold
  assert.equal(first.amount, 0.25)
  let second: PoolHold | string | undefined
  const waiting = pool.reserve().then((hold) => (second = hold))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(second, undefined)
  pool.settle(first, 0.1)
  await waiting
  assert.ok(typeof second === "object")
  assert.ok(Math.abs((second as PoolHold).amount - 0.15) < 1e-9)
})

test("a stop that reports nothing is charged the whole reservation", async () => {
  const pool = createHoldPool(100)
  const hold = (await pool.reserve()) as PoolHold
  pool.settle(hold, undefined)
  assert.equal(pool.spent(), 100)
  assert.equal(await pool.reserve(), "exhausted")
  // Settling twice charges once.
  pool.settle(hold, 5)
  assert.equal(pool.spent(), 100)
})

test("a waiting reservation gives up at its deadline or on cancellation", async () => {
  const pool = createHoldPool(10)
  const hold = (await pool.reserve()) as PoolHold
  assert.equal(await pool.reserve({ deadlineAt: Date.now() + 20 }), "deadline")
  const controller = new AbortController()
  const cancelled = pool.reserve({ signal: controller.signal })
  controller.abort()
  assert.equal(await cancelled, "aborted")
  pool.settle(hold, 1)
  assert.equal(pool.available(), 9)
})

test("no limit reserves without bound and charges what it is told", async () => {
  const pool = createHoldPool(undefined)
  const [a, b] = await Promise.all([pool.reserve(), pool.reserve()])
  assert.deepEqual([a, b], [{ amount: Infinity }, { amount: Infinity }])
  pool.settle(a as PoolHold, undefined)
  pool.settle(b as PoolHold, 3)
  pool.charge(2)
  assert.equal(pool.spent(), 5)
})

test("a negative charge corrects an earlier one and frees a waiting reservation", async () => {
  const pool = createHoldPool(10)
  pool.charge(10)
  const hold = (await pool.reserve()) as unknown
  assert.equal(hold, "exhausted")
  pool.charge(-4)
  assert.equal(pool.spent(), 6)
  pool.charge(-100)
  assert.equal(pool.spent(), 0)
})
