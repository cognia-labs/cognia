import assert from "node:assert/strict"
import test from "node:test"
import { spawnSync } from "node:child_process"
import { createServer, type IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"
import { trace } from "@opentelemetry/api"
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base"

import { SILENT_TELEMETRY, type TelemetryConfig } from "./config.ts"
import {
  aiSdkTelemetry,
  configureTelemetry,
  parseTelemetryConfig,
  pendingTelemetryConfig,
  setTelemetryDiagnostics,
  shutdownTelemetry,
} from "./index.ts"
import { sanitizeLangfuseReadableSpan } from "./langfuse.ts"
import { telemetrySession } from "./state.ts"

function config(raw: unknown): TelemetryConfig {
  const parsed = parseTelemetryConfig(raw)
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.error)
  return (parsed as Extract<typeof parsed, { ok: true }>).config
}

const otlpAt = (endpoint: string) =>
  config({ serviceName: "test-sidecar", otlp: { endpoint, headers: {} } })

/** A loopback OTLP/HTTP receiver that records every span name it is sent. */
async function collector() {
  const received: string[] = []
  let requests = 0
  const server = createServer((request: IncomingMessage, response) => {
    let body = ""
    request.on("data", (chunk) => (body += chunk))
    request.on("end", () => {
      requests += 1
      try {
        const payload = JSON.parse(body) as {
          resourceSpans?: { scopeSpans?: { spans?: { name: string }[] }[] }[]
        }
        for (const resource of payload.resourceSpans ?? [])
          for (const scope of resource.scopeSpans ?? [])
            for (const span of scope.spans ?? []) received.push(span.name)
      } catch {
        // A protobuf body still counts as a request.
      }
      response.writeHead(200, { "content-type": "application/json" })
      response.end("{}")
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return {
    endpoint: `http://127.0.0.1:${port}/v1/traces`,
    received,
    get requests() {
      return requests
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/** Flush the global provider the SDK registered (the BatchSpanProcessors behind it). */
async function flushProvider(): Promise<void> {
  const provider = trace.getTracerProvider() as unknown as {
    getDelegate?: () => { forceFlush?: () => Promise<void> }
    forceFlush?: () => Promise<void>
  }
  await (provider.getDelegate?.() ?? provider).forceFlush?.()
}

function endSpan(name: string): void {
  trace
    .getTracer("cognia.test")
    .startSpan(name, { attributes: { "gen_ai.operation.name": "chat" } })
    .end()
}

for (const [name, executable] of [
  ["node", process.execPath],
  ["bun", process.env.COGNIA_TEST_BUN],
] as const) {
  test(`a silent config in ${name} never loads exporter SDKs`, { skip: !executable }, () => {
    const moduleUrl = new URL("./index.ts", import.meta.url).href
    const source = `
      import assert from 'node:assert/strict';
      import { createRequire } from 'node:module';
      const { configureTelemetry, parseTelemetryConfig } = await import(${JSON.stringify(moduleUrl)});
      const applied = await configureTelemetry(parseTelemetryConfig({}).config);
      assert.deepEqual(applied, { active: false, destinations: [] });
      const loaded = Object.keys(createRequire(${JSON.stringify(moduleUrl)}).cache)
        .filter(file => /node_modules\\/(?:@opentelemetry\\/(?:sdk-node|sdk-trace-base|exporter-trace-otlp-http|otlp-exporter-base|otlp-transformer)|@posthog\\/ai|@langfuse\\/otel)\\//.test(file));
      assert.equal(loaded.length, 0, loaded.slice(0, 3).join('\\n'));
    `
    const result = spawnSync(
      executable!,
      [...(name === "bun" ? ["--no-env-file"] : []), "--input-type=module", "--eval", source],
      { encoding: "utf8", timeout: 15_000 }
    )
    assert.equal(result.status, 0, result.stderr || String(result.error))
  })
}

/** A partial span literal standing in for the SDK's ReadableSpan. */
const span = (value: object): ReadableSpan => value as unknown as ReadableSpan

test("AI SDK telemetry is attached only while a destination is live and never records content", async () => {
  assert.equal(aiSdkTelemetry({ provider: "openai" }), undefined)
  assert.deepEqual(await configureTelemetry(otlpAt("http://127.0.0.1:9/v1/traces")), {
    active: true,
    destinations: ["otlp"],
  })
  const options = aiSdkTelemetry({
    sessionId: "session-1",
    traceId: "a".repeat(32),
    surface: "chat",
    runId: "run-1",
    turnId: "turn-1",
    attemptId: "attempt-1",
    projectId: "project-1",
    feature: "chat",
    promptComponentIds: ["system.base", "mode.agent"],
    promptVersion: "7",
    promptFingerprint: "sha256:abc",
    provider: "openai",
  })
  assert.ok(options)
  const raw = options as unknown as Record<string, unknown>
  assert.equal(raw.isEnabled, undefined)
  assert.equal(raw.tracer, undefined)
  assert.equal(options.recordInputs, false)
  assert.equal(options.recordOutputs, false)
  assert.equal(options.functionId, "cognia.sidecar.openai")
  assert.deepEqual(options.runtimeContext, {
    cogniaSessionId: "session-1",
    cogniaTraceId: "a".repeat(32),
    cogniaSurface: "chat",
    cogniaRunId: "run-1",
    cogniaTurnId: "turn-1",
    cogniaAttemptId: "attempt-1",
    cogniaProjectId: "project-1",
    cogniaFeature: "chat",
    cogniaPromptComponentIds: ["system.base", "mode.agent"],
    cogniaPromptVersion: "7",
    cogniaPromptFingerprint: "sha256:abc",
  })

  // Turning telemetry off detaches the options again without a restart.
  assert.deepEqual(await configureTelemetry(SILENT_TELEMETRY), { active: false, destinations: [] })
  assert.equal(aiSdkTelemetry({ provider: "openai" }), undefined)
})

test("PostHog-only configuration is a live destination without a generic OTLP endpoint", async () => {
  const applied = await configureTelemetry(
    config({
      installationId: "installation-1",
      posthog: [{ id: "managed", host: "https://us.i.posthog.com", projectToken: "phc_test" }],
    })
  )
  assert.deepEqual(applied, { active: true, destinations: ["posthog:managed"] })
  assert.equal(telemetrySession.installationId, "installation-1")
  assert.equal(aiSdkTelemetry({ provider: "anthropic" })?.recordInputs, false)
  await configureTelemetry(SILENT_TELEMETRY)
  assert.equal(telemetrySession.installationId, "")
})

test("Langfuse arrives through the same message and keeps per-class consent", async () => {
  const applied = await configureTelemetry(
    config({
      langfuse: {
        publicKey: "pk-test",
        secretKey: "sk-test",
        baseUrl: "https://langfuse.example",
        environment: "test",
        captureModelContent: false,
        captureToolContent: true,
      },
    })
  )
  assert.deepEqual(applied, { active: true, destinations: ["langfuse"] })
  // No credential ever lands in the process environment, so no child inherits it.
  assert.equal(process.env.LANGFUSE_SECRET_KEY, undefined)
  const options = aiSdkTelemetry({ sessionId: "session-3", provider: "openai" })
  assert.equal(options?.recordInputs, true)

  const model = sanitizeLangfuseReadableSpan(
    span({
      attributes: {
        "langfuse.observation.type": "generation",
        "langfuse.observation.input": "model input",
      },
    })
  )
  const tool = sanitizeLangfuseReadableSpan(
    span({
      name: "tool.search",
      attributes: {
        "langfuse.observation.type": "tool",
        "langfuse.observation.input": "tool input",
      },
    })
  )
  assert.equal(model?.attributes["langfuse.observation.input"], undefined)
  assert.equal(tool?.attributes["langfuse.observation.input"], "tool input")
  await configureTelemetry(SILENT_TELEMETRY)
  assert.deepEqual(telemetrySession.consent, { model: false, tool: false })
})

test("enable, switch and disable at runtime: each collector gets only its own spans", async () => {
  const a = await collector()
  const b = await collector()
  try {
    await configureTelemetry(otlpAt(a.endpoint))
    endSpan("delivered-to-a")
    await flushProvider()
    assert.deepEqual(a.received, ["delivered-to-a"])

    // Queued for A, then the user points telemetry at B before it ships.
    endSpan("queued-for-a")
    assert.deepEqual(await configureTelemetry(otlpAt(b.endpoint)), {
      active: true,
      destinations: ["otlp"],
    })
    endSpan("delivered-to-b")
    await flushProvider()
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual(a.received, ["delivered-to-a"])
    assert.deepEqual(b.received, ["delivered-to-b"])

    // Off: what was queued for B and everything after stays in the process.
    endSpan("queued-for-b")
    await configureTelemetry(SILENT_TELEMETRY)
    endSpan("after-off")
    await flushProvider()
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual(b.received, ["delivered-to-b"])
    assert.equal(a.requests + b.requests, 2)
  } finally {
    await configureTelemetry(SILENT_TELEMETRY)
    await a.close()
    await b.close()
  }
})

test("an unchanged config keeps the live destinations and their queue", async () => {
  const a = await collector()
  try {
    await configureTelemetry(otlpAt(a.endpoint))
    endSpan("kept")
    await configureTelemetry(otlpAt(a.endpoint))
    await flushProvider()
    assert.deepEqual(a.received, ["kept"])
  } finally {
    await configureTelemetry(SILENT_TELEMETRY)
    await a.close()
  }
})

test("configs apply in arrival order", async () => {
  const results = await Promise.all([
    configureTelemetry(otlpAt("http://127.0.0.1:9/v1/traces")),
    configureTelemetry(SILENT_TELEMETRY),
    configureTelemetry(otlpAt("http://127.0.0.1:10/v1/traces")),
  ])
  assert.deepEqual(
    results.map((result) => result.active),
    [true, false, true]
  )
  assert.equal(telemetrySession.otlp?.endpoint, "http://127.0.0.1:10/v1/traces")
  await configureTelemetry(SILENT_TELEMETRY)
})

test("shutdown wins over a config still queued behind it", async () => {
  const pending = configureTelemetry(otlpAt("http://127.0.0.1:9/v1/traces"))
  const stopping = shutdownTelemetry()
  const late = configureTelemetry(otlpAt("http://127.0.0.1:11/v1/traces"))
  await pending
  await stopping
  assert.equal(telemetrySession.active, false)
  // Queued after the shutdown began, so it is a new request and applies.
  assert.equal((await late).active, true)
  await shutdownTelemetry()
  assert.equal(aiSdkTelemetry({ provider: "openai" }), undefined)
})

/** A loopback receiver that answers every request with `answer` and records when each arrived. */
async function answering(
  answer: (index: number) => { status: number; body: string; headers?: Record<string, string> }
) {
  const arrivals: { at: number; url?: string; body: string }[] = []
  let firstArrival!: () => void
  const first = new Promise<void>((resolve) => (firstArrival = resolve))
  const server = createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => (body += chunk))
    request.on("end", () => {
      arrivals.push({ at: Date.now(), url: request.url, body })
      const { status, body: text, headers } = answer(arrivals.length - 1)
      response.writeHead(status, { "content-type": "application/json", ...headers })
      response.end(text)
      firstArrival()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return {
    base: `http://127.0.0.1:${port}`,
    arrivals,
    first,
    close: () => {
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

test("turning OTLP off cancels a retry the receiver asked for (A02)", async () => {
  const sink = await answering((index) =>
    index === 0
      ? { status: 503, body: "{}", headers: { "retry-after": "1" } }
      : { status: 200, body: "{}" }
  )
  try {
    await configureTelemetry(otlpAt(`${sink.base}/v1/traces`))
    endSpan("retried-after-withdrawal")
    const flushing = flushProvider().catch(() => {})
    await sink.first
    assert.equal((await configureTelemetry(SILENT_TELEMETRY)).active, false)
    const inactiveAt = Date.now()
    await flushing
    await new Promise((resolve) => setTimeout(resolve, 1_300))
    assert.equal(sink.arrivals.length, 1)
    assert.ok(sink.arrivals.every((arrival) => arrival.at <= inactiveAt))
  } finally {
    await configureTelemetry(SILENT_TELEMETRY)
    await sink.close()
  }
})

test("turning Langfuse off right after a span ends sends nothing, even before it loaded (A02)", async () => {
  const sink = await answering(() => ({ status: 200, body: "{}" }))
  try {
    const applied = await configureTelemetry(
      config({
        langfuse: {
          publicKey: "pk-test",
          secretKey: "sk-test",
          baseUrl: sink.base,
          captureModelContent: true,
          captureToolContent: true,
        },
      })
    )
    assert.deepEqual(applied, { active: true, destinations: ["langfuse"] })
    trace
      .getTracer("ai")
      .startSpan("queued-before-withdrawal", {
        attributes: {
          "gen_ai.operation.name": "chat",
          "langfuse.observation.input": "synthetic preview",
        },
      })
      .end()
    assert.equal((await configureTelemetry(SILENT_TELEMETRY)).active, false)
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(sink.arrivals.length, 0)
  } finally {
    await configureTelemetry(SILENT_TELEMETRY)
    await sink.close()
  }
})

test("a partial rejection is reported to the host instead of only a diagnostic logger (A06)", async () => {
  const sink = await answering(() => ({
    status: 200,
    body: '{"partialSuccess":{"rejectedSpans":"1","errorMessage":"synthetic rejection"}}',
  }))
  const messages: string[] = []
  setTelemetryDiagnostics((message) => messages.push(message))
  try {
    await configureTelemetry(otlpAt(`${sink.base}/v1/traces`))
    endSpan("partially-accepted")
    await flushProvider()
    assert.equal(sink.arrivals.length, 1)
    assert.deepEqual(messages, [
      "telemetry: otlp refused 1 span(s): receiver rejected 1 span(s): synthetic rejection",
    ])
  } finally {
    setTelemetryDiagnostics(null)
    await configureTelemetry(SILENT_TELEMETRY)
    await sink.close()
  }
})

test("an identical PostHog destination listed twice sends each span once (A07)", async () => {
  const sink = await answering(() => ({ status: 200, body: "{}" }))
  try {
    const destination = { id: "managed", host: sink.base, projectToken: "phc_test" }
    const applied = await configureTelemetry(config({ posthog: [destination, destination] }))
    assert.deepEqual(applied, { active: true, destinations: ["posthog:managed"] })
    endSpan("sent-once")
    await flushProvider()
    assert.equal(sink.arrivals.length, 1)
    assert.equal(sink.arrivals[0]?.url, "/i/v0/ai/otel")
  } finally {
    await configureTelemetry(SILENT_TELEMETRY)
    await sink.close()
  }
})

test("a collector refusing the final flush does not make shutdown reject (A05)", async () => {
  const sink = await answering(() => ({ status: 401, body: "{}" }))
  try {
    await configureTelemetry(otlpAt(`${sink.base}/v1/traces`))
    endSpan("refused-at-exit")
    const outcome = await shutdownTelemetry()
    assert.equal(outcome.ok, false)
    assert.match(outcome.error ?? "", /401/)
    assert.equal(sink.arrivals.length, 1)
    assert.equal(telemetrySession.active, false)
  } finally {
    await sink.close()
  }
})

test("a send can wait for the telemetry config the host sent before it (A05)", async () => {
  assert.equal(pendingTelemetryConfig(), null)
  const applying = configureTelemetry(otlpAt("http://127.0.0.1:9/v1/traces"))
  const pending = pendingTelemetryConfig()
  assert.ok(pending)
  assert.equal(telemetrySession.active, false)
  await pending
  assert.equal(telemetrySession.active, true)
  assert.ok(aiSdkTelemetry({ provider: "openai" }))
  await applying
  assert.equal(pendingTelemetryConfig(), null)
  await configureTelemetry(SILENT_TELEMETRY)
})

test("a Langfuse dependency that fails to load is reported unavailable, not live (A05)", () => {
  const source = `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === '@langfuse/otel') throw new Error('synthetic Langfuse import failure');
      return next(specifier, context);
    } });
    const rejections = [];
    process.on('unhandledRejection', (reason) => rejections.push(String(reason)));
    const { trace } = await import('@opentelemetry/api');
    const { configureTelemetry, parseTelemetryConfig, shutdownTelemetry } = await import(${JSON.stringify(new URL("./index.ts", import.meta.url).href)});
    const langfuse = { publicKey: 'pk-test', secretKey: 'sk-test', baseUrl: 'http://127.0.0.1:9' };
    const only = await configureTelemetry(parseTelemetryConfig({ langfuse }).config);
    assert.equal(only.active, false);
    assert.deepEqual(only.destinations, []);
    assert.equal(only.unavailable?.[0]?.destination, 'langfuse');
    assert.match(only.unavailable?.[0]?.error ?? '', /synthetic Langfuse import failure/);
    for (let i = 0; i < 3; i++) trace.getTracer('ai').startSpan('after-failure').end();
    // The rest of the config still applies.
    const mixed = await configureTelemetry(parseTelemetryConfig({ langfuse, otlp: { endpoint: 'http://127.0.0.1:9/v1/traces' } }).config);
    assert.equal(mixed.active, true);
    assert.deepEqual(mixed.destinations, ['otlp']);
    assert.equal(mixed.unavailable?.[0]?.destination, 'langfuse');
    for (let i = 0; i < 3; i++) trace.getTracer('ai').startSpan('after-failure').end();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(rejections, []);
    await shutdownTelemetry(1000);
  `
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
    encoding: "utf8",
    timeout: 30_000,
    cwd: fileURLToPath(new URL(".", import.meta.url)),
  })
  assert.equal(result.status, 0, result.stderr || String(result.error))
})

test("the first configured destination waits for AI SDK integration registration", () => {
  const source = `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (context.parentURL?.endsWith('/platform/telemetry/index.ts')) {
        const code = specifier === 'ai'
          ? 'export function registerTelemetry() { globalThis.integrationRegistered = (globalThis.integrationRegistered ?? 0) + 1; }'
          : specifier === '@langfuse/vercel-ai-sdk'
            ? 'await new Promise(resolve => setTimeout(resolve, 100)); export class LangfuseVercelAiSdkIntegration {}'
            : undefined;
        if (code) return { url: 'data:text/javascript,' + encodeURIComponent(code), shortCircuit: true };
      }
      return next(specifier, context);
    } });
    const { configureTelemetry, parseTelemetryConfig, shutdownTelemetry } = await import(${JSON.stringify(new URL("./index.ts", import.meta.url).href)});
    const on = parseTelemetryConfig({ otlp: { endpoint: 'http://127.0.0.1:4318/v1/traces' } }).config;
    const off = parseTelemetryConfig({}).config;
    assert.equal((await configureTelemetry(on)).active, true);
    assert.equal(globalThis.integrationRegistered, 1, 'configured readiness must include AI SDK registration');
    await configureTelemetry(off);
    await configureTelemetry(on);
    assert.equal(globalThis.integrationRegistered, 1, 'a hot switch must not register the integration twice');
    await shutdownTelemetry();
  `
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, OTEL_SDK_DISABLED: "true" },
  })
  assert.equal(result.status, 0, result.stderr || String(result.error))
})

test(
  "configured exporters work in a relocated dependency-free release-style bundle",
  { timeout: 60_000 },
  async () => {
    const { build } = await import("esbuild")
    const bundle = await build({
      entryPoints: [fileURLToPath(new URL("./index.ts", import.meta.url))],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node26",
      write: false,
      // Match the ESM require shim used by build-cli-binary.mjs.
      banner: {
        js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
      },
    })
    // Outside the checkout: ancestor node_modules must not rescue an omitted dep.
    const directory = await mkdtemp(path.join(os.tmpdir(), "cognia-telemetry-bundle-"))
    try {
      const entry = path.join(directory, "telemetry.mjs")
      await writeFile(entry, bundle.outputFiles[0]!.contents)
      const source = `
      import assert from 'node:assert/strict';
      const { configureTelemetry, parseTelemetryConfig, shutdownTelemetry } = await import(${JSON.stringify(pathToFileURL(entry).href)});
      for (const raw of [
        { otlp: { endpoint: 'http://127.0.0.1:4318/v1/traces' } },
        { posthog: [{ id:'fixture', host:'https://posthog.example', projectToken:'phc_test' }] },
        { langfuse: { publicKey:'pk-test', secretKey:'sk-test', baseUrl:'https://langfuse.example' } },
      ]) {
        assert.equal((await configureTelemetry(parseTelemetryConfig(raw).config)).active, true);
      }
      await shutdownTelemetry();
      console.log('BUNDLE_TELEMETRY_OK');
    `
      for (const executable of [process.execPath, process.env.COGNIA_TEST_BUN].filter(Boolean)) {
        const result = spawnSync(executable!, ["--input-type=module", "--eval", source], {
          cwd: directory,
          env: {
            PATH: process.env.PATH,
            HOME: directory,
            NODE_ENV: "production",
            OTEL_SDK_DISABLED: "true",
          },
          encoding: "utf8",
          timeout: 30_000,
        })
        assert.equal(result.status, 0, result.stderr || String(result.error))
        assert.match(result.stdout, /BUNDLE_TELEMETRY_OK/)
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
)
