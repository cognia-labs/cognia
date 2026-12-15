/** ADR-0188 D13. Both CLI HTTP proxies use the gateway reserve/settle lane.
 * Keep the account and host lazy: listing models and counting tokens never open either. */
import { randomUUID } from "node:crypto"
import type { ServerResponse } from "node:http"
import { StringDecoder } from "node:string_decoder"
import { setTimeout as sleep } from "node:timers/promises"
import type { RawUsage } from "@cognia/router-fusion"
import { routerFusionGate } from "@/lib/router-fusion/gate/feature-gate"
import { dispatchRouterFusionPassthroughCommand } from "@/lib/router-fusion/gate/passthrough-bridge"

export interface ProxyAttempt {
  observe(chunk: Buffer): void
  /** No status means the answer was interrupted. The first terminal event wins. */
  finish(status?: number): Promise<void>
}

type Reserve = (
  providerId: string,
  body: string,
  response: ServerResponse
) => Promise<ProxyAttempt | null>
function bypass(response: ServerResponse) {
  response.setHeader("x-cognia-ledger", "bypassed")
  return null
}

export async function openProxyLedger(response: ServerResponse): Promise<Reserve | null> {
  try {
    const { cliStoreMayHoldRows, ensureCliDb } = await import("./db/bootstrap")
    if (!cliStoreMayHoldRows("settings")) return null
    const db = await ensureCliDb()
    const { currentRouterFusionGateSettings } =
      await import("@/lib/router-fusion/gate/current-settings")
    const settings = await currentRouterFusionGateSettings()
    const gate = routerFusionGate(settings, "gatewayPassthroughLedger")
    if (gate === "off") return null
    if (gate === "tripped" || db.mode !== "writer" || !(await db.ensureFusionSnapshot?.()))
      return bypass(response)
    return async (providerId, body, res) => {
      let payload: Record<string, unknown> | null
      try {
        payload = JSON.parse(body)
      } catch {
        payload = null
      }
      if (typeof payload?.model !== "string" || !payload.model) {
        res.writeHead(400, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: { message: "A model is required for a metered request" } }))
        return null
      }
      const reserved = await dispatchRouterFusionPassthroughCommand(
        "router_fusion_passthrough_reserve",
        {
          requestId: randomUUID(),
          attempt: 0,
          providerId,
          modelId: payload.model,
          requestedModel: payload.model,
          keyName: "Cognia CLI",
          estimatedInputTokens: Math.ceil(Buffer.byteLength(body) / 4),
          maxOutputTokens:
            payload.max_completion_tokens ?? payload.max_output_tokens ?? payload.max_tokens,
        },
        { settings }
      )
      if (reserved.status === "refused") {
        res.writeHead(/BUDGET|LIMIT/.test(reserved.code) ? 402 : 403, {
          "content-type": "application/json",
        })
        res.end(
          JSON.stringify({
            error: { code: reserved.code, message: "Router + Fusion refused this request" },
          })
        )
        return null
      }
      if (reserved.status !== "ledgered" || !reserved.runId || !reserved.attemptId)
        return bypass(res)
      const { runId, attemptId } = reserved
      const settle = async (result: Record<string, unknown>) => {
        // The gateway accepts late delivery for this attempt ID exactly once.
        // Match its three attempts and exponential backoff (ADR-0188 D13).
        const payload = { runId, attemptId, final: true, ...result }
        for (let delivery = 0; delivery < 3; delivery++) {
          if (delivery > 0) await sleep(500 * 2 ** (delivery - 1))
          const outcome = await dispatchRouterFusionPassthroughCommand(
            "router_fusion_passthrough_settle",
            payload,
            { settings }
          )
          if (outcome.status !== "ledgered") continue
          try {
            await db.flush()
          } catch {
            console.warn("[cli] Passthrough settlement could not be persisted")
          }
          return
        }
        console.warn("[cli] Passthrough settlement unavailable after three attempts")
      }
      // A reservation in fake-indexeddb alone would vanish on process exit.
      try {
        await db.flush()
        if (db.mode !== "writer") throw new Error("CLI writer lock lost")
      } catch {
        await settle({ outcome: "failed", errorClass: "not_sent" })
        return bypass(res)
      }
      if (res.destroyed || res.writableEnded) {
        await settle({ outcome: "failed", errorClass: "not_sent" })
        return null
      }
      res.setHeader("x-cognia-ledger", "ledgered")
      res.setHeader("x-cognia-run-id", runId)
      res.setHeader("x-cognia-attempts", "1")
      return observeProxyAnswer(payload.stream === true, settle)
    }
  } catch {
    return bypass(response)
  }
}

function tokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** Read usage only. SSE text never accumulates, even when a code point spans chunks. */
export function observeProxyAnswer(
  stream: boolean,
  settle: (result: Record<string, unknown>) => Promise<void>
): ProxyAttempt {
  const decoder = new StringDecoder("utf8")
  let buffer = ""
  // Cap the accounting copy only. Long single-line payloads or binary bodies
  // must still reach the caller without retaining a second unlimited copy.
  const maxPendingChars = 16 * 1024 * 1024
  let discarded = false
  let terminal = false
  let failed = false
  let stopped: Promise<void> | undefined
  let input: number | undefined,
    output: number | undefined,
    cacheRead: number | undefined,
    cacheWrite: number | undefined
  function read(text: string) {
    if (text === "[DONE]") {
      terminal = true
      return
    }
    let event
    try {
      event = JSON.parse(text)
    } catch {
      return
    }
    if (!event) return
    if (event.type === "error" || event.type === "response.failed" || event.error) failed = true
    if (["message_stop", "response.completed", "response.incomplete"].includes(event.type))
      terminal = true
    const usage = event.usage ?? event.message?.usage ?? event.response?.usage
    if (!usage) return
    const read = tokens(usage.cache_read_input_tokens)
    const write = tokens(usage.cache_creation_input_tokens)
    cacheRead =
      read ??
      tokens(usage.prompt_tokens_details?.cached_tokens) ??
      tokens(usage.input_tokens_details?.cached_tokens) ??
      cacheRead
    cacheWrite = write ?? cacheWrite
    const raw = tokens(usage.input_tokens) ?? tokens(usage.prompt_tokens)
    // Anthropic's wire input excludes cache tokens. The gateway expects inclusive counts.
    if (raw !== undefined) input = raw + (read ?? 0) + (write ?? 0)
    output = tokens(usage.output_tokens) ?? tokens(usage.completion_tokens) ?? output
  }
  function data(line: string) {
    if (line.startsWith("data:")) read(line.slice(5).trim())
  }
  return {
    observe(chunk) {
      if (discarded || stopped) return
      buffer += decoder.write(chunk)
      if (buffer.length > maxPendingChars) {
        discarded = true
        buffer = ""
        return
      }
      if (stream) {
        const lines = buffer.split("\n")
        buffer = lines.pop()!
        for (const line of lines) data(line)
      }
    },
    finish(status) {
      if (stopped) return stopped
      buffer += decoder.end()
      if (stream) data(buffer)
      else read(buffer)
      const usage: RawUsage | null =
        input !== undefined && output !== undefined
          ? {
              inputTokens: input,
              outputTokens: output,
              ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
              ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
            }
          : null
      if (
        status === undefined ||
        (status < 400 && (discarded || (stream && (failed || !terminal))))
      ) {
        return (stopped = settle({ outcome: "unknown", reason: "stream_interrupted" }))
      }
      if (status >= 400 || failed) {
        const errorClass =
          status === 429
            ? "rate_limited"
            : status === 401 || status === 403
              ? "auth"
              : status >= 500 || failed
                ? "server_error"
                : "invalid_request"
        return (stopped = settle({ outcome: "failed", errorClass, usage }))
      }
      return (stopped = settle({ outcome: "succeeded", usage }))
    },
  }
}
