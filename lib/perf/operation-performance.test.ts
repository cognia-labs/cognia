/** @jest-environment jsdom */
import {
  createOperationPerformanceRecorder,
  getOperationPerformanceRecorder,
  measureOperation,
  OPERATION_NAMES,
  OPERATION_GROUPS,
  OPERATION_PERFORMANCE_STORAGE_KEY,
  type OperationPerformanceDependencies,
  type OperationName,
} from "./operation-performance"
import { histogramQuantile } from "./histogram"

function fixture(dependencies: OperationPerformanceDependencies = {}) {
  let now = 100
  let scope: string | null = "account-a"
  const store = createOperationPerformanceRecorder({
    clock: () => now,
    isBrowser: () => true,
    readScope: () => scope,
    ...dependencies,
  })
  const release = store.connect()
  store.setEnabled(true)
  return {
    store,
    release,
    setNow: (value: number) => {
      now = value
    },
    setScope: (value: string | null) => {
      scope = value
      store.setScope(scope)
    },
  }
}
const row = (
  store: ReturnType<typeof createOperationPerformanceRecorder>,
  name: OperationName = "storage.messages.load"
) => store.getSnapshot().rows.find((item) => item.name === name)!

beforeEach(() => localStorage.clear())
afterEach(() => jest.restoreAllMocks())

it("defaults off and loads persisted opt-in before panel connection", () => {
  const recorder = createOperationPerformanceRecorder()
  const stable = recorder.getSnapshot()
  expect(recorder.getSnapshot()).toBe(stable)
  recorder.begin("storage.messages.load")()
  expect(row(recorder).count).toBe(0)
  localStorage.setItem(OPERATION_PERFORMANCE_STORAGE_KEY, JSON.stringify({ enabled: true }))
  const restored = createOperationPerformanceRecorder()
  restored.begin("storage.messages.load")()
  expect(row(restored).count).toBe(1)
  expect(restored.getServerSnapshot().settings.enabled).toBe(false)
  recorder.connect()()
  restored.connect()()
})

it("keeps collection independent of panel connections and cleanup idempotent", () => {
  const { store, release } = fixture()
  const other = store.connect()
  release()
  release()
  other()
  store.begin("storage.messages.load")()
  expect(row(store).count).toBe(1)
  store.connect()()
})

it("records zero durations, errors, cancellations and idempotent completion", () => {
  const { store, release, setNow } = fixture()
  const finish = store.begin("storage.messages.load")
  expect(row(store).inFlight).toBe(1)
  finish("error")
  finish("cancelled")
  const next = store.begin("storage.messages.load")
  setNow(120)
  next("cancelled")
  expect(row(store)).toMatchObject({
    count: 2,
    errors: 1,
    cancelled: 1,
    inFlight: 0,
    samples: 2,
    p50Ms: 10,
    p95Ms: 19,
    maxMs: 20,
    lastMs: 20,
  })
  const collected = store.collectInterval()
  expect(collected.observations).toMatchObject({
    "renderer.operation.count": 2,
    "renderer.operation.error.count": 1,
    "renderer.operation.cancelled.count": 1,
  })
  // A zero-length and a 20 ms call: the interval keeps both, not a p95.
  expect(collected.distributions["renderer.operation.duration.ms"]).toMatchObject({
    count: 2,
    minMs: 0,
    maxMs: 20,
  })
  expect(store.collectInterval().observations["renderer.operation.count"]).toBe(0)
  expect(row(store).count).toBe(2)
  release()
})

it("invalidates callbacks on clear, master toggle and per-group toggle", () => {
  const { store, release } = fixture()
  const stale = store.begin("storage.messages.load")
  store.clear()
  stale()
  expect(row(store).count).toBe(0)
  const staleOff = store.begin("storage.messages.load")
  store.setEnabled(false)
  store.setEnabled(true)
  staleOff()
  expect(row(store).count).toBe(0)
  const keep = store.begin("transport.local.call")
  const drop = store.begin("storage.messages.load")
  store.setGroupEnabled("storage", false)
  store.setGroupEnabled("storage", true)
  drop()
  keep()
  expect(row(store).count).toBe(0)
  expect(row(store, "transport.local.call").count).toBe(1)
  release()
})

