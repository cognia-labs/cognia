// Sidecar OpenTelemetry, configured at runtime by the host's process-level
// `{ type: "telemetry", config }` message (see ./config.ts).
//
// With no destination configured it stays completely silent: no SDK, no AI SDK
// integration, no spans. The first config that names a destination starts the
// NodeSDK once; every later config swaps the destinations behind its one
// `SwitchableSpanProcessor` (./destinations.ts) without restarting anything.
// Spans that do leave the process go through the privacy filters in
// ./privacy.ts (OTLP, PostHog) or ./langfuse.ts (Langfuse, with the user's
// content consent), and are sent by ./otlp-exporter.ts, which a swap can stop
// mid-request and which reports refused or undelivered spans to the host.

import { trace } from "@opentelemetry/api"
import type { SpanExporter, SpanProcessor } from "@opentelemetry/sdk-trace-base"
import type { NodeSDK } from "@opentelemetry/sdk-node"

import {
  SILENT_TELEMETRY,
  hasTelemetryDestination,
  sameTelemetryConfig,
  type TelemetryConfig,
} from "./config.ts"
import { CogniaCorrelationSpanProcessor } from "./correlation.ts"
import { DestinationSet, DiscardableSpanExporter, SwitchableSpanProcessor } from "./destinations.ts"
import type { DeliveryIssue } from "./otlp-exporter.ts"
import { PrivacyFilteringSpanExporter } from "./privacy.ts"
import { telemetrySession } from "./state.ts"

export { aiSdkTelemetry, parentContext, withTraceparent } from "./trace.ts"
export { traceAsyncIterable } from "./local-spans.ts"
export { parseTelemetryConfig, type TelemetryConfig } from "./config.ts"

/** A configured destination that could not be started, and why. */
export interface UnavailableDestination {
  destination: string
  error: string
}

/** What the sidecar reports back in `telemetry_applied`. */
export interface TelemetryApplied {
  active: boolean
  destinations: string[]
  /** Configured but not started (a dependency failed to load); the rest still apply. */
  unavailable?: UnavailableDestination[]
}

/** What `shutdownTelemetry` could deliver on the way out. */
export interface TelemetryShutdown {
  ok: boolean
  /** Why the final flush did not complete; it never throws. */
  error?: string
}

/** Where delivery problems are reported; the host points it at its `log` frame. */
type TelemetryDiagnostics = (message: string) => void

let diagnostics: TelemetryDiagnostics | null = null

/** Route delivery problems (refused spans, failed exports) to the host. */
export function setTelemetryDiagnostics(sink: TelemetryDiagnostics | null): void {
  diagnostics = sink
}

/**
 * At most one message per destination and kind in this window: the first
 * problem is reported at once, later ones are summed and reported when the
 * window closes, so a collector that refuses every batch cannot flood the log.
 */
export const DELIVERY_REPORT_INTERVAL_MS = 60_000

interface ReportWindow {
  spans: number
  reports: number
  detail: string
  timer: ReturnType<typeof setTimeout>
}

const reportWindows = new Map<string, ReportWindow>()

function emitDiagnostic(message: string): void {
  try {
    diagnostics?.(message)
  } catch {
    // A diagnostics sink must never break delivery.
  }
}

function describeIssue(
  destination: string,
  kind: DeliveryIssue["kind"],
  spans: number,
  detail: string,
  reports = 1
): string {
  const verb = kind === "rejected" ? "refused" : "failed to deliver"
  const across = reports > 1 ? ` across ${reports} exports` : ""
  return `telemetry: ${destination} ${verb} ${spans} span(s)${across}: ${detail}`
}

function openReportWindow(key: string, issue: DeliveryIssue): void {
  const timer = setTimeout(() => {
    const window = reportWindows.get(key)
    reportWindows.delete(key)
    if (!window || window.reports === 0) return
    emitDiagnostic(
      describeIssue(issue.destination, issue.kind, window.spans, window.detail, window.reports)
    )
    openReportWindow(key, issue)
  }, DELIVERY_REPORT_INTERVAL_MS)
  timer.unref?.()
  reportWindows.set(key, { spans: 0, reports: 0, detail: issue.detail, timer })
}

function reportDeliveryIssue(issue: DeliveryIssue): void {
  const key = `${issue.destination}|${issue.kind}`
  const window = reportWindows.get(key)
  if (window) {
    window.spans += issue.spans
    window.reports += 1
    window.detail = issue.detail
    return
  }
  emitDiagnostic(describeIssue(issue.destination, issue.kind, issue.spans, issue.detail))
  openReportWindow(key, issue)
}

