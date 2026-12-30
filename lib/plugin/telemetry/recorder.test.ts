/** @jest-environment jsdom */

import {
  clearPluginApiAuditEvents,
  getRecentPluginApiAuditEvents,
  recordPluginApiAudit,
} from "@/lib/plugin/contracts/interface-catalog"
import type { PluginTelemetryDelta } from "@/lib/db/plugin-telemetry"
import {
  __resetCommandRegistryForTesting,
  executeCommand,
  registerCommand,
} from "@/lib/plugin/commands/registry"
import {
  HOUR_MS,
  MAX_PENDING_TELEMETRY_ROWS,
  PluginTelemetryRecorder,
  TELEMETRY_FLUSH_DELAY_MS,
  TELEMETRY_PRUNE_INTERVAL_MS,
  TELEMETRY_RETENTION_DAYS,
  __resetPluginTelemetryForTesting,
  apiAuditToTelemetry,
  deletePluginTelemetryData,
  getPluginTelemetryRecorder,
  recordPluginTelemetry,
  startPluginTelemetry,
  stopPluginTelemetry,
  type PluginTelemetryRecorderDeps,
} from "./recorder"
import { latencyBucketIndex } from "./latency"

jest.mock("@/lib/db/plugin-telemetry", () => ({
  mergePluginTelemetryDeltas: jest.fn(async () => undefined),
  prunePluginTelemetry: jest.fn(async () => 0),
  deletePluginTelemetryRows: jest.fn(async () => 3),
}))
import {
  deletePluginTelemetryRows,
  mergePluginTelemetryDeltas,
  prunePluginTelemetry,
} from "@/lib/db/plugin-telemetry"

const T0 = Date.UTC(2026, 11, 18, 10, 30)

function makeDeps(now = { value: T0 }) {
  const writes: PluginTelemetryDelta[][] = []
  const deps: PluginTelemetryRecorderDeps & { writes: typeof writes } = {
    writes,
    merge: jest.fn(async (deltas: readonly PluginTelemetryDelta[]) => {
      writes.push(deltas.map((delta) => ({ ...delta, latencyBuckets: [...delta.latencyBuckets] })))
    }),
    prune: jest.fn(async () => 0),
    now: () => now.value,
  }
  return { deps, now }
}

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
})
afterEach(() => {
  __resetPluginTelemetryForTesting()
  clearPluginApiAuditEvents()
  jest.useRealTimers()
})