it("keeps every interval duration with no sample cap and bounds rows", () => {
  const { store, release, setNow } = fixture()
  for (let i = 0; i < 510; i++) {
    setNow(i * 1000)
    const done = store.begin("storage.messages.load")
    setNow(i * 1000 + i)
    done()
  }
  expect(store.getSnapshot().rows).toHaveLength(OPERATION_NAMES.length)
  expect(row(store)).toMatchObject({
    count: 510,
    samples: 120,
    maxMs: 509,
    lastMs: 509,
    p50Ms: 449.5,
  })
  const collected = store.collectInterval()
  expect(collected.observations["renderer.operation.count"]).toBe(510)
  const durations = collected.distributions["renderer.operation.duration.ms"]
  expect(durations).toMatchObject({ count: 510, minMs: 0, maxMs: 509 })
  // True nearest-rank p95 of 0…509 ms is 484 ms; the buckets keep it within ~5%.
  expect(Math.abs(histogramQuantile(durations, 0.95)!.valueMs - 484) / 484).toBeLessThan(0.05)
  expect(store.collectInterval().distributions).toEqual({})
  release()
})

it("caps active operations and ignores unknown operation names", () => {
  const { store, release } = fixture()
  const pending = Array.from({ length: 257 }, () => store.begin("storage.messages.load"))
  store.begin("https://secret.invalid" as OperationName)()
  expect(row(store).inFlight).toBe(256)
  expect(store.getSnapshot().dropped).toBe(1)
  pending.forEach((done) => done())
  expect(row(store)).toMatchObject({ inFlight: 0, count: 257, samples: 120 })
  store.clear()
  expect(store.getSnapshot().dropped).toBe(0)
  release()
})

it("resetInterval preserves rows and in-flight callbacks and disabled all groups report null", () => {
  const { store, release } = fixture()
  store.begin("storage.messages.load")()
  const pending = store.begin("storage.messages.load")
  store.resetInterval()
  expect(store.collectInterval().observations).toMatchObject({
    "renderer.operation.count": 0,
    "renderer.operation.inflight.count": 1,
  })
  pending()
  expect(row(store).count).toBe(2)
  for (const group of OPERATION_GROUPS) store.setGroupEnabled(group, false)
  const disabled = store.collectInterval()
  expect(Object.values(disabled.observations).every((value) => value === null)).toBe(true)
  expect(disabled.distributions).toEqual({})
  release()
})

it("cross-tab opt-out cancels active operations and storage removal restores defaults", () => {
  const { store, release } = fixture()
  const stale = store.begin("storage.messages.load")
  localStorage.setItem(OPERATION_PERFORMANCE_STORAGE_KEY, JSON.stringify({ enabled: false }))
  window.dispatchEvent(new StorageEvent("storage", { key: OPERATION_PERFORMANCE_STORAGE_KEY }))
  stale()
  expect(store.getSnapshot().settings.enabled).toBe(false)
  expect(row(store).count).toBe(0)
  store.setEnabled(true)
  localStorage.clear()
  window.dispatchEvent(new StorageEvent("storage", { key: null }))
  expect(store.getSnapshot().settings.enabled).toBe(false)
  release()
})

it("fails closed on malformed persistence but applies session controls if writes fail", () => {
  const storage = {
    getItem: jest.fn(() => "{invalid"),
    setItem: jest.fn(() => {
      throw new Error("denied")
    }),
  }
  const store = createOperationPerformanceRecorder({ storage })
  const release = store.connect()
  expect(store.getSnapshot()).toMatchObject({
    settings: { enabled: false },
    persistenceError: true,
  })
  store.setEnabled(true)
  store.begin("storage.messages.load")()
  expect(row(store).count).toBe(1)
  store.setEnabled(false)
  expect(store.getSnapshot()).toMatchObject({
    settings: { enabled: false },
    persistenceError: true,
  })
  release()
})

it("drops previous scope history and pending callbacks, including lock to null", () => {
  const { store, setScope, release } = fixture()
  store.begin("storage.messages.load")()
  const pending = store.begin("storage.messages.load")
  setScope("account-b")
  pending()
  expect(row(store)).toMatchObject({ count: 0, inFlight: 0 })
  store.begin("storage.messages.load")()
  setScope(null)
  expect(row(store).count).toBe(0)
  expect(JSON.stringify(store.getSnapshot())).not.toContain("account-b")
  release()
})

it("detects scope changes at completion even before initializer subscription", () => {
  let scope = "a"
  const { store, release } = fixture({ readScope: () => scope })
  const pending = store.begin("storage.messages.load")
  scope = "b"
  pending()
  expect(row(store).count).toBe(0)
  release()
})

