/** @jest-environment jsdom */

import { createDbTestFixture } from "./test-fixture"
import {
  deletePluginTelemetryRows,
  listPluginTelemetryRows,
  listTelemetryRowsSince,
  mergePluginTelemetryDeltas,
  mergePluginTelemetryRow,
  pluginTelemetryRowId,
  prunePluginTelemetry,
  type PluginTelemetryDelta,
} from "./plugin-telemetry"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const HOUR = 3_600_000

function delta(overrides: Partial<PluginTelemetryDelta> = {}): PluginTelemetryDelta {
  return {
    pluginId: "p",
    hourStart: HOUR,
    channel: "tool",
    name: "run",
    calls: 1,
    failures: 0,
    totalMs: 10,
    latencyBuckets: [0, 1],
    ...overrides,
  }
}

describe("mergePluginTelemetryRow", () => {
  it("starts a row from a delta", () => {
    expect(mergePluginTelemetryRow(undefined, delta(), 7)).toEqual({
      id: "p|3600000|tool|run",
      ...delta(),
      updatedAt: 7,
    })
  })

  it("adds counts and histograms, padding shorter histograms, and keeps the last error", () => {
    const first = mergePluginTelemetryRow(
      undefined,
      delta({ failures: 1, lastErrorCode: "timeout" }),
      1
    )
    const merged = mergePluginTelemetryRow(
      first,
      delta({ calls: 3, totalMs: 5, latencyBuckets: [1, 1, 2] }),
      2
    )
    expect(merged).toMatchObject({
      calls: 4,
      failures: 1,
      totalMs: 15,
      latencyBuckets: [1, 2, 2],
      lastErrorCode: "timeout",
      updatedAt: 2,
    })
    expect(
      mergePluginTelemetryRow(merged, delta({ failures: 1, lastErrorCode: "boom" }), 3)
    ).toMatchObject({ lastErrorCode: "boom", failures: 2 })
  })
})

describe("plugin telemetry table", () => {
  it("merges flushes from two writers into one row per (plugin, hour, channel, name)", async () => {
    await mergePluginTelemetryDeltas([delta(), delta({ channel: "api", name: "storage.get" })], 1)
    await mergePluginTelemetryDeltas([delta({ calls: 2, failures: 1, totalMs: 4 })], 2)

    const rows = await listPluginTelemetryRows("p", 0, 2 * HOUR)
    expect(rows).toHaveLength(2)
    expect(
      rows.find((row) => row.id === pluginTelemetryRowId("p", HOUR, "tool", "run"))
    ).toMatchObject({ calls: 3, failures: 1, totalMs: 14, latencyBuckets: [0, 2], updatedAt: 2 })
  })

  it("reads a plugin's hours in [since, until) and every plugin since a time", async () => {
    await mergePluginTelemetryDeltas([
      delta({ hourStart: 0 }),
      delta({ hourStart: HOUR }),
      delta({ hourStart: 2 * HOUR }),
      delta({ pluginId: "other", hourStart: HOUR }),
    ])
    expect(
      (await listPluginTelemetryRows("p", HOUR, 2 * HOUR)).map((row) => row.hourStart)
    ).toEqual([HOUR])
    expect(await listPluginTelemetryRows("p", 2 * HOUR, HOUR)).toEqual([])
    expect((await listTelemetryRowsSince(HOUR)).map((row) => row.pluginId).sort()).toEqual([
      "other",
      "p",
      "p",
    ])
  })

  it("prunes old hours and deletes one plugin's rows", async () => {
    await mergePluginTelemetryDeltas([
      delta({ hourStart: 0 }),
      delta({ hourStart: 5 * HOUR }),
      delta({ pluginId: "other", hourStart: 5 * HOUR }),
    ])
    await expect(prunePluginTelemetry(HOUR)).resolves.toBe(1)
    await expect(deletePluginTelemetryRows("p")).resolves.toBe(1)
    expect((await listTelemetryRowsSince(0)).map((row) => row.pluginId)).toEqual(["other"])
  })

  it("writes nothing for an empty flush", async () => {
    await mergePluginTelemetryDeltas([])
    expect(await listTelemetryRowsSince(0)).toEqual([])
  })
})
