import test from "node:test"
import assert from "node:assert/strict"

import {
  buildSubprocessEnv,
  childTelemetryEnv,
  claudeCompactionEnv,
  validateRouteEnv,
} from "./subprocess-env.ts"

const execution = {
  specVersion: 1,
  executionFingerprint: "aexf1-x",
  runtimeAdapter: "claude-agent-sdk",
  executionKind: "agent",
  route: { kind: "direct" },
  modelBindings: { primary: "claude-sonnet-5" },
  capabilities: { effective: [], disabledOptional: [] },
  identity: { runId: "r1", attemptId: "a1" },
  hostRef: "desktop-sidecar",
}

test("ambient and raw-overlay retry watchdog controls never reach Claude", () => {
  for (const frozen of [false, true]) {
    const env = buildSubprocessEnv(
      {
        ...(frozen ? { execution } : {}),
        env: {
          CLAUDE_CODE_RETRY_WATCHDOG: "1",
          CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS: "99999999",
        },
      },
      {
        PATH: "/usr/bin",
        CLAUDE_CODE_RETRY_WATCHDOG: "1",
        CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS: "60000",
      }
    )
    assert.equal(env.CLAUDE_CODE_RETRY_WATCHDOG, undefined)
    assert.equal(env.CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS, undefined)
    assert.equal(env.CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS, undefined)
  }
})

test("only validated unattended retry policy reconstructs watchdog controls", () => {
  const env = buildSubprocessEnv(
    {
      claudeAgentSdk: {
        version: 1,
        unattendedRetry: { maxWaitMs: 120000, usageLimitRecheckMs: 60000 },
      },
    },
    {}
  )
  assert.equal(env.CLAUDE_CODE_RETRY_WATCHDOG, "1")
  assert.equal(env.CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS, "120000")
  assert.equal(env.CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS, "60000")
  assert.throws(
    () =>
      buildSubprocessEnv(
        { claudeAgentSdk: { version: 1, unattendedRetry: { maxWaitMs: Infinity } } },
        {}
      ),
    /maxWaitMs/
  )
  assert.throws(
    () =>
      buildSubprocessEnv(
        {
          ledger: { mode: "envelope" },
          claudeAgentSdk: { version: 1, unattendedRetry: { maxWaitMs: 60000 } },
        },
        {}
      ),
    /ledger/
  )
})

const hostileParent = {
  PATH: "/usr/bin",
  HOME: "/Users/dev",
  LANG: "en_US.UTF-8",
  ANTHROPIC_API_KEY: "sk-parent-leak",
  ANTHROPIC_BASE_URL: "https://evil.example",
  CLAUDE_CODE_OAUTH_TOKEN: "oauth-parent-leak",
  CLAUDE_CONFIG_DIR: "/Users/dev/.claude",
  OPENAI_API_KEY: "sk-openai-leak",
  AWS_SECRET_ACCESS_KEY: "aws-leak",
  HTTPS_PROXY: "http://proxy.corp:8080",
  MY_VENDOR_API_KEY: "sk-vendor-leak",
  RANDOM_HARMLESS: "but-not-allowlisted",
}

test("spec sessions strip every inherited credential/route/proxy var", () => {
  const env = buildSubprocessEnv({ execution, env: {} }, hostileParent)
  assert.equal(env.PATH, "/usr/bin")
  assert.equal(env.HOME, "/Users/dev")
  assert.equal(env.LANG, "en_US.UTF-8")
  for (const name of [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CONFIG_DIR",
    "OPENAI_API_KEY",
    "AWS_SECRET_ACCESS_KEY",
    "HTTPS_PROXY",
    "MY_VENDOR_API_KEY",
    "RANDOM_HARMLESS",
  ]) {
    assert.equal(env[name], undefined, `${name} must not be inherited`)
  }
})

test("the spec env overlay cannot introduce a per-session proxy escape hatch", () => {
  const env = buildSubprocessEnv(
    {
      execution,
      env: {
        ANTHROPIC_API_KEY: "sk-cognia-rt-ticket",
        ANTHROPIC_BASE_URL: "http://127.0.0.1:47823/v1",
        HTTPS_PROXY: "http://spec-approved-proxy:1",
      },
    },
    hostileParent
  )
  assert.equal(env.ANTHROPIC_API_KEY, "sk-cognia-rt-ticket")
  assert.equal(env.ANTHROPIC_BASE_URL, "http://127.0.0.1:47823/v1")
  assert.equal(env.HTTPS_PROXY, undefined)
  assert.equal(env.OPENAI_API_KEY, undefined)
})

