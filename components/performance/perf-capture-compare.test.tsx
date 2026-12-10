/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { LatencyHistogramBuilder } from "@/lib/perf/histogram"
import { PERF_WIRE_VERSION, type PerfFrame } from "@/lib/perf/backend/types"
import type { DecodedCapture } from "@/lib/perf/capture-analysis"
import type { PerformanceCaptureRow } from "@/lib/perf/capture-types"
import { PERF_METRIC_SCHEMA_VERSION } from "@/lib/perf/metric-catalog"
import { PerfCaptureCompare } from "./perf-capture-compare"

function row(id: string, startedAt: number, frames = 20): PerformanceCaptureRow {
  return {
    id,
    status: "ready",
    purpose: "capture",
    sourceKind: "renderer",
    sourceId: "renderer:doc",
    hostInstanceId: "doc",
    targetId: "t",
    routingGeneration: 0,
    wireVersion: 1,
    metricSchemaVersion: PERF_METRIC_SCHEMA_VERSION,
    capabilityBits: "",
    startedAt,
    updatedAt: startedAt + frames * 1000,
    stoppedAt: startedAt + frames * 1000,
    pinned: 0,
    payloadBytes: 0,
    attachmentBytes: 0,
    frameCount: frames,
    gapCount: 0,
    environmentDigest: "env",
  }
}

function frames(fps: number, count = 20): PerfFrame[] {
  return Array.from({ length: count }, (_, index) => ({
    wireVersion: PERF_WIRE_VERSION,
    sourceId: "renderer:doc",
    targetId: "t",
    routingGeneration: 0,
    hostInstanceId: "doc",
    samplingSessionId: "session",
    sequence: index + 1,
    requestedIntervalMs: 1000,
    actualIntervalMs: 1000,
    monotonicElapsedMs: 1000,
    wallStartMs: index * 1000,
    wallEndMs: (index + 1) * 1000,
    collectionDurationMs: 1,
    missedTicks: 0,
    flags: { reset: false, discontinuity: false, counterReset: false, sourceRestarted: false },
    processes: [],
    runtime: {
      workers: 0,
      aliveTasks: 0,
      globalQueueDepth: 0,
      blockingThreads: 0,
      blockingQueueDepth: 0,
      spawnedTasksCount: 0,
      budgetForcedYieldCount: 0,
      workerStealCount: 0,
      workerParkCount: 0,
      workerOverflowCount: 0,
      busyPct: 0,
      perWorkerBusyPct: [],
    },
    topSpans: [],
    systemMemory: null,
    managed: [],
    observations: { "renderer.fps": fps },
  }))
}

const older = row("older", 1_000)
const newer = row("newer", 5_000_000)

function loader(captures: Record<string, DecodedCapture>) {
  return jest.fn(async (id: string) => {
    const decoded = captures[id]
    if (!decoded) throw new Error("performance-capture-not-found")
    return decoded
  })
}

