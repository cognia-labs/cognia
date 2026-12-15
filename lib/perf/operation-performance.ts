import { getActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
import type { PerfHistogram } from "./backend/types"
import { type7Percentile } from "./comparison"
import { LatencyHistogramBuilder, mergeHistograms, type IntervalCollection } from "./histogram"

export const OPERATION_GROUPS = ["startup", "storage", "transport", "network"] as const
export type OperationGroup = (typeof OPERATION_GROUPS)[number]
export const OPERATION_NAMES = [
  "startup.capability-probe",
  "storage.messages.load",
  "storage.messages.write",
  "storage.sessions.list",
  "transport.local.call",
  "transport.remote.call",
  "transport.remote.rtc-attempt",
  "transport.remote.http-attempt",
  "transport.remote.retry-wait",
  "transport.remote.fallback.rtc-to-http",
  "transport.remote.fallback.http-to-relay",
  "network.browser.headers",
  "network.browser.frame-decode",
  "network.browser.frame-paint",
  "network.browser.input-to-frame",
  "network.browser.fetch",
  "network.tauri.headers",
  "network.tauri.fetch",
  "network.capacitor.headers",
  "network.capacitor.fetch",
  "network.stream.open",
  "network.stream.body",
  "network.provider.headers",
  "network.provider.fetch",
] as const
export type OperationName = (typeof OPERATION_NAMES)[number]
export const OPERATION_OUTCOMES = ["success", "error", "cancelled"] as const
export type OperationOutcome = (typeof OPERATION_OUTCOMES)[number]
export interface OperationFinishOptions {
  /** Record completion/outcome/inFlight release without emitting a duration sample (e.g. GC cleanup). */
  omitDuration?: boolean
}
export type OperationFinisher = (
  outcome?: OperationOutcome,
  options?: OperationFinishOptions
) => void
export type OperationDropReason = "active_cap"
export const OPERATION_SAMPLE_WINDOW = 120
export const MAX_ACTIVE_OPERATIONS = 256

export interface OperationPerformanceSettings {
  enabled: boolean
  groups: Record<OperationGroup, boolean>
}
export interface OperationTimingRow {
  name: OperationName
  group: OperationGroup
  count: number
  errors: number
  cancelled: number
  inFlight: number
  samples: number
  sampleWindow: number
  p50Ms: number | null
  p95Ms: number | null
  maxMs: number | null
  lastMs: number | null
  successSamples: number
  successP50Ms: number | null
  successP95Ms: number | null
  errorSamples: number
  errorP50Ms: number | null
  errorP95Ms: number | null
}
export interface OperationPerformanceSnapshot {
  settings: OperationPerformanceSettings
  persistenceError: boolean
  rows: OperationTimingRow[]
  dropped: number
  droppedByReason: Record<OperationDropReason, number>
}
export interface OperationPerformanceDependencies {
  clock?: () => number
  storage?: Pick<Storage, "getItem" | "setItem">
  isBrowser?: () => boolean
  readScope?: () => string | null
}
export const OPERATION_PERFORMANCE_STORAGE_KEY = "cognia-operation-performance-v1"
const defaults = (): OperationPerformanceSettings => ({
  enabled: false,
  groups: { startup: true, storage: true, transport: true, network: true },
})
const groupOf = (name: OperationName): OperationGroup => name.split(".")[0] as OperationGroup
const emptyRow = (name: OperationName): OperationTimingRow => ({
  name,
  group: groupOf(name),
  count: 0,
  errors: 0,
  cancelled: 0,
  inFlight: 0,
  samples: 0,
  sampleWindow: OPERATION_SAMPLE_WINDOW,
  p50Ms: null,
  p95Ms: null,
  maxMs: null,
  lastMs: null,
  successSamples: 0,
  successP50Ms: null,
  successP95Ms: null,
  errorSamples: 0,
  errorP50Ms: null,
  errorP95Ms: null,
})
const emptyDroppedByReason = (): Record<OperationDropReason, number> => ({ active_cap: 0 })
const emptySnapshot = (): OperationPerformanceSnapshot => ({
  settings: defaults(),
  persistenceError: false,
  rows: OPERATION_NAMES.map(emptyRow),
  dropped: 0,
  droppedByReason: emptyDroppedByReason(),
})
const SERVER_SNAPSHOT = emptySnapshot()
const noop = () => {}

function parseSettings(raw: unknown): OperationPerformanceSettings {
  const settings = defaults()
  if (!raw || typeof raw !== "object") return settings
  const value = raw as Partial<OperationPerformanceSettings>
  if (typeof value.enabled === "boolean") settings.enabled = value.enabled
  for (const group of OPERATION_GROUPS) {
    if (typeof value.groups?.[group] === "boolean") settings.groups[group] = value.groups[group]
  }
  return settings
}

function pushBoundedSample(
  map: Map<OperationName, number[]>,
  name: OperationName,
  value: number
): number[] {
  const samples = map.get(name) ?? []
  samples.push(value)
  if (samples.length > OPERATION_SAMPLE_WINDOW) samples.shift()
  map.set(name, samples)
  return samples
}

/** Fixed-name local summaries only. No arguments, URLs, user IDs, or exporters. */
export class OperationPerformanceRecorder {
  private snapshot = emptySnapshot()
  private readonly listeners = new Set<() => void>()
  private readonly active = new Map<object, OperationName>()
  private readonly samples = new Map<OperationName, number[]>()
  private readonly successSamples = new Map<OperationName, number[]>()
  private readonly errorSamples = new Map<OperationName, number[]>()
  private interval = OPERATION_GROUPS.map(() => ({
    count: 0,
    success: 0,
    errors: 0,
    cancelled: 0,
    timingOmitted: 0,
    droppedActiveCap: 0,
  }))
  private overflowInFlight = OPERATION_GROUPS.map(() => 0)
  private groupDroppedActiveCap: Record<OperationGroup, number> = {
    startup: 0,
    storage: 0,
    transport: 0,
    network: 0,
  }
  /** Per-group × per-outcome interval durations so turning one group off drops only its samples. */
  private readonly intervalDurations = OPERATION_GROUPS.map(() => ({
    success: new LatencyHistogramBuilder(),
    error: new LatencyHistogramBuilder(),
    cancelled: new LatencyHistogramBuilder(),
  }))
  private groupGeneration: Record<OperationGroup, number> = {
    startup: 0,
    storage: 0,
    transport: 0,
    network: 0,
  }
  private unsavedSettings: OperationPerformanceSettings | null = null
  private initialized = false
  private listening = false
  private connections = 0
  private scope: string | null = null
  private scopeInitialized = false

  constructor(private readonly dependencies: OperationPerformanceDependencies = {}) {}
  getSnapshot = (): OperationPerformanceSnapshot => this.snapshot
  getServerSnapshot = (): OperationPerformanceSnapshot => SERVER_SNAPSHOT
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private browser(): boolean {
    try {
      return this.dependencies.isBrowser?.() ?? typeof window !== "undefined"
    } catch {
      return false
    }
  }
  private storage(): Pick<Storage, "getItem" | "setItem"> {
    return this.dependencies.storage ?? window.localStorage
  }
  private initialize(): void {
    if (!this.browser()) return
    this.syncScope()
    if (!this.initialized) {
      this.initialized = true
      this.load()
    }
    if (!this.listening && typeof window !== "undefined") {
      window.addEventListener("storage", this.onStorage)
      this.listening = true
    }
  }
  connect = (): (() => void) => {
    this.initialize()
    this.connections++
    let released = false
    return () => {
      if (released) return
      released = true
      if (--this.connections === 0 && this.listening && typeof window !== "undefined") {
        window.removeEventListener("storage", this.onStorage)
        this.listening = false
        // A later begin/connect reloads preferences changed while disconnected.
        this.initialized = false
      }
    }
  }
  private onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== OPERATION_PERFORMANCE_STORAGE_KEY) return
    try {
      if (event.storageArea && event.storageArea !== this.storage()) return
    } catch {
      return
    }
    this.load(true)
  }
  private load(external = false): void {
    // A failed write must never let stale persisted opt-in undo the user's session opt-out.
    if (this.unsavedSettings && !external) {
      this.applySettings(this.unsavedSettings, true)
      return
    }
    let settings = defaults()
    let persistenceError = false
    try {
      const raw = this.storage().getItem(OPERATION_PERFORMANCE_STORAGE_KEY)
      settings = parseSettings(raw ? JSON.parse(raw) : null)
    } catch {
      persistenceError = true
    }
    if (this.unsavedSettings) {
      // Other tabs may revoke consent, but cannot undo this tab's unsaved opt-out.
      settings.enabled &&= this.unsavedSettings.enabled
      for (const group of OPERATION_GROUPS)
        settings.groups[group] &&= this.unsavedSettings.groups[group]
      this.unsavedSettings = settings
      persistenceError = true
    }
    this.applySettings(settings, persistenceError)
  }
  updateSettings = (
    patch: Partial<Omit<OperationPerformanceSettings, "groups">> & {
      groups?: Partial<Record<OperationGroup, boolean>>
    }
  ): void => {
    this.initialize()
    const settings = parseSettings({
      ...this.snapshot.settings,
      ...patch,
      groups: { ...this.snapshot.settings.groups, ...patch.groups },
    })
    let persistenceError = false
    try {
      if (this.browser())
        this.storage().setItem(OPERATION_PERFORMANCE_STORAGE_KEY, JSON.stringify(settings))
    } catch {
      persistenceError = true
    }
    this.unsavedSettings = persistenceError ? settings : null
    this.applySettings(settings, persistenceError)
  }
  setEnabled = (enabled: boolean): void => this.updateSettings({ enabled })
  setGroupEnabled = (group: OperationGroup, enabled: boolean): void => {
    if (OPERATION_GROUPS.includes(group)) this.updateSettings({ groups: { [group]: enabled } })
  }
  private applySettings(settings: OperationPerformanceSettings, persistenceError: boolean): void {
    const previous = this.snapshot.settings
    this.snapshot = { ...this.snapshot, settings, persistenceError }
    if (previous.enabled !== settings.enabled) this.clear()
    else {
      for (const group of OPERATION_GROUPS)
        if (previous.groups[group] !== settings.groups[group]) this.resetGroup(group)
      this.publish()
    }
  }
  private resetGroup(group: OperationGroup): void {
    this.groupGeneration[group] += 1
    for (const [token, name] of this.active) if (groupOf(name) === group) this.active.delete(token)
    for (const name of OPERATION_NAMES) {
      if (groupOf(name) === group) {
        this.samples.delete(name)
        this.successSamples.delete(name)
        this.errorSamples.delete(name)
      }
    }
    const index = OPERATION_GROUPS.indexOf(group)
    this.overflowInFlight[index] = 0
    this.groupDroppedActiveCap[group] = 0
    const remainingActiveCap = OPERATION_GROUPS.reduce(
      (total, g) => total + this.groupDroppedActiveCap[g],
      0
    )
    this.snapshot = {
      ...this.snapshot,
      rows: this.snapshot.rows.map((row) => (row.group === group ? emptyRow(row.name) : row)),
      dropped: remainingActiveCap,
      droppedByReason: { active_cap: remainingActiveCap },
    }
    this.interval[index] = {
      count: 0,
      success: 0,
      errors: 0,
      cancelled: 0,
      timingOmitted: 0,
      droppedActiveCap: 0,
    }
    for (const outcome of OPERATION_OUTCOMES) this.intervalDurations[index][outcome].reset()
  }
  clear = (): void => {
    for (const group of OPERATION_GROUPS) {
      this.groupGeneration[group] += 1
      this.groupDroppedActiveCap[group] = 0
    }
    this.active.clear()
    this.overflowInFlight = OPERATION_GROUPS.map(() => 0)
    this.samples.clear()
    this.successSamples.clear()
    this.errorSamples.clear()
    this.resetInterval()
    this.snapshot = {
      ...this.snapshot,
      rows: OPERATION_NAMES.map(emptyRow),
      dropped: 0,
      droppedByReason: emptyDroppedByReason(),
    }
    this.publish()
  }
  setScope = (scope: string | null): void => {
    if (!this.scopeInitialized) {
      this.scopeInitialized = true
      this.scope = scope
      return
    }
    if (this.scope === scope) return
    this.scope = scope
    this.clear()
  }
  private syncScope(): void {
    try {
      const context = this.dependencies.readScope ? null : getActiveRuntimeTargetContext()
      this.setScope(
        this.dependencies.readScope
          ? this.dependencies.readScope()
          : context
            ? JSON.stringify([context.accountId, context.targetId, context.routingGeneration])
            : null
      )
    } catch {
      this.clear()
    }
  }
  private now(): number | null {
    try {
      const value = this.dependencies.clock?.() ?? performance.now()
      return Number.isFinite(value) && value >= 0 ? value : null
    } catch {
      return null
    }
  }
  private isCollecting(name: OperationName): boolean {
    return (
      this.browser() &&
      OPERATION_NAMES.includes(name) &&
      this.snapshot.settings.enabled &&
      this.snapshot.settings.groups[groupOf(name)]
    )
  }
  private applyCompletion(
    name: OperationName,
    outcome: OperationOutcome,
    duration: number | null,
    inFlightDelta: number
  ): void {
    const groupIndex = OPERATION_GROUPS.indexOf(groupOf(name))
    const interval = this.interval[groupIndex]
    interval.count++
    if (outcome === "success") interval.success++
    else if (outcome === "error") interval.errors++
    else if (outcome === "cancelled") interval.cancelled++
    if (duration !== null && Number.isFinite(duration) && duration >= 0) {
      pushBoundedSample(this.samples, name, duration)
      if (outcome === "success") pushBoundedSample(this.successSamples, name, duration)
      else if (outcome === "error") pushBoundedSample(this.errorSamples, name, duration)
      this.intervalDurations[groupIndex][outcome].record(duration)
    } else {
      interval.timingOmitted++
    }
    const samples = this.samples.get(name) ?? []
    const successSamples = this.successSamples.get(name) ?? []
    const errorSamples = this.errorSamples.get(name) ?? []
    const validDuration =
      duration !== null && Number.isFinite(duration) && duration >= 0 ? duration : null
    this.updateRow(name, (row) => ({
      ...row,
      count: row.count + 1,
      errors: row.errors + Number(outcome === "error"),
      cancelled: row.cancelled + Number(outcome === "cancelled"),
      inFlight: Math.max(0, row.inFlight + inFlightDelta),
      samples: samples.length,
      p50Ms: type7Percentile(samples, 0.5),
      p95Ms: type7Percentile(samples, 0.95),
      maxMs: samples.length ? Math.max(...samples) : null,
      lastMs: validDuration ?? row.lastMs,
      successSamples: successSamples.length,
      successP50Ms: type7Percentile(successSamples, 0.5),
      successP95Ms: type7Percentile(successSamples, 0.95),
      errorSamples: errorSamples.length,
      errorP50Ms: type7Percentile(errorSamples, 0.5),
      errorP95Ms: type7Percentile(errorSamples, 0.95),
    }))
  }
  /** Record a pre-measured duration (e.g. native response headers or backoff wait) without an active slot. */
  record = (
    name: OperationName,
    durationMs: number | null,
    outcome: OperationOutcome = "success"
  ): void => {
    this.initialize()
    if (!this.isCollecting(name)) return
    const valid =
      durationMs !== null && Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : null
    this.applyCompletion(name, outcome, valid, 0)
  }
  begin = (name: OperationName): OperationFinisher => {
    this.initialize()
    if (!this.isCollecting(name)) return noop
    const group = groupOf(name)
    if (this.active.size >= MAX_ACTIVE_OPERATIONS) {
      // Detailed latency tracking is full; record the drop reason and still
      // return a lightweight counter-only finish hook so errors/completions
      // under congestion are never silently erased (F09).
      const groupIndex = OPERATION_GROUPS.indexOf(group)
      this.interval[groupIndex].droppedActiveCap += 1
      this.groupDroppedActiveCap[group] += 1
      this.overflowInFlight[groupIndex] += 1
      this.snapshot = {
        ...this.snapshot,
        dropped: this.snapshot.dropped + 1,
        droppedByReason: {
          ...this.snapshot.droppedByReason,
          active_cap: this.snapshot.droppedByReason.active_cap + 1,
        },
      }
      this.publish()
      const generation = this.groupGeneration[group]
      let settled = false
      return (outcome = "success") => {
        if (settled) return
        settled = true
        this.initialize()
        if (this.groupGeneration[group] !== generation || !this.isCollecting(name)) return
        this.overflowInFlight[groupIndex] = Math.max(0, this.overflowInFlight[groupIndex] - 1)
        this.applyCompletion(name, outcome, null, 0)
      }
    }
    const start = this.now()
    const token = {}
    this.active.set(token, name)
    this.updateRow(name, (row) => ({ ...row, inFlight: row.inFlight + 1 }))
    return (outcome = "success", options?: OperationFinishOptions) => {
      this.initialize()
      if (!this.active.delete(token)) return
      const end = options?.omitDuration ? null : this.now()
      const duration =
        !options?.omitDuration && start !== null && end !== null && end >= start
          ? end - start
          : null
      this.applyCompletion(name, outcome, duration, -1)
    }
  }
  private updateRow(
    name: OperationName,
    update: (row: OperationTimingRow) => OperationTimingRow
  ): void {
    this.snapshot = {
      ...this.snapshot,
      rows: this.snapshot.rows.map((row) => (row.name === name ? update(row) : row)),
    }
    this.publish()
  }
  private publish(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        /* Diagnostics must not affect the observed operation. */
      }
    }
  }
  resetInterval = (): void => {
    this.interval = OPERATION_GROUPS.map(() => ({
      count: 0,
      success: 0,
      errors: 0,
      cancelled: 0,
      timingOmitted: 0,
      droppedActiveCap: 0,
    }))
    for (const byOutcome of this.intervalDurations) {
      for (const outcome of OPERATION_OUTCOMES) byOutcome[outcome].reset()
    }
  }
  collectInterval = (): IntervalCollection => {
    this.initialize()
    const baseEnabled = this.browser() && this.snapshot.settings.enabled
    const groupEnabled = (group: OperationGroup) =>
      baseEnabled && this.snapshot.settings.groups[group]
    const enabled =
      baseEnabled && OPERATION_GROUPS.some((group) => this.snapshot.settings.groups[group])
    const sum = (key: keyof (typeof this.interval)[number]) =>
      this.interval.reduce((total, item) => total + item[key], 0)
    const totalOverflowInFlight = this.overflowInFlight.reduce((total, count) => total + count, 0)
    const distributions: Record<string, PerfHistogram> = {}
    if (enabled) {
      const groupHistograms: (PerfHistogram | null)[] = []
      const outcomeBuckets: Record<OperationOutcome, (PerfHistogram | null)[]> = {
        success: [],
        error: [],
        cancelled: [],
      }
      OPERATION_GROUPS.forEach((group, index) => {
        const parts = OPERATION_OUTCOMES.map((outcome) => {
          const hist = this.intervalDurations[index][outcome].build()
          outcomeBuckets[outcome].push(hist)
          return hist
        })
        const groupMerged = mergeHistograms(parts)
        groupHistograms.push(groupMerged)
        if (groupMerged) distributions[`renderer.operation.${group}.duration.ms`] = groupMerged
      })
      for (const outcome of OPERATION_OUTCOMES) {
        const merged = mergeHistograms(outcomeBuckets[outcome])
        if (merged) distributions[`renderer.operation.${outcome}.duration.ms`] = merged
      }
      const overall = mergeHistograms(groupHistograms)
      if (overall) distributions["renderer.operation.duration.ms"] = overall
    }
    const droppedActiveCap = sum("droppedActiveCap")
    const observations: Record<string, number | null> = {
      "renderer.operation.count": enabled ? sum("count") : null,
      "renderer.operation.success.count": enabled ? sum("success") : null,
      "renderer.operation.error.count": enabled ? sum("errors") : null,
      "renderer.operation.cancelled.count": enabled ? sum("cancelled") : null,
      "renderer.operation.inflight.count": enabled
        ? this.active.size + totalOverflowInFlight
        : null,
      "renderer.operation.dropped.count": enabled ? droppedActiveCap : null,
      "renderer.operation.dropped.active-cap.count": enabled ? droppedActiveCap : null,
      "renderer.operation.timing-omitted.count": enabled ? sum("timingOmitted") : null,
      "renderer.operation.startup.count": groupEnabled("startup") ? this.interval[0].count : null,
      "renderer.operation.storage.count": groupEnabled("storage") ? this.interval[1].count : null,
      "renderer.operation.transport.count": groupEnabled("transport")
        ? this.interval[2].count
        : null,
      "renderer.operation.network.count": groupEnabled("network") ? this.interval[3].count : null,
    }
    this.resetInterval()
    return { observations, distributions }
  }
}
export function createOperationPerformanceRecorder(
  dependencies: OperationPerformanceDependencies = {}
): OperationPerformanceRecorder {
  return new OperationPerformanceRecorder(dependencies)
}
let singleton: OperationPerformanceRecorder | undefined
export function getOperationPerformanceRecorder(): OperationPerformanceRecorder {
  return (singleton ??= createOperationPerformanceRecorder())
}