test("a host-managed proxy is inherited by spec subprocesses and outranks the overlay", () => {
  const env = buildSubprocessEnv(
    {
      execution,
      env: {
        ANTHROPIC_API_KEY: "sk-cognia-rt-ticket",
        HTTPS_PROXY: "http://renderer-override.invalid:1",
      },
    },
    {
      ...hostileParent,
      COGNIA_MANAGED_NETWORK_PROXY: "1",
      HTTP_PROXY: "http://managed.proxy:8080",
      HTTPS_PROXY: "http://managed.proxy:8080",
      NO_PROXY: "localhost,127.0.0.0/8,::1",
    }
  )

  assert.equal(env.HTTP_PROXY, "http://managed.proxy:8080")
  assert.equal(env.HTTPS_PROXY, "http://managed.proxy:8080")
  assert.equal(env.NO_PROXY, "localhost,127.0.0.0/8,::1")
  assert.equal(env.COGNIA_MANAGED_NETWORK_PROXY, undefined)
})

test("a send without an execution spec gets the same allowlisted rebuild", () => {
  const env = buildSubprocessEnv({ env: { EXTRA: "1" } }, hostileParent)
  assert.equal(env.ANTHROPIC_API_KEY, undefined)
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
  assert.equal(env.EXTRA, "1")
})

test(
  "macOS routes Claude temp files to the per-user TMPDIR",
  { skip: process.platform !== "darwin" },
  () => {
    const env = buildSubprocessEnv(
      { execution, env: {} },
      { ...hostileParent, TMPDIR: "/var/folders/user/T/" }
    )
    assert.equal(env.CLAUDE_CODE_TMPDIR, "/var/folders/user/T/")
  }
)

test(
  "an explicit Claude temp directory overrides the macOS default",
  { skip: process.platform !== "darwin" },
  () => {
    const env = buildSubprocessEnv(
      { execution, env: { CLAUDE_CODE_TMPDIR: "/session/tmp" } },
      { ...hostileParent, TMPDIR: "/var/folders/user/T/" }
    )
    assert.equal(env.CLAUDE_CODE_TMPDIR, "/session/tmp")
  }
)

test("concurrent sessions with different spec envs never cross-bleed", () => {
  const a = buildSubprocessEnv(
    { execution, env: { ANTHROPIC_API_KEY: "sk-session-A" } },
    hostileParent
  )
  const b = buildSubprocessEnv(
    { execution, env: { ANTHROPIC_API_KEY: "sk-session-B" } },
    hostileParent
  )
  assert.equal(a.ANTHROPIC_API_KEY, "sk-session-A")
  assert.equal(b.ANTHROPIC_API_KEY, "sk-session-B")
  // Building B did not mutate A (fresh objects, no shared state).
  assert.notEqual(a, b)
})

test("validateRouteEnv rejects a gateway route whose overlay smuggles a foreign base URL", () => {
  const gatewayExecution = {
    ...execution,
    route: { kind: "gateway", endpoint: "http://127.0.0.1:47823/v1", ticketId: "tk-1" },
  }
  assert.deepEqual(
    validateRouteEnv({
      execution: gatewayExecution,
      env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:47823/v1" },
    }),
    { ok: true }
  )
  const smuggled = validateRouteEnv({
    execution: gatewayExecution,
    env: { ANTHROPIC_BASE_URL: "https://evil.example" },
  })
  assert.equal(smuggled.ok, false)
  // Direct routes don't constrain the base URL here.
  assert.deepEqual(validateRouteEnv({ execution, env: {} }), { ok: true })
  assert.deepEqual(validateRouteEnv({ env: {} }), { ok: true })
})

// ---- child-process telemetry ---------------------------------------------------

const TRACED = {
  otlp: { endpoint: "http://collector:4318/v1/traces", headers: { authorization: "Basic abc" } },
  environment: "dev",
}
const SILENT = { otlp: null, environment: "" }

test("child telemetry stays off unless the live session has an OTLP destination", () => {
  assert.deepEqual(childTelemetryEnv({}, SILENT), {})
})