describe("PluginTelemetryRecorder", () => {
  it("folds calls into hourly deltas and flushes once after the delay", async () => {
    const { deps } = makeDeps()
    const recorder = new PluginTelemetryRecorder(deps)
    recorder.record({ pluginId: "p", channel: "tool", name: "run", durationMs: 12, ok: true })
    recorder.record({
      pluginId: "p",
      channel: "tool",
      name: "run",
      durationMs: 2_000,
      ok: false,
      errorCode: "timeout",
    })
    recorder.record({ pluginId: "p", channel: "api", name: "storage.get", durationMs: 1, ok: true })
    expect(deps.merge).not.toHaveBeenCalled()
    expect(recorder.pendingSize).toBe(2)

    await jest.advanceTimersByTimeAsync(TELEMETRY_FLUSH_DELAY_MS)

    expect(deps.merge).toHaveBeenCalledTimes(1)
    const run = deps.writes[0].find((delta) => delta.name === "run")!
    expect(run).toMatchObject({
      pluginId: "p",
      hourStart: Math.floor(T0 / HOUR_MS) * HOUR_MS,
      channel: "tool",
      calls: 2,
      failures: 1,
      totalMs: 2_012,
      lastErrorCode: "timeout",
    })
    expect(run.latencyBuckets[latencyBucketIndex(12)]).toBe(1)
    expect(run.latencyBuckets[latencyBucketIndex(2_000)]).toBe(1)
    expect(recorder.pendingSize).toBe(0)
  })

  it("keeps no timer while idle", async () => {
    const { deps } = makeDeps()
    const recorder = new PluginTelemetryRecorder(deps)
    expect(jest.getTimerCount()).toBe(0)
    recorder.record({ pluginId: "p", channel: "tool", name: "run", durationMs: 1, ok: true })
    expect(jest.getTimerCount()).toBe(1)
    await jest.advanceTimersByTimeAsync(TELEMETRY_FLUSH_DELAY_MS)
    expect(jest.getTimerCount()).toBe(0)
  })

  it("splits calls by the hour they finished in and ignores events with no plugin or name", async () => {
    const { deps, now } = makeDeps()
    const recorder = new PluginTelemetryRecorder(deps)
    recorder.record({ pluginId: "p", channel: "tool", name: "run", durationMs: 1, ok: true })
    now.value = T0 + HOUR_MS
    recorder.record({ pluginId: "p", channel: "tool", name: "run", durationMs: 1, ok: true })
    recorder.record({ pluginId: "p", channel: "tool", name: "x", durationMs: 1, ok: true, at: 0 })
    recorder.record({ pluginId: "", channel: "tool", name: "run", durationMs: 1, ok: true })
    recorder.record({ pluginId: "p", channel: "tool", name: "", durationMs: 1, ok: true })
    await recorder.flush()
    expect(deps.writes[0].map((delta) => delta.hourStart).sort()).toEqual([
      0,
      Math.floor(T0 / HOUR_MS) * HOUR_MS,
      Math.floor(T0 / HOUR_MS) * HOUR_MS + HOUR_MS,
    ])
  })

  it("keeps a failed flush for the next attempt and merges later calls into it", async () => {
    const { deps } = makeDeps()
    ;(deps.merge as jest.Mock).mockRejectedValueOnce(new Error("db closed"))
    const recorder = new PluginTelemetryRecorder(deps)
    recorder.record({ pluginId: "p", channel: "tool", name: "run", durationMs: 1, ok: true })
    await recorder.flush()
    expect(recorder.pendingSize).toBe(1)
    recorder.record({ pluginId: "p", channel: "tool", name: "run", durationMs: 1, ok: true })
    await jest.advanceTimersByTimeAsync(TELEMETRY_FLUSH_DELAY_MS)
    expect(deps.writes).toHaveLength(1)
    expect(deps.writes[0][0].calls).toBe(2)
    expect(recorder.pendingSize).toBe(0)
  })

  it("drops the oldest hours past the pending cap while the database is unwritable", async () => {
    const { deps } = makeDeps()
    ;(deps.merge as jest.Mock).mockRejectedValue(new Error("db closed"))
    const recorder = new PluginTelemetryRecorder(deps)
    for (let index = 0; index < MAX_PENDING_TELEMETRY_ROWS + 10; index += 1) {
      recorder.record({
        pluginId: "p",
        channel: "api",
        name: `m${index}`,
        durationMs: 1,
        ok: true,
        at: index * HOUR_MS,
      })
    }
    await recorder.flush()
    expect(recorder.pendingSize).toBe(MAX_PENDING_TELEMETRY_ROWS)
    expect(recorder.pendingFor("p").some((delta) => delta.name === "m0")).toBe(false)
    expect(
      recorder.pendingFor("p").some((delta) => delta.name === `m${MAX_PENDING_TELEMETRY_ROWS + 9}`)
    ).toBe(true)
  })

  it("shares one write between concurrent flushes and writes later calls in a second pass", async () => {
    const { deps } = makeDeps()
    let release: () => void = () => undefined
    ;(deps.merge as jest.Mock).mockImplementationOnce(
      (deltas: readonly PluginTelemetryDelta[]) =>
        new Promise<void>((resolve) => {
          deps.writes.push([...deltas])
          release = resolve
        })
    )
    const recorder = new PluginTelemetryRecorder(deps)
    recorder.record({ pluginId: "p", channel: "tool", name: "a", durationMs: 1, ok: true })
    const first = recorder.flush()
    recorder.record({ pluginId: "p", channel: "tool", name: "b", durationMs: 1, ok: true })
    const second = recorder.flush()
    release()
    await Promise.all([first, second])
    expect(deps.writes.map((batch) => batch.map((delta) => delta.name))).toEqual([["a"], ["b"]])
  })

  it("prunes past retention at most once a day after successful flushes", async () => {
    const { deps, now } = makeDeps()
    const recorder = new PluginTelemetryRecorder(deps)
    recorder.record({ pluginId: "p", channel: "tool", name: "run", durationMs: 1, ok: true })
    await recorder.flush()
    expect(deps.prune).toHaveBeenCalledWith(T0 - TELEMETRY_RETENTION_DAYS * 24 * HOUR_MS)
    recorder.record({ pluginId: "p", channel: "tool", name: "run", durationMs: 1, ok: true })
    await recorder.flush()
    expect(deps.prune).toHaveBeenCalledTimes(1)
    now.value = T0 + TELEMETRY_PRUNE_INTERVAL_MS
    recorder.record({ pluginId: "p", channel: "tool", name: "run", durationMs: 1, ok: true })
    await recorder.flush()
    expect(deps.prune).toHaveBeenCalledTimes(2)
  })

  it("retries a failed prune within the hour", async () => {
    const { deps, now } = makeDeps()
    ;(deps.prune as jest.Mock).mockRejectedValueOnce(new Error("busy"))
    const recorder = new PluginTelemetryRecorder(deps)
    await recorder.pruneIfDue()
    await recorder.pruneIfDue()
    expect(deps.prune).toHaveBeenCalledTimes(1)
    now.value = T0 + HOUR_MS
    await recorder.pruneIfDue()
    expect(deps.prune).toHaveBeenCalledTimes(2)
  })

  it("discards one plugin's pending deltas", async () => {
    const { deps } = makeDeps()
    const recorder = new PluginTelemetryRecorder(deps)
    recorder.record({ pluginId: "a", channel: "tool", name: "run", durationMs: 1, ok: true })
    recorder.record({ pluginId: "b", channel: "tool", name: "run", durationMs: 1, ok: true })
    await recorder.discardPlugin("a")
    expect(recorder.pendingAll().map((delta) => delta.pluginId)).toEqual(["b"])
    expect(recorder.pendingFor("a")).toEqual([])
  })

  it("never queues a discarded plugin's in-flight deltas again when their write fails", async () => {
    const { deps } = makeDeps()
    let failWrite!: (error: Error) => void
    ;(deps.merge as jest.Mock).mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => (failWrite = reject))
    )
    const recorder = new PluginTelemetryRecorder(deps)
    recorder.record({ pluginId: "gone", channel: "tool", name: "run", durationMs: 1, ok: true })
    recorder.record({ pluginId: "kept", channel: "tool", name: "run", durationMs: 1, ok: true })
    const flushed = recorder.flush()
    const discarded = recorder.discardPlugin("gone")
    failWrite(new Error("db closed"))
    await discarded
    await flushed
    expect(recorder.pendingAll().map((delta) => delta.pluginId)).toEqual(["kept"])
  })

  it("keeps the newer last error when an older batch is retried", async () => {
    const { deps } = makeDeps()
    let failWrite!: (error: Error) => void
    ;(deps.merge as jest.Mock).mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => (failWrite = reject))
    )
    const recorder = new PluginTelemetryRecorder(deps)
    const call = { pluginId: "p", channel: "tool" as const, name: "run", durationMs: 1 }
    recorder.record({ ...call, ok: false, errorCode: "EARLY", at: T0 })
    const flushed = recorder.flush()
    recorder.record({ ...call, ok: false, errorCode: "LATER", at: T0 + 1_000 })
    failWrite(new Error("db closed"))
    await flushed
    const [delta] = recorder.pendingAll()
    expect(delta.lastErrorCode).toBe("LATER")
    expect(delta.calls).toBe(2)
    expect(delta.failures).toBe(2)
  })

  it("orders the last error by when it happened, not when it was recorded (P05)", () => {
    const { deps } = makeDeps()
    const recorder = new PluginTelemetryRecorder(deps)
    const call = { pluginId: "p", channel: "api" as const, name: "x", durationMs: 1, ok: false }
    recorder.record({ ...call, errorCode: "LATER", at: T0 + 1_000 })
    recorder.record({ ...call, errorCode: "EARLY", at: T0 })
    expect(recorder.pendingAll()[0]).toMatchObject({
      failures: 2,
      lastErrorCode: "LATER",
      lastErrorAt: T0 + 1_000,
    })
    recorder.dispose()
  })
})

