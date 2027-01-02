/**
 * Spec-side control of the desktop mock Anthropic server booted by
 * `tests/e2e/global-setup.ts`. The Tauri sidecar reaches that server over
 * `ANTHROPIC_BASE_URL` (see `helpers/tauri-cdp-launch.ts`); these helpers reach
 * the SAME instance over HTTP from the Playwright node process, so a Tauri chat
 * spec can drive the real compose → sidecar → stream → render path through an
 * error or slow-stream scenario instead of the default `echo`.
 *
 * Always pair `setAnthropicScenario(...)` with `resetAnthropic()` in
 * `afterEach` — the instance is shared across desktop tests.
 */

import type { MessagesScenario, RedactedMessagesHit } from "../mocks/anthropic/server"

// In a mixed run the browser and mobile workers keep the default echo server.
export function desktopAnthropicEndpoint(): string | undefined {
  return process.env.E2E_TAURI_ANTHROPIC_BASE_URL ?? process.env.E2E_ANTHROPIC_BASE_URL
}

function baseUrl(): string {
  const url = desktopAnthropicEndpoint()
  if (!url) {
    throw new Error(
      "E2E_ANTHROPIC_BASE_URL not set — global-setup must boot the mock Anthropic server " +
        "(don't run with PLAYWRIGHT_NO_GLOBAL_SETUP=1 for chat specs)."
    )
  }
  return url.replace(/\/+$/, "")
}

async function control(
  action: "messages-scenario" | "reset" | "requests",
  scenario?: MessagesScenario
) {
  const base = baseUrl()
  const token = process.env.E2E_ANTHROPIC_CONTROL_TOKEN
  const headers = new Headers()
  if (token) {
    const url = new URL(base)
    if (
      !["http:", "https:"].includes(url.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    ) {
      throw new Error("Authenticated Anthropic mock controls require a loopback endpoint")
    }
    headers.set("x-cognia-control-token", token)
  }
  if (scenario) headers.set("content-type", "application/json")
  const res = await fetch(`${base}/__control/${action}`, {
    method: action === "requests" ? "GET" : "POST",
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
    headers,
    body: scenario && JSON.stringify(scenario),
  })
  if (!res.ok) throw new Error(`Anthropic mock ${action} failed: HTTP ${res.status}`)
  return res.json()
}

export async function setAnthropicScenario(scenario: MessagesScenario): Promise<void> {
  await control("messages-scenario", scenario)
}

export async function resetAnthropic(): Promise<void> {
  await control("reset")
}

export async function readAnthropicRequests(): Promise<{
  count: number
  hits: RedactedMessagesHit[]
}> {
  return control("requests")
}
