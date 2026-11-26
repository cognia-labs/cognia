import assert from "node:assert/strict"
import test from "node:test"
import { createServer, type IncomingHttpHeaders } from "node:http"
import type { AddressInfo } from "node:net"
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base"
import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base"

import {
  AiSpanFilteringExporter,
  createPostHogExporter,
  isAiSpan,
  postHogAiEndpoint,
} from "./posthog.ts"

const span = (value: object): ReadableSpan => value as unknown as ReadableSpan

test("an AI span is recognised by its name or an attribute key, as PostHog does", () => {
  assert.equal(isAiSpan(span({ name: "ai.streamText", attributes: {} })), true)
  assert.equal(
    isAiSpan(span({ name: "invoke", attributes: { "gen_ai.operation.name": "chat" } })),
    true
  )
  assert.equal(isAiSpan(span({ name: "llm.generate", attributes: {} })), true)
  assert.equal(isAiSpan(span({ name: "traceloop.workflow", attributes: {} })), true)
  assert.equal(
    isAiSpan(span({ name: "http.request", attributes: { "http.method": "GET" } })),
    false
  )
})

test("only AI spans reach the delegate; a batch without one sends nothing", () => {
  const seen: string[][] = []
  const delegate: SpanExporter = {
    export: (spans, callback) => {
      seen.push(spans.map((item) => item.name))
      callback({ code: 0 })
    },
    shutdown: async () => {},
  }
  const filter = new AiSpanFilteringExporter(delegate)
  const results: number[] = []
  filter.export([span({ name: "fs.read", attributes: {} })], (result) => results.push(result.code))
  filter.export(
    [span({ name: "fs.read", attributes: {} }), span({ name: "ai.generateText", attributes: {} })],
    (result) => results.push(result.code)
  )
  assert.deepEqual(seen, [["ai.generateText"]])
  assert.deepEqual(results, [0, 0])
})

test("the PostHog exporter posts to the AI OTLP intake with the project token", async () => {
  assert.equal(
    postHogAiEndpoint("https://us.i.posthog.com/"),
    "https://us.i.posthog.com/i/v0/ai/otel"
  )
  const requests: { url?: string; headers: IncomingHttpHeaders }[] = []
  const server = createServer((request, response) => {
    requests.push({ url: request.url, headers: request.headers })
    request.resume()
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" })
      response.end("{}")
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  try {
    const exporter = createPostHogExporter({
      id: "byo",
      host: `http://127.0.0.1:${port}`,
      projectToken: "phc_test",
    })
    assert.equal(exporter.destination, "posthog:byo")
    const ended: ReadableSpan[] = []
    const provider = new BasicTracerProvider({
      spanProcessors: [
        {
          onStart() {},
          onEnd: (item: ReadableSpan) => void ended.push(item),
          forceFlush: async () => {},
          shutdown: async () => {},
        },
      ],
    })
    provider.getTracer("posthog-test").startSpan("ai.generateText").end()
    const result = await new Promise<{ code: number }>((resolve) => exporter.export(ended, resolve))
    assert.equal(result.code, 0)
    assert.equal(requests.length, 1)
    assert.equal(requests[0]?.url, "/i/v0/ai/otel")
    assert.equal(requests[0]?.headers.authorization, "Bearer phc_test")
    assert.equal(requests[0]?.headers["content-type"], "application/json")
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