test("child telemetry follows the session, not the parent environment", () => {
  // An ambient shell export must never turn child telemetry on.
  const ambient = {
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://shell-collector:4318/v1/traces",
    OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer shell",
    PATH: "/usr/bin",
  }
  assert.deepEqual(buildSubprocessEnv({ execution, env: {} }, ambient, SILENT), {
    PATH: "/usr/bin",
  })
  const traced = buildSubprocessEnv({ execution, env: {} }, ambient, TRACED)
  assert.equal(traced.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, "http://collector:4318/v1/traces")
  assert.equal(traced.OTEL_EXPORTER_OTLP_HEADERS, undefined)
})

test("child telemetry forwards the collector and resource, never its credentials", () => {
  const env = childTelemetryEnv({}, TRACED)
  assert.equal(env.CLAUDE_CODE_ENABLE_TELEMETRY, "1")
  assert.equal(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, TRACED.otlp.endpoint)
  assert.equal(env.OTEL_RESOURCE_ATTRIBUTES, "deployment.environment.name=dev")
  // The child env reaches every tool process the CLI spawns.
  assert.equal(env.OTEL_EXPORTER_OTLP_HEADERS, undefined)
  assert.ok(!JSON.stringify(env).includes("Basic abc"))
})

test("prompt logging is forced off in the child", () => {
  assert.equal(childTelemetryEnv({}, TRACED).OTEL_LOG_USER_PROMPTS, "0")
})

test("the enhanced beta is opt-in per send", () => {
  assert.equal(childTelemetryEnv({}, TRACED).CLAUDE_CODE_ENHANCED_TELEMETRY_BETA, undefined)
  assert.equal(
    childTelemetryEnv({ telemetry: { enhanced: true } }, TRACED)
      .CLAUDE_CODE_ENHANCED_TELEMETRY_BETA,
    "1"
  )
})

test("a send can opt out of child telemetry entirely", () => {
  assert.deepEqual(childTelemetryEnv({ telemetry: { child: false } }, TRACED), {})
})

test("a spec-carrying send gets child telemetry", () => {
  const framed = buildSubprocessEnv(
    { execution, env: {} },
    { PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-parent" },
    TRACED
  )
  assert.equal(framed.CLAUDE_CODE_ENABLE_TELEMETRY, "1")
  assert.equal(framed.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, TRACED.otlp.endpoint)
  // Still allowlisted: the credential in the parent env does not come back.
  assert.equal(framed.ANTHROPIC_API_KEY, undefined)
  assert.equal(framed.PATH, "/usr/bin")
})

test("the spec overlay still outranks the host telemetry block", () => {
  const framed = buildSubprocessEnv(
    { execution, env: { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://spec:4318/v1/traces" } },
    {},
    TRACED
  )
  assert.equal(framed.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, "http://spec:4318/v1/traces")
})

test("OTEL_* and CLAUDE_* still never arrive by inheritance", () => {
  // With no endpoint configured the telemetry block is empty, so the only
  // remaining path is the allowlist — which excludes both prefixes.
  const framed = buildSubprocessEnv(
    { execution, env: {} },
    { OTEL_SERVICE_NAME: "leaked", CLAUDE_CODE_ENABLE_TELEMETRY: "1", PATH: "/usr/bin" },
    SILENT
  )
  assert.deepEqual(framed, { PATH: "/usr/bin" })
})

test("Claude Code takes only the compaction switch and a threshold the person set", () => {
  assert.deepEqual(claudeCompactionEnv(undefined), {})
  assert.deepEqual(claudeCompactionEnv({ compaction: { enabled: false, fraction: 0.5 } }), {
    DISABLE_AUTO_COMPACT: "1",
  })
  // The built-in default is never sent: it would widen a native 1M window.
  assert.deepEqual(
    claudeCompactionEnv({
      compaction: { enabled: true, fraction: 0.835, fractionIsDefault: true },
    }),
    {}
  )
  assert.deepEqual(claudeCompactionEnv({ compaction: { enabled: true, fraction: 0.6 } }), {
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "60",
  })
  assert.deepEqual(claudeCompactionEnv({ compaction: { fraction: 0.004 } }), {
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "1",
  })
  // The method and the trigger mode belong to Cognia's own loop.
  assert.deepEqual(
    claudeCompactionEnv({ compaction: { strategy: "sliding-window", trigger: "manual" } }),
    {}
  )
})

test("the person's compaction settings outrank an account env overlay", () => {
  const framed = buildSubprocessEnv(
    {
      execution,
      env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "95" },
      compaction: { enabled: true, fraction: 0.7 },
    },
    {},
    SILENT
  )
  assert.equal(framed.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, "70")
})