/** Safe best-effort start for multi-boundary callers (e.g. headers + body complete). */
export function beginOperation(name: OperationName): OperationFinisher | null {
  try {
    const finish = getOperationPerformanceRecorder().begin(name)
    return finish === noop ? null : finish
  } catch {
    return null
  }
}

/** Safe best-effort duration recorder for pre-measured native timings and backoff waits. */
export function recordOperationDuration(
  name: OperationName,
  durationMs: number | null,
  outcome: OperationOutcome = "success"
): void {
  try {
    getOperationPerformanceRecorder().record(name, durationMs, outcome)
  } catch {
    /* Instrumentation is best effort. */
  }
}

export function isAbortLikeError(error: unknown): boolean {
  try {
    return Boolean(
      error && typeof error === "object" && "name" in error && error.name === "AbortError"
    )
  } catch {
    return false
  }
}

/** Synchronous invocation and original promise identity preserve Dexie's transaction context. */
export function measureOperation<T>(
  name: OperationName,
  operation: () => Promise<T>,
  classify?: (result: T) => OperationOutcome
): Promise<T> {
  let finish: (outcome?: OperationOutcome) => void = noop
  try {
    finish = getOperationPerformanceRecorder().begin(name)
  } catch {
    /* Observe without changing business results. */
  }
  if (finish === noop) return operation()
  const complete = (outcome: OperationOutcome) => {
    try {
      finish(outcome)
    } catch {
      /* Instrumentation is best effort. */
    }
  }
  let promise: Promise<T>
  try {
    promise = operation()
  } catch (error) {
    complete(isAbortLikeError(error) ? "cancelled" : "error")
    throw error
  }
  try {
    promise.then(
      (result) => {
        let outcome: OperationOutcome = "success"
        try {
          outcome = classify?.(result) ?? "success"
        } catch {
          /* A diagnostic classifier cannot affect callers. */
        }
        complete(outcome)
      },
      (error) => {
        complete(isAbortLikeError(error) ? "cancelled" : "error")
      }
    )
  } catch {
    complete("error")
  }
  return promise
}
