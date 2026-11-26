import assert from "node:assert/strict"
import test from "node:test"

import {
  SILENT_TELEMETRY,
  hasTelemetryDestination,
  parseTelemetryConfig,
  sameTelemetryConfig,
} from "./config.ts"

function parsed(value: unknown) {
  const result = parseTelemetryConfig(value)
  assert.equal(result.ok, true, result.ok ? "" : result.error)
  return (result as Extract<typeof result, { ok: true }>).config
}

test("an empty config is silent and keeps the default service name", () => {
  const config = parsed({})
  assert.deepEqual(config, SILENT_TELEMETRY)
  assert.equal(hasTelemetryDestination(config), false)
})

test("reads every destination the host can send", () => {
  const config = parsed({
    serviceName: "cognia-sidecar",
    environment: "production",
    installationId: "installation-1",
    otlp: {
      endpoint: "https://collector.example/v1/traces",
      headers: { Authorization: "Basic abc==", "X-Tenant": "one" },
    },
    posthog: [{ id: "managed", host: "https://us.i.posthog.com/", projectToken: " phc_test " }],
    langfuse: {
      publicKey: "pk-test",
      secretKey: "sk-test",
      baseUrl: "https://langfuse.example/",
      environment: "prod",
      captureModelContent: true,
      captureToolContent: false,
    },
  })
  assert.deepEqual(config.otlp, {
    endpoint: "https://collector.example/v1/traces",
    headers: { authorization: "Basic abc==", "x-tenant": "one" },
  })
  assert.deepEqual(config.posthog, [
    { id: "managed", host: "https://us.i.posthog.com", projectToken: "phc_test" },
  ])
  assert.deepEqual(config.langfuse, {
    publicKey: "pk-test",
    secretKey: "sk-test",
    baseUrl: "https://langfuse.example",
    environment: "prod",
    consent: { model: true, tool: false },
  })
  assert.equal(hasTelemetryDestination(config), true)
})

test("drops personal API keys and non-HTTP PostHog hosts instead of refusing the message", () => {
  const config = parsed({
    posthog: [
      { id: "byo", host: "https://posthog.example", projectToken: "phx_personal" },
      { id: "byo", host: "https://posthog.example", projectToken: "phc_" },
      { id: "byo", host: "https://posthog.example", projectToken: "phc_bad token" },
      { id: "byo", host: "file:///tmp/posthog", projectToken: "phc_project" },
      { id: "byo", host: "https://user:pass@posthog.example", projectToken: "phc_project" },
    ],
  })
  assert.deepEqual(config.posthog, [])
})

test("each PostHog project and id is configured once, so no span is sent twice", () => {
  const config = parsed({
    posthog: [
      { id: "managed", host: "https://us.i.posthog.com", projectToken: "phc_same" },
      // The identical entry sent twice.
      { id: "managed", host: "https://us.i.posthog.com", projectToken: "phc_same" },
      // Bring-your-own pointed at the managed project.
      { id: "byo", host: "https://us.i.posthog.com/", projectToken: "phc_same" },
      // A second id reused for another project.
      { id: "managed", host: "https://eu.i.posthog.com", projectToken: "phc_other" },
      { id: "byo", host: "https://eu.i.posthog.com", projectToken: "phc_other" },
    ],
  })
  assert.deepEqual(config.posthog, [
    { id: "managed", host: "https://us.i.posthog.com", projectToken: "phc_same" },
    { id: "byo", host: "https://eu.i.posthog.com", projectToken: "phc_other" },
  ])
})

test("refuses a malformed OTLP or Langfuse destination as a whole", () => {
  for (const otlp of [
    { endpoint: "file:///tmp/collector" },
    { endpoint: "https://user:pass@collector.example/v1/traces" },
    { endpoint: "https://collector.example/v1/traces?token=secret" },
    { endpoint: "https://collector.example/v1/traces", headers: { "bad header": "x" } },
    { endpoint: "https://collector.example/v1/traces", headers: { ok: "line\r\nbreak" } },
    "https://collector.example/v1/traces",
  ]) {
    assert.deepEqual(parseTelemetryConfig({ otlp }), {
      ok: false,
      error: "invalid OTLP destination",
    })
  }
  assert.deepEqual(
    parseTelemetryConfig({ langfuse: { publicKey: "pk", baseUrl: "https://langfuse.example" } }),
    { ok: false, error: "invalid Langfuse destination" }
  )
  assert.equal(parseTelemetryConfig(null).ok, false)
  assert.equal(parseTelemetryConfig([]).ok, false)
})

test("content consent is only ever true when the host said so explicitly", () => {
  const config = parsed({
    langfuse: {
      publicKey: "pk",
      secretKey: "sk",
      baseUrl: "https://langfuse.example",
      captureModelContent: "true",
    },
  })
  assert.deepEqual(config.langfuse?.consent, { model: false, tool: false })
})

test("an identical config compares equal so exporters are not rebuilt", () => {
  const raw = {
    otlp: { endpoint: "http://127.0.0.1:4318/v1/traces", headers: {} },
    installationId: "i",
  }
  assert.equal(sameTelemetryConfig(parsed(raw), parsed(raw)), true)
  assert.equal(
    sameTelemetryConfig(
      parsed(raw),
      parsed({ ...raw, otlp: { endpoint: "http://127.0.0.1:5318/v1/traces" } })
    ),
    false
  )
})
