/**
 * Content-free diagnostics for the TUI, read by `/doctor`.
 *
 * Besides what the renderer is and how long a frame takes, this explains where
 * input latency comes from: how long a key waits between arriving on stdin and
 * the frame that shows it, how many keys are waiting, and how long the UI
 * thread spends in each phase that can hold that frame back (key handlers,
 * Markdown tokenizing, synchronous disk reads, Ink's render, terminal writes).
 * A sampler on the event loop turns any stall over {@link LONG_TASK_MS} into a
 * long task and charges it to the phase that ran most of it.
 *
 * Nothing here ever sees content. The API takes numbers and the closed
 * {@link TuiPhase} set only, so a prompt, a reply or a path cannot reach a
 * report. Every series is a fixed-size ring, so the cost per sample is constant
 * and the memory is bounded however long the session runs.
 */
import { detectGraphics } from "../format/terminal-graphics"
import { supportsHyperlinks } from "../markdown/hyperlink"
import { isControlOnly } from "../selection/ansi-columns"
import { isNoColorEnv } from "../theme/resolve"

/** Where the UI thread spends its time. The only names a sample can carry. */
export type TuiPhase = "input" | "render" | "markdown" | "diskRead" | "terminalWrite"
/** Phases a caller times by wrapping the synchronous work in {@link measurePhase}. */
export type MeasuredPhase = "input" | "markdown" | "diskRead"
/** A long task is charged to the phase that ran most of it, or to `other`. */
export type LongTaskPhase = TuiPhase | "other"

/** Summary of one series. `count`, `max` and `total` cover every sample since
 * the last reset; the percentiles cover the most recent {@link RING_SIZE}. */
export interface SampleSummary {
  count: number
  latest: number
  p50: number
  p95: number
  max: number
  total: number
}

export interface TuiInputDiagnostics {
  /** Key arrives on stdin → the first frame written after the UI committed
   * the key's update (B06). A frame from before that commit (an animation, a
   * stream) does not count. "Written" means handed to the terminal: a write
   * the terminal has not drained yet is timed in `terminalDrainMs`. */
  echoMs: SampleSummary | null
  /** Keys waiting for a frame, sampled as each one arrives (itself included). */
  queueDepth: SampleSummary | null
  /** Synchronous time the key handlers took per dispatched key. */
  handlerMs: SampleSummary | null
  /** Keys no frame followed within {@link echoTimeoutMs}: a key with no visible
   * effect, or a UI thread stalled for longer than that. */
  unechoed: number
  echoTimeoutMs: number
}

export interface TuiPhaseDiagnostics {
  markdownMs: SampleSummary | null
  diskReadMs: SampleSummary | null
  /** Duration of each write that carried a frame. */
  terminalWriteMs: SampleSummary | null
  /** UTF-8 size of each write that carried a frame. */
  terminalWriteBytes: SampleSummary | null
  /** How long a write that filled the terminal's buffer waited for it to drain. */
  terminalDrainMs: SampleSummary | null
}

export interface TuiLongTaskDiagnostics {
  /** Whether the event-loop sampler runs. Without it no stall can be seen, so
   * an empty series must not read as "no long tasks". */
  monitored: boolean
  thresholdMs: number
  /** How far the event loop overran the sampler tick, per stall. */
  durationMs: SampleSummary | null
  byPhase: Record<LongTaskPhase, number>
}

export interface TuiRenderDiagnostics {
  engine: "virtualized" | "scrollback"
  renderDurationMs: SampleSummary | null
  resizeDurationMs: SampleSummary | null
  blockCacheHitRate: number
  visibleBlocks: number
  totalBlocks: number
  unknownParts: number
  input: TuiInputDiagnostics
  phases: TuiPhaseDiagnostics
  longTasks: TuiLongTaskDiagnostics
  capabilities: {
    graphics: ReturnType<typeof detectGraphics>
    hyperlinks: boolean
    tty: boolean
    color: boolean
  }
}

/** Samples kept per series for the percentiles. */
export const RING_SIZE = 128
/** An event-loop stall at least this long is a long task. */
export const LONG_TASK_MS = 50
/** The event-loop sampler's period. A stall shows up as the tick's overrun, a
 * lower bound of at most one period below the real block. */
export const STALL_TICK_MS = 25
/** A key no frame followed within this long is counted as unechoed, not timed. */
export const ECHO_TIMEOUT_MS = 2_000
/** At most this many keys wait for a frame; past it the oldest is unechoed. */
const PENDING_LIMIT = 256
/** Writes this long are frames; only shorter ones are checked for being pure
 * control traffic (synchronized-update markers, cursor show/hide). */
const FRAME_SCAN_LIMIT = 64

