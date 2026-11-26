// Hot-swappable trace destinations.
//
// The NodeSDK is started once per process and keeps one `SwitchableSpanProcessor`
// for its whole life. Each telemetry config the host sends becomes a fresh
// `DestinationSet` (one batch processor per destination); `replace` swaps it in
// without touching the SDK, so a settings change never restarts the sidecar or
// interrupts a running turn.
//
// What a swap promises:
// - spans already queued for the old destinations are DISCARDED, not flushed:
//   every remote exporter sits behind a `DiscardableSpanExporter` gate that the
//   swap closes before shutting the old processors down, and closing the gate
//   also cancels the exporter's request on the wire and its pending retries
//   (`onDiscard`), so nothing reaches the old destination after the swap;
// - a span is only ever delivered to the set that saw it start, so a span that
//   began before the user switched collectors never reaches the new one, and a
//   span that began while telemetry was off is never exported at all.

import type { Context } from "@opentelemetry/api"
import type { ReadableSpan, Span, SpanExporter, SpanProcessor } from "@opentelemetry/sdk-trace-base"

type ExportCallback = Parameters<SpanExporter["export"]>[1]

/** OTel `ExportResultCode.SUCCESS`; inlined so this module stays import-free at runtime. */
const EXPORT_SUCCESS = 0

/**
 * Wraps a remote exporter so a swap can stop it from sending anything more.
 * After `discard()`, batches handed over by the processor (including the final
 * flush its `shutdown()` performs) are acknowledged and dropped, and
 * `onDiscard` cancels what the exporter itself still has in flight or waiting
 * to be retried.
 */
export class DiscardableSpanExporter implements SpanExporter {
  readonly delegate: SpanExporter
  private readonly onDiscard: (() => void) | undefined
  private discarded = false
  private dropped = 0

  constructor(delegate: SpanExporter, onDiscard?: () => void) {
    this.delegate = delegate
    this.onDiscard = onDiscard
  }

  discard(): void {
    if (this.discarded) return
    this.discarded = true
    try {
      this.onDiscard?.()
    } catch {
      // Cancelling is best-effort; the gate already refuses every new batch.
    }
  }

  /** Spans refused after `discard()`; tests read it, the host never does. */
  get droppedSpans(): number {
    return this.dropped
  }

  export(spans: ReadableSpan[], resultCallback: ExportCallback): void {
    if (this.discarded) {
      this.dropped += spans.length
      resultCallback({ code: EXPORT_SUCCESS })
      return
    }
    this.delegate.export(spans, resultCallback)
  }

  shutdown(): Promise<void> {
    return this.delegate.shutdown()
  }

  forceFlush(): Promise<void> {
    if (this.discarded) return Promise.resolve()
    return typeof this.delegate.forceFlush === "function"
      ? this.delegate.forceFlush()
      : Promise.resolve()
  }
}

/** The processors built for one telemetry config, and the gates in front of their exporters. */
export class DestinationSet {
  readonly names: readonly string[]
  private readonly processors: readonly SpanProcessor[]
  private readonly gates: readonly DiscardableSpanExporter[]

  constructor(
    names: readonly string[],
    processors: readonly SpanProcessor[],
    gates: readonly DiscardableSpanExporter[]
  ) {
    this.names = names
    this.processors = processors
    this.gates = gates
  }

  onStart(span: Span, parentContext: Context): void {
    for (const processor of this.processors) processor.onStart(span, parentContext)
  }

  onEnd(span: ReadableSpan): void {
    for (const processor of this.processors) processor.onEnd(span)
  }

  /** Close every gate: nothing queued so far will be sent. */
  discard(): void {
    for (const gate of this.gates) gate.discard()
  }

  forceFlush(): Promise<void> {
    return Promise.all(this.processors.map((processor) => processor.forceFlush())).then(() => {})
  }

  shutdown(): Promise<void> {
    return Promise.all(this.processors.map((processor) => processor.shutdown())).then(() => {})
  }
}

/** The SDK's long-lived span processor; delegates to whichever `DestinationSet` is current. */
export class SwitchableSpanProcessor implements SpanProcessor {
  private current: DestinationSet | null = null
  /** The set each live span started under; a span is delivered only there. */
  private readonly owners = new WeakMap<object, DestinationSet>()

  get destinations(): readonly string[] {
    return this.current?.names ?? []
  }

  /**
   * Swap in `next` (or nothing). The previous set's queued spans are
   * discarded and its processors shut down in the background; their in-flight
   * HTTP request, if any, is the only thing that can still complete.
   */
  replace(next: DestinationSet | null): void {
    const previous = this.current
    this.current = next
    if (!previous) return
    previous.discard()
    void previous.shutdown().catch(() => {})
  }

  onStart(span: Span, parentContext: Context): void {
    const current = this.current
    if (!current) return
    this.owners.set(span, current)
    current.onStart(span, parentContext)
  }

  onEnd(span: ReadableSpan): void {
    const owner = this.owners.get(span)
    if (!owner) return
    this.owners.delete(span)
    // Started under a set that has since been replaced: its data stays with it.
    if (owner !== this.current) return
    owner.onEnd(span)
  }

  forceFlush(): Promise<void> {
    return this.current ? this.current.forceFlush() : Promise.resolve()
  }

  /** Process exit: the current destinations deliver what they still hold (their shutdown flushes). */
  shutdown(): Promise<void> {
    const current = this.current
    this.current = null
    return current ? current.shutdown() : Promise.resolve()
  }
}