/**
 * AI SDK 7 moved OpenTelemetry span collection out of the `ai` package: it no
 * longer emits spans just because a call passes telemetry options. The
 * integration is registered once, PROCESS-WIDE, from Langfuse's official
 * AI SDK 7 integration.
 *
 * Registration is deliberately tied to the SDK being live: v7 telemetry is
 * opt-OUT once an integration exists, so registering before any destination
 * was configured would start producing spans in a process that has nowhere to
 * send them. Once registered it stays: a later "off" swaps the destinations
 * out, and spans that start while none is live are never delivered
 * (`SwitchableSpanProcessor` only delivers to the set a span started under).
 *
 * `ai` and `@langfuse/vercel-ai-sdk` are loaded LAZILY, and the Langfuse
 * integration is a sidecar-only dependency (it is not in the root manifest, and
 * it pulls in ESM-only `@ai-sdk/otel`). A static import would make this module
 * unloadable anywhere but the sidecar process, and would put both on the cold
 * start of every rail that imports the AI SDK adapter. A failed load therefore
 * means "not the sidecar process", where collecting AI SDK spans would be
 * meaningless anyway: swallow it and leave the integration unregistered.
 */
let aiTelemetryRegistered = false

async function registerAiSdkTelemetry(): Promise<void> {
  if (aiTelemetryRegistered) return
  // Set before awaiting so two calls in the same tick can't both register —
  // `registerTelemetry` appends to a process-global list and a duplicate would
  // double every span.
  aiTelemetryRegistered = true
  try {
    const [{ registerTelemetry }, { LangfuseVercelAiSdkIntegration }] = await Promise.all([
      import("ai"),
      import("@langfuse/vercel-ai-sdk"),
    ])
    registerTelemetry(
      new LangfuseVercelAiSdkIntegration({
        tracer: trace.getTracer("cognia.sidecar.ai-sdk"),
      })
    )
  } catch {
    // Not the sidecar process (or the packages are absent) — allow a later
    // start to try again rather than latching the failure.
    aiTelemetryRegistered = false
  }
}

/** The process's one span processor; lives as long as the SDK. */
const switchable = new SwitchableSpanProcessor()
let sdk: NodeSDK | null = null
let current: TelemetryConfig = SILENT_TELEMETRY
/**
 * Destinations `current` named that did not start. Non-empty means `current`
 * is not fully applied, so sending the same config again retries them.
 */
let currentUnavailable: UnavailableDestination[] = []
/** Bumped by `shutdownTelemetry`; a config queued before it is not applied. */
let generation = 0
/** Configs are applied one at a time, in arrival order. */
let queue: Promise<unknown> = Promise.resolve()
/** Configs received and not yet applied. */
let configuring = 0

/**
 * Apply a telemetry config. Serialized, so a quick on/off/on from the host
 * lands in order. An unchanged config is a no-op (exporters keep their queue);
 * a changed one discards what the previous destinations still held.
 */
export function configureTelemetry(config: TelemetryConfig): Promise<TelemetryApplied> {
  const queuedIn = generation
  configuring += 1
  const next = queue
    .then(() => applyTelemetry(config, queuedIn))
    .finally(() => {
      configuring -= 1
    })
  queue = next.catch(() => {})
  return next
}

/**
 * Settles once every config received so far has been applied, or null when
 * none is pending. The host waits on it before starting a turn, so a turn sent
 * right after a telemetry message is traced under that message's destinations
 * instead of running before the SDK exists. It never rejects.
 */
export function pendingTelemetryConfig(): Promise<void> | null {
  if (configuring === 0) return null
  return queue.then(
    () => {},
    () => {}
  )
}

async function applyTelemetry(
  config: TelemetryConfig,
  queuedIn: number
): Promise<TelemetryApplied> {
  const superseded = () => queuedIn !== generation
  if (superseded()) return { active: false, destinations: [] }
  if (sameTelemetryConfig(config, current) && currentUnavailable.length === 0) return applied()
  if (!hasTelemetryDestination(config)) {
    switchable.replace(null)
    current = config
    currentUnavailable = []
    resetSession()
    return applied()
  }
  await ensureSdk(config)
  const { destinations, unavailable } = await buildDestinations(config)
  if (superseded()) {
    destinations.discard()
    void destinations.shutdown().catch(() => {})
    return { active: false, destinations: [] }
  }
  current = config
  currentUnavailable = unavailable
  if (destinations.names.length === 0) {
    // Every destination this config names failed to start: nothing is live.
    switchable.replace(null)
    resetSession()
    return applied()
  }
  // Session state first: spans started after the swap read it in `onStart`.
  telemetrySession.installationId = config.installationId
  telemetrySession.consent = config.langfuse?.consent ?? { model: false, tool: false }
  telemetrySession.otlp = config.otlp
  telemetrySession.environment = config.environment
  switchable.replace(destinations)
  telemetrySession.active = true
  return applied()
}

function applied(): TelemetryApplied {
  return {
    active: telemetrySession.active,
    destinations: [...switchable.destinations],
    ...(currentUnavailable.length > 0
      ? { unavailable: currentUnavailable.map((item) => ({ ...item })) }
      : {}),
  }
}