class SampleRing {
  private readonly values = new Float64Array(RING_SIZE)
  private cursor = 0
  private filled = 0
  private count = 0
  private latest = 0
  private max = 0
  private total = 0

  push(value: number): void {
    const sample = Number.isFinite(value) && value > 0 ? value : 0
    this.values[this.cursor] = sample
    this.cursor = (this.cursor + 1) % RING_SIZE
    if (this.filled < RING_SIZE) this.filled += 1
    this.count += 1
    this.latest = sample
    this.total += sample
    if (sample > this.max) this.max = sample
  }

  summary(): SampleSummary | null {
    if (this.count === 0) return null
    const sorted = this.values.slice(0, this.filled).sort()
    const rank = (q: number) =>
      sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1)]
    return {
      count: this.count,
      latest: this.latest,
      p50: rank(0.5),
      p95: rank(0.95),
      max: this.max,
      total: this.total,
    }
  }

  clear(): void {
    this.cursor = this.filled = this.count = this.latest = this.max = this.total = 0
  }
}

const PHASES: readonly TuiPhase[] = ["input", "render", "markdown", "diskRead", "terminalWrite"]
const zeroByPhase = (): Record<LongTaskPhase, number> => ({
  input: 0,
  render: 0,
  markdown: 0,
  diskRead: 0,
  terminalWrite: 0,
  other: 0,
})

let engine: TuiRenderDiagnostics["engine"] | undefined
let unknownParts = 0
let cache = { hitRate: 0, visible: 0, total: 0 }
const renderSamples = new SampleRing()
const resizeSamples = new SampleRing()
const echoSamples = new SampleRing()
const queueSamples = new SampleRing()
const phaseSamples: Record<MeasuredPhase, SampleRing> = {
  input: new SampleRing(),
  markdown: new SampleRing(),
  diskRead: new SampleRing(),
}
const writeSamples = new SampleRing()
const writeBytes = new SampleRing()
const drainSamples = new SampleRing()
const longTaskSamples = new SampleRing()
let longTasksByPhase = zeroByPhase()
/** Keys no frame has shown yet, oldest first. `committed` once the UI
 * committed an update after the key arrived: only a frame written after that
 * can show it. */
const pendingKeys: Array<{ arrived: number; committed: boolean }> = []
let unechoed = 0
/** Commit observers (see {@link watchCommits}). Without one a key's commit
 * cannot be seen, so the next frame is taken to carry it. */
let commitWatchers = 0
/** Outputs waiting for a `drain`, so one full buffer is timed once. */
const draining = new WeakSet<object>()
/** Instrumented terminal outputs. Without one no frame is seen, so a key's
 * echo cannot be timed and arrivals are not recorded at all. */
let instrumentedOutputs = 0

interface OpenPhase {
  phase: TuiPhase
  started: number
  /** Time spent in phases nested inside this one. */
  nested: number
}
/** Phases running right now, innermost last. */
const openPhases: OpenPhase[] = []
/** Exclusive time per phase since the sampler's last tick. */
const spentSinceTick: Record<TuiPhase, number> = {
  input: 0,
  render: 0,
  markdown: 0,
  diskRead: 0,
  terminalWrite: 0,
}

/** Charge `inclusive` ms of `phase` (of which `exclusive` were its own) to the
 * open window and take it out of the enclosing phase's own time. */
function account(phase: TuiPhase, inclusive: number, exclusive: number): void {
  spentSinceTick[phase] += Math.max(0, exclusive)
  const parent = openPhases[openPhases.length - 1]
  if (parent) parent.nested += inclusive
}

function openPhase(phase: TuiPhase): OpenPhase {
  const entry = { phase, started: performance.now(), nested: 0 }
  openPhases.push(entry)
  return entry
}

/** Close `entry` and return its inclusive duration. */
function closePhase(entry: OpenPhase, now: number): number {
  const at = openPhases.lastIndexOf(entry)
  if (at >= 0) openPhases.length = at
  const duration = Math.max(0, now - entry.started)
  account(entry.phase, duration, duration - entry.nested)
  return duration
}

/**
 * Time the synchronous work `run` does as `phase` and return its result.
 *
 * Only the synchronous part is measured: an async `run` is timed up to its
 * first `await`. A call nested in another call of the same phase folds into
 * the outer one, so instrumenting both a wrapper and the function it calls
 * never counts the work twice. A nested call of another phase is taken out of
 * the enclosing phase's share when a long task is attributed.
 */
export function measurePhase<T>(phase: MeasuredPhase, run: () => T): T {
  if (openPhases[openPhases.length - 1]?.phase === phase) return run()
  const entry = openPhase(phase)
  try {
    return run()
  } finally {
    phaseSamples[phase].push(closePhase(entry, performance.now()))
  }
}