describe("PerfCaptureCompare", () => {
  it("uses the older capture as the baseline and lets the user swap", () => {
    render(
      <PerfCaptureCompare
        captures={[newer, older]}
        loadCapture={loader({})}
        describeError={String}
      />
    )
    expect(screen.getByTestId("perf-compare-baseline")).toHaveTextContent("older")
    fireEvent.click(screen.getByTestId("perf-compare-swap"))
    expect(screen.getByTestId("perf-compare-baseline")).toHaveTextContent("newer")
  })

  it("reports an eligible comparison with a direction-aware delta", async () => {
    const loadCapture = loader({
      older: { row: older, frames: frames(60), metadata: null },
      newer: { row: newer, frames: frames(45), metadata: null },
    })
    render(
      <PerfCaptureCompare
        captures={[older, newer]}
        loadCapture={loadCapture}
        describeError={String}
      />
    )
    fireEvent.click(screen.getByTestId("perf-compare-run"))
    await screen.findByTestId("perf-compare-result")
    expect(screen.getByTestId("perf-compare-eligibility")).toHaveAttribute("data-eligible", "true")
    // FPS: higher is better, so a drop is worse.
    expect(screen.getByTestId("perf-compare-delta")).toHaveAttribute("data-tone", "worse")
    expect(screen.getByTestId("perf-compare-delta")).toHaveTextContent("−15 fps")
  })

  it("compares a latency metric over every event, without per-interval MAD", async () => {
    const delays = (samples: number[]) => {
      const builder = new LatencyHistogramBuilder()
      for (const ms of samples) builder.record(ms)
      return frames(60).map((frame) => ({
        ...frame,
        distributions: { "renderer.event.input-delay.ms": builder.build()! },
      }))
    }
    const user = userEvent.setup()
    render(
      <PerfCaptureCompare
        captures={[older, newer]}
        loadCapture={loader({
          older: { row: older, frames: delays([4, 4, 4]), metadata: null },
          newer: { row: newer, frames: delays([8, 8, 8]), metadata: null },
        })}
        describeError={String}
      />
    )
    await user.click(screen.getByRole("combobox", { name: "Metric" }))
    await user.click(screen.getByRole("option", { name: "Sampled input delay p95" }))
    fireEvent.click(screen.getByTestId("perf-compare-run"))
    const result = await screen.findByTestId("perf-compare-result")
    const rows = within(result)
      .getAllByRole("row")
      .map((row) => row.textContent)
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Events6060"),
        expect.stringContaining("Median of all events4.00 ms8.00 ms"),
      ])
    )
    expect(rows.some((text) => text?.startsWith("MAD"))).toBe(false)
  })

  it("covers quiet long-task intervals and names too few samples as the reason (audit X12)", async () => {
    // A long task in 6 of 20 intervals, as in the 2026-11-27 browser run.
    const sparse = (ms: number) =>
      frames(60).map((frame, index) => ({
        ...frame,
        observations: {
          ...frame.observations,
          "renderer.long-task.count": index % 3 === 0 && index < 18 ? 1 : 0,
          "renderer.long-task.max.ms": index % 3 === 0 && index < 18 ? ms : null,
        },
      }))
    const user = userEvent.setup()
    render(
      <PerfCaptureCompare
        captures={[older, newer]}
        loadCapture={loader({
          older: { row: older, frames: sparse(300), metadata: null },
          newer: { row: newer, frames: sparse(400), metadata: null },
        })}
        describeError={String}
      />
    )
    await user.click(screen.getByRole("combobox", { name: "Metric" }))
    await user.click(screen.getByRole("option", { name: "Longest task" }))
    fireEvent.click(screen.getByTestId("perf-compare-run"))
    const result = await screen.findByTestId("perf-compare-result")
    expect(screen.getByTestId("perf-compare-reason-minimum-samples")).toHaveTextContent(
      "At least 10 samples are needed in each capture (baseline 6, candidate 6)."
    )
    expect(screen.queryByTestId("perf-compare-reason-minimum-coverage")).not.toBeInTheDocument()
    const rows = within(result)
      .getAllByRole("row")
      .map((row) => row.textContent)
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Valid / expected intervals20 / 2020 / 20"),
        expect.stringContaining("Intervals with an event66"),
      ])
    )
  })

  it("lists why a pair is not comparable", async () => {
    const short = row("newer", 5_000_000, 5)
    const loadCapture = loader({
      older: { row: older, frames: frames(60), metadata: null },
      newer: { row: short, frames: frames(45, 5), metadata: null },
    })
    render(
      <PerfCaptureCompare
        captures={[older, short]}
        loadCapture={loadCapture}
        describeError={String}
      />
    )
    fireEvent.click(screen.getByTestId("perf-compare-run"))
    await screen.findByTestId("perf-compare-result")
    expect(screen.getByTestId("perf-compare-eligibility")).toHaveAttribute("data-eligible", "false")
    expect(screen.getByTestId("perf-compare-reason-minimum-valid-intervals")).toBeInTheDocument()
  })

  it("shows an older-schema capture's coverage as unknown and refuses the comparison", async () => {
    const legacy = { ...older, metricSchemaVersion: PERF_METRIC_SCHEMA_VERSION - 1 }
    const loadCapture = loader({
      older: { row: legacy, frames: frames(60), metadata: null },
      newer: { row: newer, frames: frames(45), metadata: null },
    })
    render(
      <PerfCaptureCompare
        captures={[legacy, newer]}
        loadCapture={loadCapture}
        describeError={String}
      />
    )
    fireEvent.click(screen.getByTestId("perf-compare-run"))
    const result = await screen.findByTestId("perf-compare-result")
    expect(screen.getByTestId("perf-compare-eligibility")).toHaveAttribute("data-eligible", "false")
    expect(screen.getByTestId("perf-compare-reason-coverage-unknown")).toHaveTextContent(
      "coverage is unknown"
    )
    const rows = within(result)
      .getAllByRole("row")
      .map((row) => row.textContent)
    expect(rows).toContain("Valid / expected intervals20 / unknown20 / 20")
  })

  it("warns about mixed sources and shows load errors", async () => {
    const host = { ...newer, sourceKind: "host" as const }
    render(
      <PerfCaptureCompare
        captures={[older, host]}
        loadCapture={loader({})}
        describeError={(error) => `failed: ${(error as Error).message}`}
      />
    )
    expect(screen.getByTestId("perf-compare-source-warning")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("perf-compare-run"))
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("failed: performance-capture-not-found")
    )
  })

  it("renders the unsupported-metric ineligibility reason via i18n without missing keys (audit UI24)", async () => {
    const en = (await import("../../i18n/messages/en/performance.json")).default
    const zh = (await import("../../i18n/messages/zh-CN/performance.json")).default
    expect(typeof en.captures.comparison.reasons["unsupported-metric"]).toBe("string")
    expect(typeof zh.captures.comparison.reasons["unsupported-metric"]).toBe("string")
    expect(typeof en.budgets.reason["unsupported-metric"]).toBe("string")
    expect(typeof zh.budgets.reason["unsupported-metric"]).toBe("string")
  })
})
