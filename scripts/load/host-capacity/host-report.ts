/**
 * Turns a Host capacity run into an LD1 report (`protocol/load/report.schema.json`,
 * runner kind `host-capacity`) and its Markdown summary.
 *
 * Stage windows hold the arrivals planned in the stage, as the gateway bench
 * does; the cross-check windows are cut by when things ended. Per-sender
 * numbers and fairness cover the judged stages only: a warmup at a rate every
 * sender is served at says nothing about fairness. A run is invalid when its
 * generator measured itself (§9) or its counts disagree with the Host's (§11).
 */
import { createHash } from "node:crypto"

import { stageMeanRate } from "../lib/arrival.ts"
import {
  LatencyRecorder,
  buildWindow,
  environment,
  generatorInvalidReasons,
  isGood,
  sumCounts,
  type Environment,
  type Latency,
  type Observation,
  type Quantile,
  type Window,
} from "../lib/report.ts"
import type { HostChatTurnWorkload, ProviderProfile, Scenario } from "../lib/scenario.ts"
import type { NetworkReport, ProxySpec } from "./network.ts"
import type { ArrivalResult, CapacityRun } from "./orchestrate.ts"
import {
  crossCheckInvalidReasons,
  fairnessOf,
  type CrossCheckWindow,
  type Fairness,
} from "./verdict.ts"

export interface HostSenderReport {
  name: string
  group: string
  weight: number
  planned: number
  sent: number
  admitted: number
  completed: number
  goodput: number
  admissionWaitUs: Latency | null
  completionUs: Latency | null
}

export interface HostStageGauges {
  name: string
  samples: number
  rpcInFlightMax: number | null
  brainRssBytesMax: number | null
  personBrainsRunningMax: number | null
  personBrainRssBytesMax: number | null
  containerCpuCoresMax: number | null
  containerMemoryBytesMax: number | null
}

export interface HostSection {
  url: string
  mode: HostChatTurnWorkload["mode"]
  conversation: HostChatTurnWorkload["conversation"]
  providerStub: "scenario" | "other"
  server: { version: string | null; catalogHash: string | null }
  senders: HostSenderReport[]
  fairness: Fairness
  crossCheck: { toleranceShare: number; toleranceAbsolute: number; windows: CrossCheckWindow[] }
  refusals: {
    count: number
    withoutRetryAfter: number
    unexpected: Record<string, number>
    latencyUs: Latency | null
  }
  stages: HostStageGauges[]
  settlement: {
    duplicateSettles: number
    lostAfterAdmission: number
    lateSettles: number
    eventStreamReconnects: number
    resyncs: number
    unansweredSends: number
    unansweredEnded: number
    resumeUs: Latency | null
  }
  network: {
    toxiproxy: string
    proxy: ProxySpec
    stages: Array<{ name: string; toxics: string[]; appliedLagMs: number | null }>
    problems: string[]
  } | null
}

export interface HostCapacityReport {
  scenario: Scenario
  scenarioDigest: string
  providerProfile: { name: string; source: "synthetic" | "calibrated" }
  runner: {
    kind: "host-capacity"
    commit: string | null
    colocated: boolean
    buildProfile: "dev" | "release"
  }
  environment: Environment
  startedAt: string
  finishedAt: string
  valid: boolean
  invalidReasons: string[]
  stages: Array<
    Window & { name: string; judged: boolean; durationMs: number; meanPlannedRatePerSecond: number }
  >
  total: Window
  host: HostSection
}

export interface ReportMeta {
  scenarioBytes: Buffer
  profile: ProviderProfile
  commit: string | null
  colocated: boolean
  buildProfile: "dev" | "release"
  startedAt: Date
  finishedAt: Date
  url: string
  providerStub: "scenario" | "other"
  server: { version: string | null; catalogHash: string | null }
  toleranceShare: number
  toleranceAbsolute: number
  /** What the network controller did, when the run went through Toxiproxy. */
  network?: NetworkReport | null
  /** Injected by tests; the machine's own identity otherwise. */
  environment?: Environment
}