/**
 * Note that a chunk carrying keys or mouse reports arrived on stdin. The
 * input-router tap calls this as Ink reads each chunk; the next frame written
 * to an instrumented output (see {@link startTerminalDiagnostics}) echoes it.
 */
export function recordInputArrival(now: number = performance.now()): void {
  if (instrumentedOutputs === 0) return
  while (pendingKeys.length > 0 && now - pendingKeys[0].arrived > ECHO_TIMEOUT_MS) {
    pendingKeys.shift()
    unechoed += 1
  }
  if (pendingKeys.length >= PENDING_LIMIT) {
    pendingKeys.shift()
    unechoed += 1
  }
  pendingKeys.push({ arrived: now, committed: commitWatchers === 0 })
  queueSamples.push(pendingKeys.length)
}

/** The UI committed an update: every key waiting now has been handled, so the
 * next frame written shows it. */
export function recordCommit(): void {
  for (const key of pendingKeys) key.committed = true
}

/**
 * Observe the UI's commits from now on (the input provider calls
 * {@link recordCommit} on each). While one watches, a key echoes only in a
 * frame written after a commit that followed it. Returns the stop function.
 */
export function watchCommits(): () => void {
  commitWatchers += 1
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    commitWatchers -= 1
  }
}

function recordFrame(bytes: number, durationMs: number, writtenAt: number): void {
  writeSamples.push(durationMs)
  writeBytes.push(bytes)
  let kept = 0
  for (const key of pendingKeys) {
    const waited = writtenAt - key.arrived
    if (waited > ECHO_TIMEOUT_MS) unechoed += 1
    else if (key.committed) echoSamples.push(waited)
    // A frame rendered before the key's update cannot show it.
    else pendingKeys[kept++] = key
  }
  pendingKeys.length = kept
}

/** A write that returned false filled the terminal's buffer: time the wait
 * for its `drain`, once per full buffer. */
function recordBackpressure(target: object, from: number): void {
  if (draining.has(target)) return
  const once = Reflect.get(target, "once", target) as
    ((event: string, listener: () => void) => unknown) | undefined
  if (typeof once !== "function") return
  draining.add(target)
  once.call(target, "drain", () => {
    draining.delete(target)
    drainSamples.push(performance.now() - from)
  })
}

function carriesFrame(data: unknown): boolean {
  if (typeof data === "string") {
    return data.length > FRAME_SCAN_LIMIT || (data.length > 0 && !isControlOnly(data))
  }
  return data instanceof Uint8Array && data.byteLength > 0
}

function byteLength(data: unknown): number {
  if (typeof data === "string") return Buffer.byteLength(data, "utf8")
  return data instanceof Uint8Array ? data.byteLength : 0
}

function timedWrite(target: object, data: unknown, rest: unknown[]): unknown {
  const write = Reflect.get(target, "write", target) as (...args: unknown[]) => unknown
  const entry = openPhase("terminalWrite")
  try {
    const accepted = write.call(target, data, ...rest)
    if (accepted === false) recordBackpressure(target, performance.now())
    return accepted
  } finally {
    const writtenAt = performance.now()
    const duration = closePhase(entry, writtenAt)
    if (carriesFrame(data)) recordFrame(byteLength(data), duration, writtenAt)
  }
}

/**
 * A drop-in proxy of `base` whose writes are timed. Every other property is
 * the real stream's (methods bound to it, so `on("resize")`, `columns` and
 * `isTTY` behave as on the bare stream), and the prototype chain is kept.
 */
function timedOutput<T extends object>(base: T): T {
  const bound = new Map<PropertyKey, unknown>()
  const write = (data: unknown, ...rest: unknown[]) => timedWrite(base, data, rest)
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "write") return write
      const value = Reflect.get(target, prop, target)
      if (typeof value !== "function") return value
      if (!bound.has(prop)) bound.set(prop, (value as (...args: unknown[]) => unknown).bind(target))
      return bound.get(prop)
    },
  })
}

/** Which phase a stall belongs to: the one with the most own time in the
 * sampler window, when that covers at least half the stall; else `other`. */
export function attributeStall(
  spent: Readonly<Record<TuiPhase, number>>,
  stallMs: number
): LongTaskPhase {
  let best: TuiPhase | undefined
  for (const phase of PHASES) {
    if (spent[phase] > 0 && (best === undefined || spent[phase] > spent[best])) best = phase
  }
  return best !== undefined && spent[best] * 2 >= stallMs ? best : "other"
}

let monitorUsers = 0
let monitorTimer: ReturnType<typeof setInterval> | null = null
let lastTick = 0

function clearWindow(): void {
  spentSinceTick.input = 0
  spentSinceTick.render = 0
  spentSinceTick.markdown = 0
  spentSinceTick.diskRead = 0
  spentSinceTick.terminalWrite = 0
}

