import type { SendOptions } from "../../shared/wire/inbound.ts"
// Allowlisted subprocess base environment (ADR-0090 Phase 3).
//
// The Claude Code subprocess must never inherit ambient provider routing or
// credentials from the parent process: a stray ANTHROPIC_BASE_URL or
// OPENAI_API_KEY in the desktop app's env would silently redirect or
// re-credential an agent session. The subprocess env is therefore REBUILT
// from an explicit allowlist and the spec-approved `sendOptions.env` overlay;
// session credentials reach Claude Code only through that overlay.
//
// The allowlist and strip classes themselves live in
// src/platform/process/env.ts, shared with the sandboxed tool processes.

import { ENV_ALLOWLIST } from "../../platform/process/env.ts"
import { telemetrySession, type TelemetrySession } from "../../platform/telemetry/state.ts"
import { unattendedRetryPolicy } from "./runtime-policy.ts"

const PROXY_ENV_RE = /^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i
const MANAGED_PROXY_MARKER = "COGNIA_MANAGED_NETWORK_PROXY"

/**
 * The OTel env for the Claude Code subprocess, so its spans land in the same
 * collector as the sidecar's, under one trace.
 *
 * It is built from the LIVE telemetry session (`configureTelemetry`, fed by the
 * host's `telemetry` message), never from the parent env: `OTEL_*` and
 * `CLAUDE_*` are stripped from the ambient env, so a developer's shell
 * exporting `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` cannot silently start
 * shipping a user's agent traces somewhere. Each send reads the session again,
 * so a child started after the user turns telemetry off or switches collector
 * follows the new setting; a child already running keeps the env it started with
 * until its turn ends.
 *
 * Only the endpoint and resource travel. Collector credentials (the headers the
 * host resolved, e.g. Grafana Basic auth) are NOT put in the child env, which
 * every tool process the CLI spawns would inherit; a collector that requires
 * auth therefore receives only the sidecar's own spans.
 *
 * `CLAUDE_CODE_ENABLE_TELEMETRY` and `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA` are
 * what the CLI reads to turn its own emission on. The enhanced flag is opt-in
 * per send (`sendOptions.telemetry.enhanced`) because it widens what the child
 * records.
 *
 * `OTEL_LOG_USER_PROMPTS` is force-set to `0`: the sidecar's own spans are built
 * with `recordInputs: false` / `recordOutputs: false`, and a child that logged
 * prompt bodies would break that contract from the other end while looking
 * like the same configuration.
 */
export function childTelemetryEnv(
  sendOptions: SendOptions | undefined,
  telemetry: Pick<TelemetrySession, "otlp" | "environment"> = telemetrySession
): Record<string, string> {
  if (sendOptions?.telemetry?.child === false) return {}
  if (!telemetry.otlp) return {}

  const out: Record<string, string> = {
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: telemetry.otlp.endpoint,
  }
  if (telemetry.environment) {
    out.OTEL_RESOURCE_ATTRIBUTES = `deployment.environment.name=${encodeURIComponent(
      telemetry.environment
    )}`
  }
  if (sendOptions?.telemetry?.enhanced === true) {
    out.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA = "1"
  }
  out.OTEL_LOG_USER_PROMPTS = "0"
  return out
}

/**
 * Claude Code compacts its own conversation (ADR-0268 P3). Of the person's
 * compaction settings it takes the switch and a threshold they set:
 *
 * - off turns its automatic compaction off and leaves `/compact`
 *   (`DISABLE_AUTO_COMPACT`);
 * - a threshold becomes the percentage of its auto-compact window at which it
 *   compacts (`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, 1-100).
 *
 * The built-in default threshold is never sent: the override can only lower
 * Claude Code's own threshold, and on a native 1M model it also widens the
 * auto-compact window to 1M. The method, the trigger mode, keep-recent and the
 * other knobs belong to Cognia's own loop.
 */
export function claudeCompactionEnv(sendOptions: SendOptions | undefined): Record<string, string> {
  const comp = sendOptions?.compaction
  if (!comp) return {}
  if (comp.enabled === false) return { DISABLE_AUTO_COMPACT: "1" }
  const fraction = comp.fraction
  if (comp.fractionIsDefault === true || typeof fraction !== "number" || !(fraction > 0)) return {}
  const percent = Math.min(100, Math.max(1, Math.round(fraction * 100)))
  return { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(percent) }
}