function resetSession(): void {
  telemetrySession.active = false
  telemetrySession.installationId = ""
  telemetrySession.consent = { model: false, tool: false }
  telemetrySession.otlp = null
  telemetrySession.environment = ""
}

/**
 * Start the SDK the first time a destination is configured. These CJS
 * constructors pull in the exporter/metrics graph, which a host that never
 * configures telemetry must not pay for.
 */
async function ensureSdk(config: TelemetryConfig): Promise<void> {
  if (sdk) return
  const { NodeSDK } = await import("@opentelemetry/sdk-node")
  const instance = new NodeSDK({
    serviceName: config.serviceName,
    spanProcessors: [new CogniaCorrelationSpanProcessor(), switchable],
  })
  instance.start()
  sdk = instance
  await registerAiSdkTelemetry()
}

async function buildDestinations(
  config: TelemetryConfig
): Promise<{ destinations: DestinationSet; unavailable: UnavailableDestination[] }> {
  const [{ BatchSpanProcessor }, { OtlpJsonSpanExporter }] = await Promise.all([
    import("@opentelemetry/sdk-trace-base"),
    import("./otlp-exporter.ts"),
  ])
  const names: string[] = []
  const processors: SpanProcessor[] = []
  const gates: DiscardableSpanExporter[] = []
  const unavailable: UnavailableDestination[] = []
  const gate = (exporter: SpanExporter, onDiscard?: () => void): SpanExporter => {
    const gated = new DiscardableSpanExporter(exporter, onDiscard)
    gates.push(gated)
    return gated
  }
  const onIssue = (issue: DeliveryIssue) => reportDeliveryIssue(issue)
  // The resource is fixed when the SDK starts; these destinations stamp the
  // service and environment the user configures now.
  const resource = {
    "service.name": config.serviceName,
    ...(config.environment ? { "deployment.environment.name": config.environment } : {}),
  }
  if (config.otlp) {
    const exporter = new OtlpJsonSpanExporter({
      destination: "otlp",
      url: config.otlp.endpoint,
      headers: config.otlp.headers,
      onIssue,
    })
    processors.push(
      new BatchSpanProcessor(
        gate(new PrivacyFilteringSpanExporter(exporter, resource), () => exporter.abort()),
        { maxExportBatchSize: 16 }
      )
    )
    names.push("otlp")
  }
  if (config.posthog.length > 0) {
    const { AiSpanFilteringExporter, createPostHogExporter } = await import("./posthog.ts")
    for (const destination of config.posthog) {
      const exporter = createPostHogExporter(destination, { onIssue })
      processors.push(
        new BatchSpanProcessor(
          gate(
            new PrivacyFilteringSpanExporter(new AiSpanFilteringExporter(exporter), resource),
            () => exporter.abort()
          ),
          { maxExportBatchSize: 16 }
        )
      )
      names.push(`posthog:${destination.id}`)
    }
  }
  if (config.langfuse) {
    try {
      const { createLangfuseSpanProcessor } = await import("./langfuse.ts")
      processors.push(await createLangfuseSpanProcessor(config.langfuse, gate, { onIssue }))
      names.push("langfuse")
    } catch (error) {
      unavailable.push({ destination: "langfuse", error: describeError(error) })
    }
  }
  return { destinations: new DestinationSet(names, processors, gates), unavailable }
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.slice(0, 200)
}

/** The longest process exit waits for telemetry: pending configs and the final flush. */
export const SHUTDOWN_FLUSH_TIMEOUT_MS = 5_000

/**
 * Flush and stop on process exit, and forget the session. Unlike a config
 * swap this delivers what is queued: the user's consent still stands.
 *
 * It takes its turn in the config queue, so a config sent before it is
 * applied first and one sent after it starts a fresh SDK only once this one
 * has stopped. Bounded and never rejects: an unreachable or refusing
 * collector must not keep the process alive or turn its exit into a crash.
 */
export function shutdownTelemetry(
  timeoutMs = SHUTDOWN_FLUSH_TIMEOUT_MS
): Promise<TelemetryShutdown> {
  generation += 1
  const next = queue.then(stopTelemetry, stopTelemetry)
  queue = next
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<TelemetryShutdown>((resolve) => {
    timer = setTimeout(
      () => resolve({ ok: false, error: `telemetry shutdown exceeded ${timeoutMs}ms` }),
      timeoutMs
    )
    timer.unref?.()
  })
  return Promise.race([next, timedOut]).finally(() => clearTimeout(timer))
}

async function stopTelemetry(): Promise<TelemetryShutdown> {
  resetSession()
  current = SILENT_TELEMETRY
  currentUnavailable = []
  const running = sdk
  sdk = null
  try {
    if (running) await running.shutdown()
    else await switchable.shutdown()
    return { ok: true }
  } catch (error) {
    return { ok: false, error: describeError(error) }
  }
}