it("remains inert in SSR/headless and contains clock/subscriber failures", () => {
  const headless = createOperationPerformanceRecorder({ isBrowser: () => false })
  headless.setEnabled(true)
  headless.begin("storage.messages.load")()
  expect(row(headless).count).toBe(0)
  const { store, release } = fixture({
    clock: () => {
      throw new Error("no clock")
    },
  })
  store.subscribe(() => {
    throw new Error("broken view")
  })
  expect(() => store.begin("storage.messages.load")()).not.toThrow()
  expect(row(store)).toMatchObject({ count: 1, samples: 0, lastMs: null })
  release()
})

it("preserves original promise identity, values, AbortError and sync throw identity", async () => {
  const { store, release } = fixture()
  jest.spyOn(getOperationPerformanceRecorder(), "begin").mockImplementation(store.begin)
  const promise = Promise.resolve(42)
  const operation = jest.fn(() => promise)
  expect(measureOperation("storage.messages.load", operation)).toBe(promise)
  expect(operation).toHaveBeenCalledTimes(1)
  await promise
  const error = new DOMException("stop", "AbortError")
  const rejected = Promise.reject(error)
  expect(measureOperation("storage.messages.load", () => rejected)).toBe(rejected)
  await expect(rejected).rejects.toBe(error)
  const opaque = Object.create(null)
  Object.defineProperty(opaque, "name", {
    get: () => {
      throw new Error("getter")
    },
  })
  try {
    measureOperation("storage.messages.load", () => {
      throw opaque
    })
  } catch (caught) {
    expect(caught).toBe(opaque)
  }
  expect(row(store)).toMatchObject({ count: 3, errors: 1, cancelled: 1 })
  release()
})

it("preserves Dexie-style thenable identity and synchronous callback invocation", () => {
  const { store, release } = fixture()
  jest.spyOn(getOperationPerformanceRecorder(), "begin").mockImplementation(store.begin)
  const thenable = {
    then: jest.fn((fulfilled: (value: number) => void) => {
      fulfilled(7)
      return { then: jest.fn() }
    }),
  } as unknown as Promise<number>
  let called = false
  expect(
    measureOperation("storage.messages.write", () => {
      called = true
      return thenable
    })
  ).toBe(thenable)
  expect(called).toBe(true)
  expect(row(store, "storage.messages.write").count).toBe(1)
  release()
})

it("classifies unsuccessful HTTP responses without replacing results or propagating classifier failures", async () => {
  const { store, release } = fixture()
  jest.spyOn(getOperationPerformanceRecorder(), "begin").mockImplementation(store.begin)
  const promise = Promise.resolve({ ok: false })
  expect(
    measureOperation(
      "network.browser.fetch",
      () => promise,
      (response) => (response.ok ? "success" : "error")
    )
  ).toBe(promise)
  await promise
  await measureOperation(
    "network.browser.fetch",
    () => promise,
    () => {
      throw new Error("diagnostic")
    }
  )
  expect(row(store, "network.browser.fetch")).toMatchObject({ count: 2, errors: 1 })
  release()
})

it("reloads disconnected preferences before a pending operation can complete", () => {
  const { store, release } = fixture()
  const done = store.begin("storage.messages.load")
  release()
  localStorage.setItem(OPERATION_PERFORMANCE_STORAGE_KEY, JSON.stringify({ enabled: false }))
  done()
  expect(row(store).count).toBe(0)
  expect(store.getSnapshot().settings.enabled).toBe(false)
  store.connect()()
})

it("ignores sessionStorage events even when the key matches", () => {
  const { store, release } = fixture()
  const done = store.begin("storage.messages.load")
  localStorage.setItem(OPERATION_PERFORMANCE_STORAGE_KEY, JSON.stringify({ enabled: false }))
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: OPERATION_PERFORMANCE_STORAGE_KEY,
      storageArea: sessionStorage,
    })
  )
  done()
  expect(store.getSnapshot().settings.enabled).toBe(true)
  expect(row(store).count).toBe(1)
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: OPERATION_PERFORMANCE_STORAGE_KEY,
      storageArea: localStorage,
    })
  )
  expect(store.getSnapshot().settings.enabled).toBe(false)
  release()
})

