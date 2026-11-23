// Sidecar OpenTelemetry, configured at runtime by the host's process-level
// `{ type: "telemetry", config }` message (see ./config.ts).
//
// With no destination configured it stays completely silent: no SDK, no AI SDK
// integration, no spans. The first config that names a destination starts the
// NodeSDK once; every later config swaps the destinations behind its one
// `SwitchableSpanProcessor` (./destinations.ts) without restarting anything.
// Spans that do leave the process go through the privacy filters in
// ./privacy.ts (OTLP, PostHog) or ./langfuse.ts (Langfuse, with the user's
// content consent).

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
import { LazyLangfuseSpanProcessor } from "./langfuse.ts"
import { PrivacyFilteringSpanExporter } from "./privacy.ts"
import { telemetrySession } from "./state.ts"

export { aiSdkTelemetry, parentContext, withTraceparent } from "./trace.ts"
export { traceAsyncIterable } from "./local-spans.ts"
export { parseTelemetryConfig, type TelemetryConfig } from "./config.ts"

/** What the sidecar reports back in `telemetry_applied`. */
export interface TelemetryApplied {
  active: boolean
  destinations: string[]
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
/** Bumped by `shutdownTelemetry`; a config queued before it is not applied. */
let generation = 0
/** Configs are applied one at a time, in arrival order. */
let queue: Promise<unknown> = Promise.resolve()

/**
 * Apply a telemetry config. Serialized, so a quick on/off/on from the host
 * lands in order. An unchanged config is a no-op (exporters keep their queue);
 * a changed one discards what the previous destinations still held.
 */
export function configureTelemetry(config: TelemetryConfig): Promise<TelemetryApplied> {
  const queuedIn = generation
  const next = queue.then(() => applyTelemetry(config, queuedIn))
  queue = next.catch(() => {})
  return next
}

async function applyTelemetry(
  config: TelemetryConfig,
  queuedIn: number
): Promise<TelemetryApplied> {
  const superseded = () => queuedIn !== generation
  if (superseded()) return { active: false, destinations: [] }
  if (sameTelemetryConfig(config, current)) return applied()
  if (!hasTelemetryDestination(config)) {
    switchable.replace(null)
    current = config
    resetSession()
    return applied()
  }
  await ensureSdk(config)
  const destinations = await buildDestinations(config)
  if (superseded()) {
    void destinations.shutdown().catch(() => {})
    return { active: false, destinations: [] }
  }
  // Session state first: spans started after the swap read it in `onStart`.
  telemetrySession.installationId = config.installationId
  telemetrySession.consent = config.langfuse?.consent ?? { model: false, tool: false }
  telemetrySession.otlp = config.otlp
  telemetrySession.environment = config.environment
  switchable.replace(destinations)
  telemetrySession.active = true
  current = config
  return applied()
}

function applied(): TelemetryApplied {
  return { active: telemetrySession.active, destinations: [...switchable.destinations] }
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

async function buildDestinations(config: TelemetryConfig): Promise<DestinationSet> {
  const { BatchSpanProcessor } = await import("@opentelemetry/sdk-trace-base")
  const names: string[] = []
  const processors: SpanProcessor[] = []
  const gates: DiscardableSpanExporter[] = []
  const gate = (exporter: SpanExporter): SpanExporter => {
    const gated = new DiscardableSpanExporter(exporter)
    gates.push(gated)
    return gated
  }
  // The resource is fixed when the SDK starts; these destinations stamp the
  // service and environment the user configures now.
  const resource = {
    "service.name": config.serviceName,
    ...(config.environment ? { "deployment.environment.name": config.environment } : {}),
  }
  if (config.otlp) {
    const { OTLPTraceExporter } = await import("@opentelemetry/exporter-trace-otlp-http")
    processors.push(
      new BatchSpanProcessor(
        gate(
          new PrivacyFilteringSpanExporter(
            new OTLPTraceExporter({ url: config.otlp.endpoint, headers: config.otlp.headers }),
            resource
          )
        ),
        { maxExportBatchSize: 16 }
      )
    )
    names.push("otlp")
  }
  if (config.posthog.length > 0) {
    const { PostHogTraceExporter } = await import("@posthog/ai/otel")
    for (const destination of config.posthog) {
      processors.push(
        new BatchSpanProcessor(
          gate(
            new PrivacyFilteringSpanExporter(
              new PostHogTraceExporter({
                projectToken: destination.projectToken,
                host: destination.host,
              }),
              resource
            )
          ),
          { maxExportBatchSize: 16 }
        )
      )
      names.push(`posthog:${destination.id}`)
    }
  }
  if (config.langfuse) {
    processors.push(new LazyLangfuseSpanProcessor(config.langfuse, gate))
    names.push("langfuse")
  }
  return new DestinationSet(names, processors, gates)
}

/**
 * Flush and stop on process exit, and forget the session. Unlike a config
 * swap this delivers what is queued: the user's consent still stands.
 */
export async function shutdownTelemetry(): Promise<void> {
  generation += 1
  await queue
  resetSession()
  current = SILENT_TELEMETRY
  const running = sdk
  sdk = null
  if (running) await running.shutdown()
  else await switchable.shutdown()
}
