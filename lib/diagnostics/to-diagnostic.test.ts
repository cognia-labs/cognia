import { createDiagnostic } from "@cognia/diagnostics"
import { CommandInvokeError } from "@/lib/tauri/command-error"
import { CompanionError } from "@/lib/tauri/transport-companion"
import { AgentHostUnavailableError } from "@/lib/ai/agent/execution/agent-execution-service"

import { diagnosticFromCode, diagnosticSourceForModule, toDiagnostic } from "./to-diagnostic"

const now = () => 1_700_000_000_000
const ctx = { source: "chat" as const, now, id: "d1" }

describe("toDiagnostic — structure before text", () => {
  it.each(["personal_visibility_changed", "personal_history_context_changed"])(
    "keeps %s out of the primary UI and notification message",
    (reason) => {
      for (const error of [new Error(reason), { code: reason, message: reason }, reason]) {
        const out = toDiagnostic(error, {
          ...ctx,
          meta: { sessionId: "s1", extra: { preserved: true } },
        })
        expect(out.code).toBe("dispatchFailed")
        expect(out.message).toBe("")
        expect(out.retryable).toBe(true)
        expect(out.meta).toEqual({
          sessionId: "s1",
          extra: { preserved: true, personalHistoryReason: reason },
        })
      }
    }
  )

  it("passes an existing diagnostic through, merging extra context", () => {
    const existing = createDiagnostic("timeout", { source: "provider", now, id: "orig" })
    const out = toDiagnostic(existing, { ...ctx, meta: { sessionId: "s1" } })
    expect(out.id).toBe("orig")
    expect(out.code).toBe("timeout")
    expect(out.meta).toEqual({ sessionId: "s1" })
  })

  it("returns an already-classified diagnostic untouched when there is nothing to merge", () => {
    const existing = createDiagnostic("timeout", { source: "provider", now, id: "orig" })
    expect(toDiagnostic(existing, { source: "chat", now })).toBe(existing)
  })

  it("recognises a typed execution error before looking at its message", () => {
    const out = toDiagnostic(new AgentHostUnavailableError("host-1"), ctx)
    expect(out.code).toBe("hostUnavailable")
    expect(out.detail).toContain("AgentHostUnavailableError")
  })

  it("recognises a decoded Tauri rejection and keeps its retryability", () => {
    const err = new CommandInvokeError({
      code: "sidecar_error",
      message: "died",
      retryable: true,
      structured: true,
    })
    const out = toDiagnostic(err, ctx)
    expect(out.code).toBe("sidecarExited")
    expect(out.retryable).toBe(true)
  })

  it("recognises a raw dispatch envelope", () => {
    const out = toDiagnostic(
      { code: "rejection-cycle", message: "loop", retryable: false },
      { ...ctx, source: "plugin" }
    )
    expect(out.code).toBe("dispatchRejectedCycle")
  })

  it("prefers the dispatch envelope over the command envelope on an ambiguous shape", () => {
    // A dispatch envelope satisfies the command-envelope duck test too; checking
    // the looser one first would swallow every dispatch failure.
    const out = toDiagnostic({ code: "budget-exhausted", message: "spent", retryable: false }, ctx)
    expect(out.code).toBe("budgetExhausted")
  })

  it("recognises a bare command envelope", () => {
    const out = toDiagnostic(
      { code: "task_not_found", message: "gone" },
      { ...ctx, source: "tauri" }
    )
    expect(out.code).toBe("notFound")
    expect(out.retryable).toBe(false)
  })
})

