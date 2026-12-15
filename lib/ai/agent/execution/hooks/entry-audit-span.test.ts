import { setAgentTraceWriter } from "@cognia/agent-trace/emitter"
import type { HookEntryAudit } from "@cognia/hooks-kernel"
import { emitHookAuditSpan, emitHookEntrySpans } from "./entry-audit-span"

interface Written {
  sessionId: string
  toolName: string
  status: string
  errorType?: string
  errorMessage?: string
  durationMs: number
  events: { name: string; attributes: Record<string, unknown> }[]
}

function capture(run: () => void): Written[] {
  const written: Written[] = []
  setAgentTraceWriter((span) => {
    written.push(span as unknown as Written)
  })
  try {
    run()
  } finally {
    setAgentTraceWriter(null)
  }
  return written
}

describe("emitHookAuditSpan", () => {
  it("lands a block as a hook_blocked span with the record's fields", () => {
    const [span] = capture(() =>
      emitHookAuditSpan({
        sessionId: "s1",
        hookEvent: "PreToolUse",
        provider: "claude",
        entryId: "hk_1",
        stage: "ran",
        result: "blocked",
        effect: "applied",
        latencyMs: 7,
        budgetWaitMs: 2,
        handlerResult: "failed",
        redacted: false,
        blockReason: "no",
      })
    )
    expect(span).toMatchObject({
      sessionId: "s1",
      toolName: "PreToolUse",
      status: "error",
      errorType: "hook_blocked",
      errorMessage: "no",
      durationMs: 7,
    })
    expect(span!.events[0]).toMatchObject({
      name: "hook.audit",
      attributes: {
        entryId: "hk_1",
        stage: "ran",
        budgetWaitMs: 2,
        handlerResult: "failed",
        provider: "claude",
        result: "blocked",
        effect: "applied",
        redacted: false,
      },
    })
  })

  it("marks a block without text, and a failure, as errors; anything else ok", () => {
    const spans = capture(() => {
      emitHookAuditSpan({ sessionId: "", hookEvent: "Stop", result: "blocked" })
      emitHookAuditSpan({ sessionId: "s", hookEvent: "Stop", result: "failed", failure: "exit" })
      emitHookAuditSpan({ sessionId: "s", hookEvent: "Stop", stage: "unmatched" })
    })
    expect(spans[0]).toMatchObject({ sessionId: "hook-runtime", errorType: "hook_blocked" })
    expect(spans[0]).not.toHaveProperty("errorMessage")
    expect(spans[1]).toMatchObject({ status: "error", errorType: "hook_error" })
    expect(spans[2]).toMatchObject({ status: "ok" })
    expect(spans[2]).not.toHaveProperty("errorType")
  })

  it("never throws when the trace writer does", () => {
    setAgentTraceWriter(() => {
      throw new Error("disk full")
    })
    try {
      expect(() => emitHookAuditSpan({ sessionId: "s", hookEvent: "Stop" })).not.toThrow()
    } finally {
      setAgentTraceWriter(null)
    }
  })
})

describe("emitHookEntrySpans", () => {
  it("lands each Host record with its policy class and without its origin", () => {
    const records: HookEntryAudit[] = [
      {
        entryId: "hk_a",
        event: "PostToolUse",
        stage: "unmatched",
        source: "managed",
        origin: "/etc/claude-code/managed-settings.json",
        handlerType: "command",
        unmatchedBy: "toolKinds",
      },
      {
        entryId: "hk_b",
        event: "PostToolUse",
        stage: "skipped",
        source: "builtin",
        handlerType: "prompt",
        skippedBecause: "unavailable",
        result: "blocked",
        effect: "observed",
      },
    ]
    const spans = capture(() => emitHookEntrySpans("s1", "host", records))
    expect(spans.map((span) => span.events[0]!.attributes)).toEqual([
      {
        entryId: "hk_a",
        stage: "unmatched",
        handlerType: "command",
        source: "managed",
        policyClass: "managed",
        provider: "host",
        unmatchedBy: "toolKinds",
      },
      {
        entryId: "hk_b",
        stage: "skipped",
        handlerType: "prompt",
        source: "builtin",
        policyClass: "managed",
        provider: "host",
        skippedBecause: "unavailable",
        result: "blocked",
        effect: "observed",
      },
    ])
    expect(JSON.stringify(spans)).not.toContain("managed-settings.json")
    expect(spans[1]).toMatchObject({ status: "error", errorType: "hook_blocked" })
  })
})

it("keeps the Node hook command runner out of the renderer import graph", () => {
  expect(require.cache[require.resolve("@cognia/hooks-kernel/command")]).toBeUndefined()
})

it("expands a compact unmatched record to one span per stable ID", () => {
  const ids = Array.from({ length: 500 }, (_, i) => "hk_" + i)
  const spans = capture(() =>
    emitHookAuditSpan({
      sessionId: "s",
      hookEvent: "Stop",
      stage: "unmatched",
      entryId: ids[0]!,
      additionalEntryIds: ids.slice(1),
    })
  )
  expect(spans.map((span) => span.events[0]!.attributes.entryId)).toEqual(ids)
})