function observed(results: readonly ArrivalResult[]): Observation[] {
  return results.flatMap((result) => (result.sent ? [result.sent.observation] : []))
}

function maxOf(values: Array<number | null>): number | null {
  const present = values.filter(
    (value): value is number => value !== null && Number.isFinite(value)
  )
  return present.length ? Math.max(...present) : null
}

function sendersOf(
  run: CapacityRun,
  scenario: Scenario & { workload: HostChatTurnWorkload },
  senders: readonly { name: string; group: string; weight: number }[]
): { reports: HostSenderReport[]; p95: Map<string, Quantile | null> } {
  const judged = new Set(scenario.stages.flatMap((stage, index) => (stage.judged ? [index] : [])))
  const reports = new Map<
    string,
    HostSenderReport & { admission: LatencyRecorder; completion: LatencyRecorder }
  >()
  for (const sender of senders) {
    reports.set(sender.name, {
      name: sender.name,
      group: sender.group,
      weight: sender.weight,
      planned: 0,
      sent: 0,
      admitted: 0,
      completed: 0,
      goodput: 0,
      admissionWaitUs: null,
      completionUs: null,
      admission: new LatencyRecorder(),
      completion: new LatencyRecorder(),
    })
  }
  for (const result of run.results) {
    if (!result || !judged.has(result.arrival.stageIndex)) continue
    const report = reports.get(result.sender.name)
    if (!report) continue
    report.planned += 1
    const observation = result.sent?.observation
    if (!observation) continue
    report.sent += 1
    if (observation.admitted) {
      report.admitted += 1
      if (observation.admissionMs !== undefined) report.admission.recordMs(observation.admissionMs)
    }
    if (observation.outcome === "completed") {
      report.completed += 1
      if (observation.completionMs !== undefined)
        report.completion.recordMs(observation.completionMs)
      if (isGood(observation, scenario.goodput)) report.goodput += 1
    }
  }
  const p95 = new Map<string, Quantile | null>()
  const finished = [...reports.values()].map(({ admission, completion, ...report }) => {
    p95.set(report.name, admission.quantile(0.95))
    return {
      ...report,
      admissionWaitUs: admission.summaryOrNull(),
      completionUs: completion.summaryOrNull(),
    }
  })
  return { reports: finished, p95 }
}

function refusalsOf(run: CapacityRun): HostSection["refusals"] {
  const latency = new LatencyRecorder()
  let count = 0
  let withoutRetryAfter = 0
  const unexpected: Record<string, number> = {}
  for (const result of run.results) {
    const sent = result?.sent
    if (!sent) continue
    if (sent.refusal) {
      count += 1
      if (!sent.refusal.retryAfter) withoutRetryAfter += 1
      latency.recordMs(sent.refusal.latencyMs)
    } else if (sent.unexpectedStatus !== undefined) {
      const key = String(sent.unexpectedStatus)
      unexpected[key] = (unexpected[key] ?? 0) + 1
    }
  }
  return { count, withoutRetryAfter, unexpected, latencyUs: latency.summaryOrNull() }
}

function gaugesOf(run: CapacityRun, scenario: Scenario): HostStageGauges[] {
  return scenario.stages.map((stage, index) => {
    const samples = run.samples.filter((sample) => sample.stageIndex === index)
    return {
      name: stage.name,
      samples: samples.length,
      rpcInFlightMax: maxOf(samples.map((sample) => sample.gauges?.rpcInFlight ?? null)),
      brainRssBytesMax: maxOf(samples.map((sample) => sample.gauges?.brainRssBytes ?? null)),
      personBrainsRunningMax: maxOf(
        samples.map((sample) => sample.gauges?.personBrainsRunning ?? null)
      ),
      personBrainRssBytesMax: maxOf(
        samples.map((sample) => sample.gauges?.personBrainRssBytes ?? null)
      ),
      containerCpuCoresMax: maxOf(samples.map((sample) => sample.container?.cpuCores ?? null)),
      containerMemoryBytesMax: maxOf(
        samples.map((sample) => sample.container?.memoryBytes ?? null)
      ),
    }
  })
}