describe("toDiagnostic — text fallback", () => {
  it("classifies a transport error through the parsers", () => {
    const out = toDiagnostic(new Error("connect ECONNREFUSED 127.0.0.1:1234"), ctx)
    expect(out.code).toBe("connectionRefused")
    expect(out.message).toContain("ECONNREFUSED")
  })

  it("classifies an HTTP status through the parsers", () => {
    const out = toDiagnostic(new Error("HTTPError 429: rate_limit_error"), ctx)
    expect(out.code).toBe("rateLimited")
  })

  it("falls through to the provider classifier for shapes the parsers miss", () => {
    // "prompt is too long" carries no status code and no transport keyword, so
    // only the provider classifier recognises it.
    const out = toDiagnostic(new Error("prompt is too long: 224864 tokens > 200000 maximum"), {
      ...ctx,
      source: "provider",
    })
    expect(out.code).toBe("contextWindowExceeded")
  })

  it("lets a real HTTP status rescue an otherwise unclassifiable message", () => {
    const out = toDiagnostic(new Error("upstream said no"), {
      ...ctx,
      source: "provider",
      meta: { httpStatus: 503 },
    })
    expect(out.code).toBe("serverError")
    expect(out.meta?.httpStatus).toBe(503)
  })

  it("classifies a rejected API key as unauthorized with a way to the credentials", () => {
    // The phone's direct-fetch turn ends with only the provider's text; before
    // it threaded the status, this wording fell through to `unknown`.
    const byText = toDiagnostic("API key is invalid.", { ...ctx, source: "provider" })
    expect(byText.code).toBe("unauthorized")
    expect(byText.actions).toContainEqual({ kind: "open-settings", section: "ai-connections" })

    // Any wording at all, once the real 401 rides along.
    const byStatus = toDiagnostic("the provider refused the request", {
      ...ctx,
      source: "provider",
      meta: { httpStatus: 401 },
    })
    expect(byStatus.code).toBe("unauthorized")
  })

  it("turns a real Retry-After into a countdown action", () => {
    const out = toDiagnostic(new Error("slow down"), {
      ...ctx,
      source: "provider",
      meta: { httpStatus: 429, retryAfterMs: 30_000 },
    })
    expect(out.code).toBe("rateLimited")
    expect(out.actions[0]).toEqual({ kind: "wait-and-retry", retryAfterMs: 30_000 })
  })

  it("keeps the message and stack when nothing recognises it", () => {
    const err = new Error("something nobody has seen before")
    const out = toDiagnostic(err, ctx)
    expect(out.code).toBe("unknown")
    expect(out.message).toContain("something nobody has seen before")
    expect(out.detail).toBe(err.stack)
  })

  it("handles non-Error throws without a stack", () => {
    const out = toDiagnostic("just a string", ctx)
    expect(out.code).toBe("unknown")
    expect(out.detail).toBeUndefined()
  })

  it("survives null and undefined", () => {
    expect(toDiagnostic(null, ctx).code).toBe("unknown")
    expect(toDiagnostic(undefined, ctx).code).toBe("unknown")
  })

  it("stamps the caller's source and context meta on every path", () => {
    const out = toDiagnostic(new Error("boom"), {
      ...ctx,
      source: "agent-team",
      meta: { sessionId: "s9" },
    })
    expect(out.source).toBe("agent-team")
    expect(out.meta).toEqual({ sessionId: "s9" })
  })

  it("omits meta entirely when there is nothing to record", () => {
    expect(toDiagnostic(new Error("boom"), ctx).meta).toBeUndefined()
  })
})

describe("diagnosticFromCode", () => {
  it("builds directly from a known code without classifying", () => {
    const out = diagnosticFromCode("teamMissing", {
      source: "agent-team",
      message: "team-7",
      now,
      id: "d1",
    })
    expect(out.code).toBe("teamMissing")
    expect(out.message).toBe("team-7")
  })

  it("degrades an unrecognised code instead of throwing", () => {
    expect(diagnosticFromCode("not-a-code", { source: "chat", now, id: "d1" }).code).toBe("unknown")
  })
})