describe("apiAuditToTelemetry", () => {
  const base = {
    pluginId: "p",
    methodId: "storage.get",
    runtime: "frontend" as const,
    durationMs: 3,
    dataClassification: "internal" as const,
    timestamp: 99,
  }

  it("maps outcomes to success and failure; a shadow denial ran and succeeded", () => {
    expect(apiAuditToTelemetry({ ...base, outcome: "allowed" })).toEqual({
      pluginId: "p",
      channel: "api",
      name: "storage.get",
      durationMs: 3,
      ok: true,
      at: 99,
    })
    expect(
      apiAuditToTelemetry({ ...base, outcome: "denied", errorCode: "SHADOW_PERMISSION" })
    ).toMatchObject({ ok: true })
    expect(
      apiAuditToTelemetry({ ...base, outcome: "denied", errorCode: "PERMISSION" })
    ).toMatchObject({ ok: false, errorCode: "PERMISSION" })
    expect(apiAuditToTelemetry({ ...base, outcome: "error" })).toMatchObject({
      ok: false,
      errorCode: "ERROR",
    })
  })
})

describe("singleton lifecycle", () => {
  it("joins the account flush before the cipher is locked", async () => {
    const { flushPendingAccountWrites } = await import("@/lib/accounts/pending-write-flush")
    startPluginTelemetry()
    recordPluginTelemetry({
      pluginId: "before-lock",
      channel: "tool",
      name: "tool",
      ok: true,
      durationMs: 1,
    })
    await flushPendingAccountWrites()
    expect(mergePluginTelemetryDeltas).toHaveBeenCalledTimes(1)
    expect(getPluginTelemetryRecorder().pendingAll()).toEqual([])
    await stopPluginTelemetry()
    expect(flushPendingAccountWrites()).toBeUndefined()
  })

  it("retires failed rollups without retrying in the next account", async () => {
    startPluginTelemetry()
    const first = getPluginTelemetryRecorder()
    first.record({ pluginId: "old", channel: "tool", name: "run", durationMs: 1, ok: true })
    jest.mocked(mergePluginTelemetryDeltas).mockRejectedValueOnce(new Error("storage full"))
    await stopPluginTelemetry()
    startPluginTelemetry()
    const second = getPluginTelemetryRecorder()
    expect(second).not.toBe(first)
    first.record({ pluginId: "late", channel: "tool", name: "run", durationMs: 1, ok: true })
    expect(first.pendingAll()).toEqual([])
    expect(second.pendingAll()).toEqual([])
    second.record({ pluginId: "new", channel: "tool", name: "run", durationMs: 2, ok: true })
    await jest.advanceTimersByTimeAsync(TELEMETRY_FLUSH_DELAY_MS * 2)
    expect(mergePluginTelemetryDeltas).toHaveBeenCalledTimes(2)
    expect(jest.mocked(mergePluginTelemetryDeltas).mock.calls[1][0]).toEqual([
      expect.objectContaining({ pluginId: "new" }),
    ])
  })

  it("awaits the startup prune before handing the database to the next target", async () => {
    let release!: (rows: number) => void
    jest.mocked(prunePluginTelemetry).mockReturnValueOnce(
      new Promise<number>((resolve) => {
        release = resolve
      })
    )
    startPluginTelemetry()
    await jest.advanceTimersByTimeAsync(TELEMETRY_FLUSH_DELAY_MS)
    expect(prunePluginTelemetry).toHaveBeenCalledTimes(1)
    const stopped = jest.fn()
    const closing = stopPluginTelemetry().then(stopped)
    await jest.advanceTimersByTimeAsync(0)
    expect(stopped).not.toHaveBeenCalled()
    release(0)
    await closing
    expect(stopped).toHaveBeenCalledTimes(1)
  })

  it("collects API audit events once started, flushes on page hide, and stops", async () => {
    startPluginTelemetry()
    expect(startPluginTelemetry()).toBe(startPluginTelemetry())
    recordPluginApiAudit({
      pluginId: "p",
      methodId: "storage.get",
      runtime: "frontend",
      outcome: "allowed",
      durationMs: 2,
      dataClassification: "internal",
    })
    expect(getPluginTelemetryRecorder().pendingFor("p")).toHaveLength(1)

    window.dispatchEvent(new Event("pagehide"))
    await jest.advanceTimersByTimeAsync(0)
    expect(mergePluginTelemetryDeltas).toHaveBeenCalledTimes(1)

    recordPluginTelemetry({ pluginId: "p", channel: "tool", name: "run", durationMs: 1, ok: true })
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    document.dispatchEvent(new Event("visibilitychange"))
    await jest.advanceTimersByTimeAsync(0)
    expect(mergePluginTelemetryDeltas).toHaveBeenCalledTimes(2)
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })

    await jest.advanceTimersByTimeAsync(TELEMETRY_FLUSH_DELAY_MS)
    expect(prunePluginTelemetry).toHaveBeenCalled()

    recordPluginTelemetry({ pluginId: "p", channel: "tool", name: "run", durationMs: 1, ok: true })
    await stopPluginTelemetry()
    expect(mergePluginTelemetryDeltas).toHaveBeenCalledTimes(3)
    expect(getRecentPluginApiAuditEvents()).toEqual([])
    recordPluginApiAudit({
      pluginId: "p",
      methodId: "storage.get",
      runtime: "frontend",
      outcome: "allowed",
      durationMs: 2,
      dataClassification: "internal",
    })
    expect(getPluginTelemetryRecorder().pendingFor("p")).toEqual([])
  })

  it("records a command a plugin registered itself, once per run, while started (U08)", async () => {
    startPluginTelemetry()
    registerCommand({ id: "p.ok", pluginId: "p", handler: () => undefined })
    registerCommand({
      id: "p.fail",
      pluginId: "p",
      handler: () => {
        throw new RangeError("out of range")
      },
    })
    await executeCommand("p.ok")
    await expect(executeCommand("p.fail")).rejects.toThrow("out of range")
    expect(getPluginTelemetryRecorder().pendingFor("p")).toEqual([
      expect.objectContaining({ channel: "command", name: "p.ok", calls: 1, failures: 0 }),
      expect.objectContaining({
        channel: "command",
        name: "p.fail",
        calls: 1,
        failures: 1,
        lastErrorCode: "RangeError",
      }),
    ])
    await stopPluginTelemetry()
    await executeCommand("p.ok")
    expect(getPluginTelemetryRecorder().pendingFor("p")).toEqual([])
    __resetCommandRegistryForTesting()
  })

  it("deletes a plugin's stored rows and its unwritten deltas", async () => {
    recordPluginTelemetry({
      pluginId: "gone",
      channel: "tool",
      name: "run",
      durationMs: 1,
      ok: true,
    })
    await expect(deletePluginTelemetryData("gone")).resolves.toBe(3)
    expect(deletePluginTelemetryRows).toHaveBeenCalledWith("gone")
    expect(getPluginTelemetryRecorder().pendingFor("gone")).toEqual([])
  })
})
