import assert from "node:assert/strict"
import test from "node:test"
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base"

import { SILENT_TELEMETRY, parseTelemetryConfig, type TelemetryConfig } from "./config.ts"
import { configureTelemetry } from "./index.ts"
import {
  createLangfuseExporter,
  sanitizeLangfuseReadableSpan,
  sanitizeLangfuseValue,
} from "./langfuse.ts"

/** A partial span literal standing in for the SDK's ReadableSpan. */
const span = (value: object): ReadableSpan => value as unknown as ReadableSpan

function langfuse(captureModelContent: boolean, captureToolContent: boolean): TelemetryConfig {
  const parsed = parseTelemetryConfig({
    langfuse: {
      publicKey: "pk-test",
      secretKey: "sk-test",
      baseUrl: "https://langfuse.example",
      captureModelContent,
      captureToolContent,
    },
  })
  assert.equal(parsed.ok, true)
  return (parsed as { config: TelemetryConfig }).config
}

test("Langfuse model and tool message consent remain independent", async () => {
  const messages = JSON.stringify([
    { role: "user", content: [{ type: "text", text: "hello model" }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "model reply" },
        { type: "tool-call", toolName: "lookup", arguments: { query: "tool query" } },
      ],
    },
  ])
  assert.equal((await configureTelemetry(langfuse(true, false))).active, true)
  const modelOnly = sanitizeLangfuseReadableSpan(
    span({
      name: "llm.generate",
      attributes: {
        "langfuse.observation.type": "generation",
        "gen_ai.system_instructions": "model system",
        "gen_ai.input.messages": messages,
      },
    })
  )
  const modelMessages = String(modelOnly?.attributes["gen_ai.input.messages"])
  assert.match(modelMessages, /hello model/)
  assert.doesNotMatch(modelMessages, /tool query|tool-call|toolName/)
  assert.equal(modelOnly?.attributes["gen_ai.system_instructions"], "model system")
  await configureTelemetry(SILENT_TELEMETRY)

  assert.equal((await configureTelemetry(langfuse(false, true))).active, true)
  const toolOnly = sanitizeLangfuseReadableSpan(
    span({
      name: "llm.generate",
      attributes: {
        "langfuse.observation.type": "generation",
        "gen_ai.system_instructions": "model system",
        "gen_ai.input.messages": messages,
      },
    })
  )
  const toolMessages = String(toolOnly?.attributes["gen_ai.input.messages"])
  assert.doesNotMatch(toolMessages, /hello model|model reply|model system/)
  assert.match(toolMessages, /tool query|tool-call/)
  assert.equal(toolOnly?.attributes["gen_ai.system_instructions"], undefined)
  await configureTelemetry(SILENT_TELEMETRY)
})

test("sanitizeLangfuseValue drops PII-bearing strings and keys and bounds the rest", () => {
  assert.equal(sanitizeLangfuseValue("reach me at jane.doe@example.com"), undefined)
  assert.equal(sanitizeLangfuseValue("x".repeat(600)), "x".repeat(512))
  assert.equal(sanitizeLangfuseValue(Number.NaN), undefined)
  assert.deepEqual(sanitizeLangfuseValue({ "jane.doe@example.com": 1, safe: [true, "ok"] }), {
    safe: [true, "ok"],
  })
})

test("the Langfuse exporter posts to the public OTLP endpoint with Basic auth and SDK identity", async () => {
  const { createServer } = await import("node:http")
  const { BasicTracerProvider, SimpleSpanProcessor } = await import("@opentelemetry/sdk-trace-base")
  const requests: { url?: string; headers: Record<string, unknown> }[] = []
  const server = createServer((request, response) => {
    requests.push({ url: request.url, headers: request.headers })
    request.resume()
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" })
      response.end("{}")
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as import("node:net").AddressInfo
  try {
    const exporter = await createLangfuseExporter({
      publicKey: "pk-test",
      secretKey: "sk-test",
      baseUrl: `http://127.0.0.1:${port}`,
    })
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    })
    provider.getTracer("langfuse-exporter-test").startSpan("llm.generate").end()
    await provider.forceFlush()
    await provider.shutdown()

    assert.equal(requests.length, 1)
    assert.equal(requests[0]?.url, "/api/public/otel/v1/traces")
    assert.equal(
      requests[0]?.headers.authorization,
      `Basic ${Buffer.from("pk-test:sk-test").toString("base64")}`
    )
    assert.equal(requests[0]?.headers["x-langfuse-sdk-name"], "javascript")
    assert.equal(requests[0]?.headers["x-langfuse-public-key"], "pk-test")
    assert.ok(requests[0]?.headers["x-langfuse-sdk-version"])
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