export function buildHostReport(
  run: CapacityRun,
  scenario: Scenario & { workload: HostChatTurnWorkload },
  senders: readonly { name: string; group: string; weight: number }[],
  meta: ReportMeta
): HostCapacityReport {
  const stages = scenario.stages.map((stage, index) => {
    const observations = observed(
      run.results.filter((result) => result?.arrival.stageIndex === index)
    )
    return {
      name: stage.name,
      judged: stage.judged,
      durationMs: stage.durationMs,
      meanPlannedRatePerSecond: stageMeanRate(stage),
      ...buildWindow(run.stages[index], observations, {
        goodput: scenario.goodput,
        durationMs: stage.durationMs,
        admissionWait: true,
      }),
    }
  })
  const total = buildWindow(sumCounts(run.stages), observed(run.results), {
    goodput: scenario.goodput,
    durationMs: scenario.stages.reduce((sum, stage) => sum + stage.durationMs, 0),
    admissionWait: true,
  })
  const { reports, p95 } = sendersOf(run, scenario, senders)
  const fairness = fairnessOf(
    reports.map((report) => ({
      name: report.name,
      group: report.group,
      planned: report.planned,
      completed: report.completed,
      admissionWaitP95: p95.get(report.name) ?? null,
    })),
    scenario.workload.senders.map((group) => group.group)
  )
  const network = networkOf(run, scenario, meta.network ?? null)
  const invalidReasons = [
    ...generatorInvalidReasons(scenario, total),
    ...crossCheckInvalidReasons(run.windows),
    ...(network?.problems ?? []).map((problem) => `network profile: ${problem}`),
  ]
  return {
    scenario,
    scenarioDigest: createHash("sha256").update(meta.scenarioBytes).digest("hex"),
    providerProfile: { name: meta.profile.name, source: meta.profile.source.kind },
    runner: {
      kind: "host-capacity",
      commit: meta.commit,
      colocated: meta.colocated,
      buildProfile: meta.buildProfile,
    },
    environment: meta.environment ?? environment(),
    startedAt: meta.startedAt.toISOString(),
    finishedAt: meta.finishedAt.toISOString(),
    valid: invalidReasons.length === 0,
    invalidReasons,
    stages,
    total,
    host: {
      url: meta.url,
      mode: scenario.workload.mode,
      conversation: scenario.workload.conversation,
      providerStub: meta.providerStub,
      server: meta.server,
      senders: reports,
      fairness,
      crossCheck: {
        toleranceShare: meta.toleranceShare,
        toleranceAbsolute: meta.toleranceAbsolute,
        windows: run.windows,
      },
      refusals: refusalsOf(run),
      stages: gaugesOf(run, scenario),
      settlement: settlementOf(run),
      network,
    },
  }
}

function settlementOf(run: CapacityRun): HostSection["settlement"] {
  const { resumeMs, ...counts } = run.settlement
  const resume = new LatencyRecorder()
  for (const ms of resumeMs) resume.recordMs(ms)
  return { ...counts, resumeUs: resume.summaryOrNull() }
}

/** The network section, with each stage's lag from its planned start on the run clock. */
function networkOf(
  run: CapacityRun,
  scenario: Scenario,
  report: NetworkReport | null
): HostSection["network"] {
  if (!report) return null
  let start = run.originMs
  const stages = report.stages.map((stage, index) => {
    const at = start
    start += scenario.stages[index]?.durationMs ?? 0
    return {
      name: stage.name,
      toxics: stage.toxics,
      appliedLagMs: stage.appliedAtMs === null ? null : Math.max(0, stage.appliedAtMs - at),
    }
  })
  return { toxiproxy: report.toxiproxy, proxy: report.proxy, stages, problems: report.problems }
}

