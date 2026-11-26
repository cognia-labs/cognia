import assert from "node:assert/strict"
import test from "node:test"
import type { Context } from "@opentelemetry/api"
import type { ReadableSpan, Span, SpanExporter, SpanProcessor } from "@opentelemetry/sdk-trace-base"

import { DestinationSet, DiscardableSpanExporter, SwitchableSpanProcessor } from "./destinations.ts"

type ExportCallback = Parameters<SpanExporter["export"]>[1]

class RecordingExporter implements SpanExporter {
  readonly exported: ReadableSpan[] = []
  shutdowns = 0
  export(spans: ReadableSpan[], callback: ExportCallback): void {
    this.exported.push(...spans)
    callback({ code: 0 })
  }
  shutdown(): Promise<void> {
    this.shutdowns += 1
    return Promise.resolve()
  }
}

/** Queues ended spans until flushed, like a batch processor; its shutdown flushes. */
class QueueingProcessor implements SpanProcessor {
  readonly started: Span[] = []
  private queued: ReadableSpan[] = []
  private readonly exporter: SpanExporter
  constructor(exporter: SpanExporter) {
    this.exporter = exporter
  }
  onStart(span: Span, _context: Context): void {
    this.started.push(span)
  }
  onEnd(span: ReadableSpan): void {
    this.queued.push(span)
  }
  forceFlush(): Promise<void> {
    const batch = this.queued
    this.queued = []
    return new Promise((resolve) => this.exporter.export(batch, () => resolve()))
  }
  async shutdown(): Promise<void> {
    await this.forceFlush()
    await this.exporter.shutdown()
  }
}

function destination(name: string) {
  const exporter = new RecordingExporter()
  const gate = new DiscardableSpanExporter(exporter)
  const processor = new QueueingProcessor(gate)
  return { exporter, gate, processor, set: new DestinationSet([name], [processor], [gate]) }
}

const fakeSpan = (name: string) => ({ name }) as unknown as Span
const context = {} as Context

function run(switchable: SwitchableSpanProcessor, name: string): Span {
  const span = fakeSpan(name)
  switchable.onStart(span, context)
  switchable.onEnd(span as unknown as ReadableSpan)
  return span
}

test("delivers to the current destinations and reports their names", async () => {
  const switchable = new SwitchableSpanProcessor()
  const a = destination("otlp")
  switchable.replace(a.set)
  assert.deepEqual(switchable.destinations, ["otlp"])
  run(switchable, "one")
  await switchable.forceFlush()
  assert.deepEqual(
    a.exporter.exported.map((span) => span.name),
    ["one"]
  )
})

test("turning telemetry off sends nothing that was still queued", async () => {
  const switchable = new SwitchableSpanProcessor()
  const a = destination("otlp")
  switchable.replace(a.set)
  run(switchable, "queued-before-off")

  switchable.replace(null)
  await new Promise((resolve) => setImmediate(resolve))
  run(switchable, "after-off")

  // The old processor's shutdown flushed through the closed gate.
  assert.equal(a.exporter.exported.length, 0)
  assert.equal(a.gate.droppedSpans, 1)
  assert.equal(a.exporter.shutdowns, 1)
  assert.deepEqual(switchable.destinations, [])
})

test("switching destinations never delivers the old queue to the new one", async () => {
  const switchable = new SwitchableSpanProcessor()
  const a = destination("otlp")
  const b = destination("otlp")
  switchable.replace(a.set)
  run(switchable, "for-a")

  switchable.replace(b.set)
  run(switchable, "for-b")
  await switchable.forceFlush()
  await new Promise((resolve) => setImmediate(resolve))

  assert.deepEqual(a.exporter.exported, [])
  assert.deepEqual(
    b.exporter.exported.map((span) => span.name),
    ["for-b"]
  )
})

test("a span that started under the old destination ends with it, not with the new one", async () => {
  const switchable = new SwitchableSpanProcessor()
  const a = destination("otlp")
  const b = destination("otlp")
  switchable.replace(a.set)
  const longRunning = fakeSpan("started-before-switch")
  switchable.onStart(longRunning, context)

  switchable.replace(b.set)
  switchable.onEnd(longRunning as unknown as ReadableSpan)
  await switchable.forceFlush()

  assert.deepEqual(b.processor.started, [])
  assert.deepEqual(b.exporter.exported, [])
})

test("a span that started while telemetry was off is never exported", async () => {
  const switchable = new SwitchableSpanProcessor()
  const quiet = fakeSpan("started-while-off")
  switchable.onStart(quiet, context)
  const a = destination("otlp")
  switchable.replace(a.set)
  switchable.onEnd(quiet as unknown as ReadableSpan)
  await switchable.forceFlush()
  assert.deepEqual(a.exporter.exported, [])
})

test("process shutdown still delivers what the current destinations hold", async () => {
  const switchable = new SwitchableSpanProcessor()
  const a = destination("otlp")
  switchable.replace(a.set)
  run(switchable, "at-exit")
  await switchable.shutdown()
  assert.deepEqual(
    a.exporter.exported.map((span) => span.name),
    ["at-exit"]
  )
  assert.deepEqual(switchable.destinations, [])
})

test("a discarded gate acknowledges batches and skips the delegate's flush", async () => {
  let flushes = 0
  const exporter = new RecordingExporter()
  const flushing: SpanExporter = {
    export: (spans, callback) => exporter.export(spans, callback),
    shutdown: () => exporter.shutdown(),
    forceFlush: async () => {
      flushes += 1
    },
  }
  const gate = new DiscardableSpanExporter(flushing)
  await gate.forceFlush()
  gate.discard()
  let result: unknown
  gate.export([fakeSpan("late") as unknown as ReadableSpan], (value) => {
    result = value
  })
  await gate.forceFlush()
  assert.deepEqual(result, { code: 0 })
  assert.equal(flushes, 1)
  assert.deepEqual(exporter.exported, [])
})

test("discarding a gate cancels its exporter's in-flight work exactly once", () => {
  let cancelled = 0
  const gate = new DiscardableSpanExporter(new RecordingExporter(), () => {
    cancelled += 1
  })
  gate.discard()
  gate.discard()
  assert.equal(cancelled, 1)
})

test("a swap cancels the replaced destinations' exporters", () => {
  let cancelled = 0
  const exporter = new RecordingExporter()
  const gate = new DiscardableSpanExporter(exporter, () => {
    cancelled += 1
  })
  const switchable = new SwitchableSpanProcessor()
  switchable.replace(new DestinationSet(["otlp"], [new QueueingProcessor(gate)], [gate]))
  switchable.replace(null)
  assert.equal(cancelled, 1)
})
