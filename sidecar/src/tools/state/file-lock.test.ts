import { test } from "node:test"
import assert from "node:assert/strict"
import { onFileUnlocked, withFileLock, withFileLocks } from "./file-lock.ts"

test("withFileLock serializes work per key", async () => {
  const order: string[] = []
  const slow = withFileLock("k", async () => {
    await new Promise((r) => setTimeout(r, 30))
    order.push("slow")
  })
  const fast = withFileLock("k", async () => {
    order.push("fast")
  })
  await Promise.all([slow, fast])
  assert.deepEqual(order, ["slow", "fast"])
})

test("withFileLock does not let a failure poison the chain, and rejects through", async () => {
  await assert.rejects(
    withFileLock("k2", async () => {
      throw new Error("boom")
    }),
    /boom/
  )
  const v = await withFileLock("k2", async () => 42)
  assert.equal(v, 42)
})

test("withFileLock runs different keys concurrently", async () => {
  let aStarted = false
  const a = withFileLock("ka", async () => {
    aStarted = true
    await new Promise((r) => setTimeout(r, 30))
  })
  const b = withFileLock("kb", async () => {
    // b should start while a is still pending
    assert.equal(aStarted, true)
    return "b"
  })
  assert.equal(await b, "b")
  await a
})

test("withFileLocks acquires deduplicated sorted locks without deadlock", async () => {
  const events: string[] = []
  const first = withFileLocks(["b", "a", "a"], async () => {
    events.push("first-start")
    await new Promise((r) => setTimeout(r, 20))
    events.push("first-end")
    return 1
  })
  const second = withFileLocks(["a", "b"], async () => {
    events.push("second-start")
    events.push("second-end")
    return 2
  })
  const results = await Promise.all([first, second])
  assert.deepEqual(results, [1, 2])
  assert.deepEqual(events, ["first-start", "first-end", "second-start", "second-end"])
})

test("every file that was locked is announced before its tool goes on, failed or not", async () => {
  const heard: string[] = []
  const stop = onFileUnlocked((key) => void heard.push(key))
  const stopFailing = onFileUnlocked(() => {
    throw new Error("a listener's own trouble")
  })
  try {
    await withFileLock("one", async () => undefined)
    assert.deepEqual(heard, ["one"])
    await assert.rejects(
      withFileLock("two", async () => {
        throw new Error("half written")
      }),
      /half written/
    )
    assert.deepEqual(heard, ["one", "two"])
    await withFileLocks(["b", "a"], () => undefined)
    assert.deepEqual(heard.slice(2).sort(), ["a", "b"])
  } finally {
    stop()
    stopFailing()
  }
  await withFileLock("three", () => undefined)
  assert.equal(heard.length, 4)
})