function sampleStall(): void {
  const now = performance.now()
  const stall = now - lastTick - STALL_TICK_MS
  lastTick = now
  if (stall >= LONG_TASK_MS) {
    longTaskSamples.push(stall)
    longTasksByPhase[attributeStall(spentSinceTick, stall)] += 1
  }
  clearWindow()
}

function startStallMonitor(): () => void {
  monitorUsers += 1
  if (monitorTimer === null) {
    lastTick = performance.now()
    clearWindow()
    monitorTimer = setInterval(sampleStall, STALL_TICK_MS)
    // Diagnostics never keep the process alive.
    monitorTimer.unref?.()
  }
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    monitorUsers -= 1
    if (monitorUsers === 0 && monitorTimer !== null) {
      clearInterval(monitorTimer)
      monitorTimer = null
    }
  }
}

export interface TerminalDiagnostics<T> {
  /** Hand this to Ink (or the frame buffer) in place of the real stream. */
  stdout: T
  /** Stop the event-loop sampler and stop treating this output as live.
   * Idempotent. */
  stop: () => void
}

/**
 * Instrument the terminal the TUI renders to: every write through the returned
 * `stdout` is timed and sized, a frame write echoes the keys waiting for it,
 * and the event-loop sampler runs until `stop`.
 */
export function startTerminalDiagnostics<T extends object>(stdout: T): TerminalDiagnostics<T> {
  instrumentedOutputs += 1
  const stopMonitor = startStallMonitor()
  let stopped = false
  return {
    stdout: timedOutput(stdout),
    stop: () => {
      if (stopped) return
      stopped = true
      instrumentedOutputs -= 1
      stopMonitor()
      if (instrumentedOutputs === 0) pendingKeys.length = 0
    },
  }
}

export function recordRenderer(value: TuiRenderDiagnostics["engine"]): void {
  engine = value
}

/** Ink's own measure of one render (tree to output string), from `onRender`. */
export function recordRenderDuration(durationMs: number): void {
  renderSamples.push(durationMs)
  account("render", durationMs, durationMs)
}

export function recordResizeDuration(durationMs: number): void {
  resizeSamples.push(durationMs)
}

export function recordUnknownPart(): void {
  unknownParts += 1
}

export function recordBlockCacheStats(
  stats: { hitRate: number; hits?: number; misses?: number; size?: number },
  visibleBlocks: number,
  totalBlocks: number
): void {
  cache = { hitRate: stats.hitRate, visible: visibleBlocks, total: totalBlocks }
}

export function snapshotRenderDiagnostics(
  env: Record<string, string | undefined> = process.env
): TuiRenderDiagnostics {
  return {
    engine: engine ?? "virtualized",
    renderDurationMs: renderSamples.summary(),
    resizeDurationMs: resizeSamples.summary(),
    blockCacheHitRate: cache.hitRate,
    visibleBlocks: cache.visible,
    totalBlocks: cache.total,
    unknownParts,
    input: {
      echoMs: echoSamples.summary(),
      queueDepth: queueSamples.summary(),
      handlerMs: phaseSamples.input.summary(),
      unechoed,
      echoTimeoutMs: ECHO_TIMEOUT_MS,
    },
    phases: {
      markdownMs: phaseSamples.markdown.summary(),
      diskReadMs: phaseSamples.diskRead.summary(),
      terminalWriteMs: writeSamples.summary(),
      terminalWriteBytes: writeBytes.summary(),
      terminalDrainMs: drainSamples.summary(),
    },
    longTasks: {
      monitored: monitorTimer !== null,
      thresholdMs: LONG_TASK_MS,
      durationMs: longTaskSamples.summary(),
      byPhase: { ...longTasksByPhase },
    },
    capabilities: {
      graphics: detectGraphics(env),
      hyperlinks: supportsHyperlinks(env),
      tty: Boolean(process.stdout.isTTY),
      color: !isNoColorEnv(env) && env.TERM !== "dumb",
    },
  }
}

/** Forget every sample. A running sampler keeps running from a fresh window. */
export function resetRenderDiagnostics(): void {
  engine = undefined
  unknownParts = 0
  cache = { hitRate: 0, visible: 0, total: 0 }
  for (const ring of [
    renderSamples,
    resizeSamples,
    echoSamples,
    queueSamples,
    phaseSamples.input,
    phaseSamples.markdown,
    phaseSamples.diskRead,
    writeSamples,
    writeBytes,
    drainSamples,
    longTaskSamples,
  ]) {
    ring.clear()
  }
  longTasksByPhase = zeroByPhase()
  pendingKeys.length = 0
  unechoed = 0
  clearWindow()
  if (monitorTimer !== null) lastTick = performance.now()
}