it("keeps a failed persisted opt-out effective across reconnects and storage notifications", () => {
  let persisted = JSON.stringify({ enabled: true })
  let fail = true
  const storage = {
    getItem: () => persisted,
    setItem: (_key: string, value: string) => {
      if (fail) throw new Error("quota")
      persisted = value
    },
  }
  const store = createOperationPerformanceRecorder({ storage })
  const disconnect = store.connect()
  expect(store.getSnapshot().settings.enabled).toBe(true)
  store.setEnabled(false)
  disconnect()
  const reconnect = store.connect()
  window.dispatchEvent(new StorageEvent("storage", { key: OPERATION_PERFORMANCE_STORAGE_KEY }))
  store.begin("storage.messages.load")()
  expect(store.getSnapshot()).toMatchObject({
    settings: { enabled: false },
    persistenceError: true,
  })
  expect(row(store).count).toBe(0)
  fail = false
  store.setEnabled(false)
  expect(store.getSnapshot().persistenceError).toBe(false)
  persisted = JSON.stringify({ enabled: true })
  window.dispatchEvent(new StorageEvent("storage", { key: OPERATION_PERFORMANCE_STORAGE_KEY }))
  expect(store.getSnapshot().settings.enabled).toBe(true)
  reconnect()
})

it("does not attach promise handlers or invoke classifiers while collection is disabled", () => {
  const { store, release } = fixture()
  store.setEnabled(false)
  jest.spyOn(getOperationPerformanceRecorder(), "begin").mockImplementation(store.begin)
  const promise = Promise.resolve(1)
  const then = jest.spyOn(promise, "then")
  const classifier = jest.fn(() => "success" as const)
  expect(measureOperation("storage.messages.load", () => promise, classifier)).toBe(promise)
  expect(then).not.toHaveBeenCalled()
  expect(classifier).not.toHaveBeenCalled()
  release()
})

it("keeps an early boot sample when first connection has the same scope", () => {
  localStorage.setItem(OPERATION_PERFORMANCE_STORAGE_KEY, JSON.stringify({ enabled: true }))
  const store = createOperationPerformanceRecorder({ readScope: () => "selected-account-target" })
  store.begin("startup.capability-probe")()
  store.setScope("selected-account-target")
  const release = store.connect()
  expect(row(store, "startup.capability-probe").count).toBe(1)
  release()
})

it("still accepts stricter cross-tab opt-outs when a local setting write failed", () => {
  let persisted = JSON.stringify({ enabled: true })
  const storage = {
    getItem: () => persisted,
    setItem: () => {
      throw new Error("quota")
    },
  }
  const store = createOperationPerformanceRecorder({ storage })
  const release = store.connect()
  store.setGroupEnabled("network", false)
  const pending = store.begin("storage.messages.load")
  persisted = JSON.stringify({ enabled: false })
  window.dispatchEvent(new StorageEvent("storage", { key: OPERATION_PERFORMANCE_STORAGE_KEY }))
  pending()
  expect(store.getSnapshot().settings.enabled).toBe(false)
  expect(store.getSnapshot().settings.groups.network).toBe(false)
  expect(row(store).count).toBe(0)
  release()
  const reconnect = store.connect()
  expect(store.getSnapshot().settings.enabled).toBe(false)
  reconnect()
})

it("reconciles overflow completions and exports dropped counts with reason under congestion (F09)", () => {
  const { store, release, setNow } = fixture()
  const active = Array.from({ length: 256 }, () => store.begin("storage.messages.load"))
  const overflow = Array.from({ length: 20 }, () => store.begin("storage.messages.load"))
  expect(row(store).inFlight).toBe(256)
  expect(store.getSnapshot().dropped).toBe(20)
  expect(store.getSnapshot().droppedByReason).toEqual({ active_cap: 20 })

  setNow(150)
  active.forEach((done) => done("success"))
  overflow.forEach((done) => done("error"))

  expect(row(store)).toMatchObject({
    inFlight: 0,
    count: 276,
    errors: 20,
    cancelled: 0,
  })
  const collected = store.collectInterval()
  expect(collected.observations).toMatchObject({
    "renderer.operation.count": 276,
    "renderer.operation.error.count": 20,
    "renderer.operation.dropped.count": 20,
    "renderer.operation.dropped.active-cap.count": 20,
  })
  // Detailed latency samples stay capped at the 256 tracked operations; 256 + 20 === 276.
  expect(collected.distributions["renderer.operation.duration.ms"]?.count).toBe(256)
  expect(collected.distributions["renderer.operation.success.duration.ms"]?.count).toBe(256)
  expect(collected.distributions["renderer.operation.error.duration.ms"]).toBeUndefined()
  release()
})