describe("toDiagnostic — multi-tenant Host refusals", () => {
  it("reads a CompanionError's Host code instead of treating it as a dispatch envelope", () => {
    const err = new CompanionError({
      code: "execution_isolation_unavailable",
      message: "execution_isolation_unavailable",
      retryable: false,
    })
    const out = toDiagnostic(err, ctx)
    expect(out.code).toBe("executionUnavailable")
    expect(out.retryable).toBe(false)
  })

  it("reads a raw problem document, whose text is in detail", () => {
    const out = toDiagnostic(
      { code: "host_data_unpartitioned", detail: "host_data_unpartitioned", status: 403 },
      ctx
    )
    expect(out.code).toBe("hostDataUnavailable")
    expect(out.message).toBe("host_data_unpartitioned")
  })

  it("reads a command envelope and maps permission refusals to forbidden", () => {
    expect(
      toDiagnostic({ code: "workspace_unresolved", message: "no workspace", retryable: false }, ctx)
        .code
    ).toBe("workspaceUnresolved")
    expect(toDiagnostic({ code: "credential_use_forbidden", message: "m" }, ctx).code).toBe(
      "forbidden"
    )
  })

  it("leaves other envelopes to their own adapters", () => {
    const out = toDiagnostic({ code: "budget-exhausted", message: "spent", retryable: false }, ctx)
    expect(out.code).toBe("budgetExhausted")
  })

  it("classifies official_quota_protection with countdown action and cost_budget_exceeded as budgetExhausted", () => {
    const now = () => 1_765_000_000_000
    const quota = toDiagnostic(new Error("official_quota_protection"), {
      source: "chat",
      now,
      meta: { extra: { quotaWindow: "five_hour", resetAt: now() + 60_000 } },
    })
    expect(quota.code).toBe("officialQuotaProtection")
    expect(quota.severity).toBe("warning")
    expect(quota.actions).toEqual(
      expect.arrayContaining([
        { kind: "wait-and-retry", retryAfterMs: 60_000 },
        { kind: "open-settings", section: "subscription" },
        { kind: "retry-fallback-provider" },
      ])
    )

    const budget = toDiagnostic(new Error("cost_budget_exceeded"), { source: "chat", now })
    expect(budget.code).toBe("budgetExhausted")
  })

  it("classifies raw RFC 9457 Problem documents directly and preserves httpStatus + retryAfterMs", () => {
    const problem = {
      type: "https://cognia.dev/problems/rate_limited",
      title: "Too Many Requests",
      status: 429,
      detail: "Too many RPC requests",
      code: "rate_limited",
      requestId: "req-1",
      retryable: true,
      details: { retryAfterSeconds: 12 },
    }
    const out = toDiagnostic(problem, ctx)
    expect(out.code).toBe("rateLimited")
    expect(out.retryable).toBe(true)
    expect(out.message).toBe("Too many RPC requests")
    expect(out.meta?.httpStatus).toBe(429)
    expect(out.meta?.retryAfterMs).toBe(12_000)
    expect(out.actions[0]).toEqual({ kind: "wait-and-retry", retryAfterMs: 12_000 })
  })

  it("classifies CompanionError with canonical Problem codes instead of falling through dispatch as unknown", () => {
    const err = new CompanionError({
      code: "upgrade_required",
      message: "Host update needed",
      retryable: false,
    })
    const out = toDiagnostic(err, ctx)
    expect(out.code).toBe("hostUpdateRequired")
    expect(out.retryable).toBe(false)
    expect(out.message).toBe("Host update needed")
  })

  it("maps structured logger module prefixes to canonical DiagnosticSource values", () => {
    expect(diagnosticSourceForModule("chat:stream")).toBe("chat")
    expect(diagnosticSourceForModule("plugins.runtime")).toBe("plugin")
    expect(diagnosticSourceForModule("workflows-engine")).toBe("workflow")
    expect(diagnosticSourceForModule("connectors:lark")).toBe("connector")
    expect(diagnosticSourceForModule("native.ipc")).toBe("tauri")
    expect(diagnosticSourceForModule("db:dexie")).toBe("storage")
    expect(diagnosticSourceForModule("ai.provider")).toBe("provider")
    expect(diagnosticSourceForModule("execution:turn")).toBe("execution")
    expect(diagnosticSourceForModule("unrecognized:mod")).toBe("unknown")
    expect(diagnosticSourceForModule("")).toBe("unknown")
  })
})
