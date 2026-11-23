import assert from "node:assert/strict"
import test from "node:test"
import type { Span } from "@opentelemetry/sdk-trace-base"

import { CogniaCorrelationSpanProcessor } from "./correlation.ts"
import { SILENT_TELEMETRY, parseTelemetryConfig, type TelemetryConfig } from "./config.ts"
import { configureTelemetry } from "./index.ts"

test("preserves Cognia and PostHog correlation across the Langfuse AI SDK integration", async () => {
  const parsed = parseTelemetryConfig({
    installationId: "installation-1",
    posthog: [{ id: "managed", host: "https://us.i.posthog.com", projectToken: "phc_test" }],
  })
  assert.equal(parsed.ok, true)
  assert.equal(
    (await configureTelemetry((parsed as { config: TelemetryConfig }).config)).active,
    true
  )
  const attributes: Record<string, unknown> = {
    "langfuse.observation.metadata.cogniaSessionId": "session-1",
    "langfuse.observation.metadata.cogniaTraceId": "a".repeat(32),
    "langfuse.observation.metadata.cogniaSurface": "chat",
    "langfuse.observation.metadata.cogniaRunId": "run-1",
    "langfuse.observation.metadata.cogniaTurnId": "turn-1",
    "langfuse.observation.metadata.cogniaAttemptId": "attempt-1",
    "langfuse.observation.metadata.cogniaProjectId": "project-1",
  }
  const processor = new CogniaCorrelationSpanProcessor()
  processor.onStart({
    attributes,
    setAttribute(key: string, value: unknown) {
      attributes[key] = value
    },
  } as unknown as Span)

  assert.equal(attributes["gen_ai.conversation.id"], "session-1")
  assert.equal(attributes["cognia.trace_id"], "a".repeat(32))
  assert.equal(attributes["cognia.surface"], "chat")
  assert.equal(attributes["cognia.run.id"], "run-1")
  assert.equal(attributes["cognia.turn.id"], "turn-1")
  assert.equal(attributes["cognia.attempt.id"], "attempt-1")
  assert.equal(attributes["cognia.project.id"], "project-1")
  assert.equal(attributes["posthog.distinct_id"], "installation-1")

  await processor.forceFlush()
  await processor.shutdown()
  await configureTelemetry(SILENT_TELEMETRY)
})