it("separates success/error percentiles and exports per-group and per-outcome histograms (F04)", () => {
  const { store, release, setNow } = fixture()
  setNow(100)
  const okNet = store.begin("network.browser.fetch")
  setNow(120)
  okNet("success")

  setNow(200)
  const errNet = store.begin("network.browser.fetch")
  setNow(500)
  errNet("error")

  setNow(600)
  const okTransport = store.begin("transport.remote.http-attempt")
  setNow(640)
  okTransport("success")

  const netRow = row(store, "network.browser.fetch")
  expect(netRow).toMatchObject({
    count: 2,
    errors: 1,
    sampleWindow: 120,
    successSamples: 1,
    successP50Ms: 20,
    successP95Ms: 20,
    errorSamples: 1,
    errorP50Ms: 300,
    errorP95Ms: 300,
  })

  const collected = store.collectInterval()
  expect(collected.distributions["renderer.operation.network.duration.ms"]).toMatchObject({
    count: 2,
    minMs: 20,
    maxMs: 300,
  })
  expect(collected.distributions["renderer.operation.transport.duration.ms"]).toMatchObject({
    count: 1,
    minMs: 40,
    maxMs: 40,
  })
  expect(collected.distributions["renderer.operation.success.duration.ms"]).toMatchObject({
    count: 2,
    minMs: 20,
    maxMs: 40,
  })
  expect(collected.distributions["renderer.operation.error.duration.ms"]).toMatchObject({
    count: 1,
    minMs: 300,
    maxMs: 300,
  })
  release()
})

it("reconciles single-window counts with histogram + timing-omitted, tracks overflow inFlight, and resets drops per group (F01, F09)", () => {
  const { store, release, setNow } = fixture()
  setNow(10)
  const normal = store.begin("network.browser.fetch")
  setNow(35)
  normal("success")

  // GC-omitted duration releases inFlight and counts cancellation without polluting latency samples.
  setNow(50)
  const abandoned = store.begin("network.browser.fetch")
  setNow(10_050)
  abandoned("cancelled", { omitDuration: true })
  expect(row(store, "network.browser.fetch")).toMatchObject({
    count: 2,
    cancelled: 1,
    inFlight: 0,
    samples: 1,
    maxMs: 25,
  })

  // Fill 256 active slots with transport operations, then overflow with a network error.
  const activeHolders = Array.from({ length: 256 }, () => store.begin("transport.local.call"))
  const overflowErr = store.begin("network.browser.fetch")
  expect(store.getSnapshot().dropped).toBe(1)
  expect(store.getSnapshot().droppedByReason).toEqual({ active_cap: 1 })
  // Overflow keeps row.inFlight capped at tracked slots while interval inflight counts overflow too.
  expect(row(store, "network.browser.fetch").inFlight).toBe(0)

  overflowErr("error")

  const interval = store.collectInterval()
  expect(interval.observations["renderer.operation.count"]).toBe(3)
  expect(interval.observations["renderer.operation.success.count"]).toBe(1)
  expect(interval.observations["renderer.operation.cancelled.count"]).toBe(1)
  expect(interval.observations["renderer.operation.error.count"]).toBe(1)
  expect(interval.observations["renderer.operation.timing-omitted.count"]).toBe(2)
  expect(interval.observations["renderer.operation.network.count"]).toBe(3)
  expect(interval.observations["renderer.operation.transport.count"]).toBe(0)
  expect(interval.observations["renderer.operation.dropped.active-cap.count"]).toBe(1)
  expect(interval.observations["renderer.operation.inflight.count"]).toBe(256)
  expect(
    (interval.distributions["renderer.operation.duration.ms"]?.count ?? 0) +
      (interval.observations["renderer.operation.timing-omitted.count"] ?? 0)
  ).toBe(interval.observations["renderer.operation.count"])

  // Turning off only the network group clears network's drop count and disables its per-group count.
  store.setGroupEnabled("network", false)
  expect(store.getSnapshot().dropped).toBe(0)
  expect(store.getSnapshot().droppedByReason).toEqual({ active_cap: 0 })
  const afterDisable = store.collectInterval()
  expect(afterDisable.observations["renderer.operation.network.count"]).toBeNull()
  expect(afterDisable.observations["renderer.operation.transport.count"]).toBe(0)

  for (const finish of activeHolders) finish("success")
  release()
})

it("keeps decode, render and time to the next browser frame separate", () => {
  expect(OPERATION_NAMES).toEqual(
    expect.arrayContaining([
      "network.browser.frame-decode",
      "network.browser.frame-paint",
      "network.browser.input-to-frame",
    ])
  )
})