/**
 * Build the subprocess env for a send.
 *
 * Allowlisted parent vars + child telemetry + the `sendOptions.env` overlay.
 * Provider credentials remain spec-authoritative, while network proxy vars
 * come only from a Rust-host-marked process policy; the renderer cannot
 * introduce a per-session proxy override. On macOS, Claude's hard-coded /tmp
 * base is redirected to the app's writable per-user temp directory; an
 * explicit session overlay remains authoritative.
 *
 * The telemetry block sits BETWEEN the allowlist and the overlay: it is a host
 * decision, so it beats whatever leaked through the allowlist, and the
 * spec-approved overlay still beats it — a resolver that deliberately sets an
 * OTel variable stays authoritative. The person's compaction settings follow
 * the overlay, so an account env cannot quietly override them. The managed
 * proxy block is applied last because routing is a host policy rather than a
 * session credential.
 *
 */
export function buildSubprocessEnv(
  sendOptions: SendOptions | undefined,
  parentEnv = process.env,
  telemetry: Pick<TelemetrySession, "otlp" | "environment"> = telemetrySession
): NodeJS.ProcessEnv {
  const retry = unattendedRetryPolicy(sendOptions)
  const retryEnv: NodeJS.ProcessEnv = retry
    ? {
        CLAUDE_CODE_RETRY_WATCHDOG: "1",
        CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS: String(retry.maxWaitMs),
        ...(retry.usageLimitRecheckMs === undefined
          ? {}
          : {
              CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS: String(retry.usageLimitRecheckMs),
            }),
      }
    : {}
  // Raw env input must not enable, extend or tune hidden retries around the
  // typed policy and the sidecar's independent wall-clock deadline.
  const stripRetry = (env: NodeJS.ProcessEnv) =>
    Object.fromEntries(
      Object.entries(env).filter(([name]) => !/^CLAUDE_CODE_RETRY_WATCHDOG/i.test(name))
    )
  parentEnv = stripRetry(parentEnv)
  const rawOverlay = stripRetry(sendOptions?.env ?? {})
  const claudeTempEnv =
    process.platform === "darwin" && typeof parentEnv.TMPDIR === "string" && parentEnv.TMPDIR !== ""
      ? { CLAUDE_CODE_TMPDIR: parentEnv.TMPDIR }
      : {}
  // The renderer is not allowed to select a one-off proxy or shuttle proxy
  // credentials back into the sidecar. Only the Rust host can mark the
  // process-level proxy env as managed; those values then apply to every
  // frozen execution and override any renderer-provided proxy keys.
  const overlay = Object.fromEntries(
    Object.entries(rawOverlay).filter(([name]) => !PROXY_ENV_RE.test(name))
  )
  const managedProxy: NodeJS.ProcessEnv = {}
  if (parentEnv[MANAGED_PROXY_MARKER] === "1") {
    for (const [name, value] of Object.entries(parentEnv)) {
      if (PROXY_ENV_RE.test(name) && typeof value === "string" && value !== "") {
        managedProxy[name] = value
      }
    }
  }
  const base: NodeJS.ProcessEnv = {}
  for (const name of Object.keys(parentEnv)) {
    if (!ENV_ALLOWLIST.has(name)) continue
    const value = parentEnv[name]
    if (typeof value === "string") base[name] = value
  }
  return {
    ...base,
    ...childTelemetryEnv(sendOptions, telemetry),
    ...claudeTempEnv,
    ...overlay,
    ...claudeCompactionEnv(sendOptions),
    ...managedProxy,
    ...retryEnv,
  }
}

/**
 * Route-derived env additions (ADR-0090): a gateway-routed spec injects ONLY
 * the local endpoint + the ticket secret (which the caller placed into
 * `sendOptions.env.ANTHROPIC_API_KEY`); a direct spec passes through the
 * ephemeral credentials already resolved into `sendOptions.env`. This helper
 * validates the invariant rather than adding values: a gateway route whose
 * overlay smuggles a non-local ANTHROPIC_BASE_URL is a spec violation.
 *
 */
export function validateRouteEnv(sendOptions: SendOptions | undefined) {
  const execution = sendOptions?.execution
  if (!execution) return { ok: true }
  if (execution.route?.kind !== "gateway") return { ok: true }
  const overlayBase = sendOptions?.env?.ANTHROPIC_BASE_URL
  if (overlayBase && overlayBase !== execution.route.endpoint) {
    return {
      ok: false,
      reason: `gateway route env mismatch: ANTHROPIC_BASE_URL must be the ticket endpoint`,
    }
  }
  return { ok: true }
}