function ms(latency: Latency | null, key: "p50" | "p95" | "p99"): string {
  const quantile = latency?.[key]
  if (!quantile) return "–"
  return `${quantile.atLeast ? "≥ " : ""}${(quantile.us / 1000).toFixed(quantile.us < 10_000 ? 1 : 0)} ms`
}

function cell(value: number | null, digits = 0): string {
  return value === null ? "–" : value.toFixed(digits)
}

function mib(bytes: number | null): string {
  return bytes === null ? "–" : `${(bytes / 1024 / 1024).toFixed(0)} MiB`
}

/** The report as a page a person reads first; the JSON beside it holds everything. */
export function renderSummary(report: HostCapacityReport): string {
  const lines: string[] = []
  const { host } = report
  lines.push(`# Host capacity: ${report.scenario.name}`, "")
  lines.push(
    `- Verdict: ${report.valid ? "**valid**" : "**invalid**"}${report.runner.colocated ? " · colocated (the generator shared the Host's machine; these numbers are not a capacity claim)" : ""}`,
    `- Host: ${host.url} (${host.mode}, ${host.conversation} conversations, server ${host.server.version ?? "unknown"})`,
    `- Provider: ${report.providerProfile.name} (${report.providerProfile.source}); ${host.providerStub === "scenario" ? "the Host's provider was declared to be a stub serving this profile" : "the Host's provider is not this profile's stub, so its timing is the provider's own"}`,
    `- Runner: commit ${report.runner.commit?.slice(0, 10) ?? "unknown"}, ${report.runner.buildProfile} Host build, ${report.environment.os}/${report.environment.arch}, ${report.environment.logicalCpus} CPUs`,
    `- Ran ${report.startedAt} → ${report.finishedAt}`,
    ""
  )
  if (!report.valid) {
    lines.push("## Why the run is invalid", "")
    for (const reason of report.invalidReasons) lines.push(`- ${reason}`)
    lines.push("")
  }
  lines.push(
    "## Stages",
    "",
    "| Stage | Judged | Rate/s | Planned | Dropped | Admitted | Completed | Goodput/s | Admission p95 | Started p95 | First text p95 | Completion p95 |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
  )
  for (const stage of [
    ...report.stages,
    { ...report.total, name: "total", judged: false, meanPlannedRatePerSecond: NaN },
  ]) {
    lines.push(
      `| ${stage.name} | ${stage.name === "total" ? "" : stage.judged ? "yes" : "no"} | ${Number.isNaN(stage.meanPlannedRatePerSecond) ? "" : stage.meanPlannedRatePerSecond} | ${stage.counts.planned} | ${stage.counts.dropped} | ${stage.counts.admitted} | ${stage.counts.completed} | ${stage.goodputPerSecond.toFixed(2)} | ${ms(stage.admissionWaitUs ?? null, "p95")} | ${ms(stage.firstByteUs, "p95")} | ${ms(stage.firstTextUs, "p95")} | ${ms(stage.completionUs, "p95")} |`
    )
  }
  const outcomes = Object.entries(report.total.outcomes)
    .map(([outcome, count]) => `${outcome} ${count}`)
    .join(", ")
  lines.push("", `Outcomes: ${outcomes || "none"}.`, "")
  if (report.total.counts.completed > 0 && report.total.firstTextUs === null) {
    lines.push(
      "No text frame reached the runner (`agent://message` text deltas or `transcript://live` parts), so first text and goodput are unmeasured, not zero.",
      ""
    )
  }

  lines.push(
    "## Cross-check with the Host's metrics",
    "",
    `Tolerance: ${(host.crossCheck.toleranceShare * 100).toFixed(1)}% of the larger count, or ${host.crossCheck.toleranceAbsolute} in a stage window.`,
    "",
    "| Window | Completed (runner/Host) | Failed | Cancelled | Rate 429 | Quota 429 | Capacity 503 | Agrees |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |"
  )
  for (const window of host.crossCheck.windows) {
    const pair = (field: keyof typeof window.runner) =>
      `${window.runner[field]}/${window.host ? window.host[field] : "?"}`
    lines.push(
      `| ${window.name} | ${pair("completed")} | ${pair("failed")} | ${pair("cancelled")} | ${pair("rateLimited")} | ${pair("quotaExceeded")} | ${pair("capacity")} | ${window.agrees ? "yes" : `no: ${window.problems.join("; ")}`} |`
    )
  }
  lines.push("")

  lines.push(
    "## Overload and settlement",
    "",
    `- Refusals: ${host.refusals.count} (${host.refusals.withoutRetryAfter} without a retry hint), answered in p95 ${ms(host.refusals.latencyUs, "p95")}; other non-200 answers: ${
      Object.entries(host.refusals.unexpected)
        .map(([status, count]) => `${status} × ${count}`)
        .join(", ") || "none"
    }.`,
    `- Settlement: ${host.settlement.duplicateSettles} duplicate ends, ${host.settlement.lostAfterAdmission} admitted turns that never ended, ${host.settlement.lateSettles} late ends, ${host.settlement.eventStreamReconnects} event-stream reconnects (${host.settlement.resyncs} needed a resync), resumed in p95 ${ms(host.settlement.resumeUs, "p95")}.`,
    `- Unanswered sends (the connection broke before the answer): ${host.settlement.unansweredSends}, of which the Host went on to end ${host.settlement.unansweredEnded}.`,
    ""
  )

  if (host.network) {
    lines.push(
      "## Network",
      "",
      `Toxiproxy ${host.network.toxiproxy}, proxy ${host.network.proxy.name} (${host.network.proxy.listen} → ${host.network.proxy.upstream}).`,
      "",
      "| Stage | Toxics | Applied after |",
      "| --- | --- | ---: |"
    )
    for (const stage of host.network.stages) {
      lines.push(
        `| ${stage.name} | ${stage.toxics.join(", ") || "none"} | ${stage.appliedLagMs === null ? "failed" : `${stage.appliedLagMs.toFixed(0)} ms`} |`
      )
    }
    for (const problem of host.network.problems) lines.push("", `- ${problem}`)
    lines.push("")
  }

  lines.push(
    "## Fairness (judged stages)",
    "",
    `Jain's index over served shares: ${host.fairness.jainIndex === null ? "–" : host.fairness.jainIndex.toFixed(3)}.`,
    "",
    "| Group | Senders | Served share (min–max) | Worst admission p95 |",
    "| --- | ---: | --- | ---: |"
  )
  for (const group of host.fairness.groups) {
    lines.push(
      `| ${group.group} | ${group.senders} | ${cell(group.servedShareMin, 3)}–${cell(group.servedShareMax, 3)} | ${group.admissionWaitP95 ? `${group.admissionWaitP95.atLeast ? "≥ " : ""}${(group.admissionWaitP95.us / 1000).toFixed(1)} ms` : "–"} |`
    )
  }
  lines.push("")

  lines.push(
    "## Host gauges (largest seen per stage)",
    "",
    "| Stage | Samples | RPC in flight | Brain RSS | Person brains | Person brain RSS | Container CPU | Container memory |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
  )
  for (const stage of host.stages) {
    lines.push(
      `| ${stage.name} | ${stage.samples} | ${cell(stage.rpcInFlightMax)} | ${mib(stage.brainRssBytesMax)} | ${cell(stage.personBrainsRunningMax)} | ${mib(stage.personBrainRssBytesMax)} | ${cell(stage.containerCpuCoresMax, 2)} | ${mib(stage.containerMemoryBytesMax)} |`
    )
  }
  lines.push("")
  return lines.join("\n")
}
