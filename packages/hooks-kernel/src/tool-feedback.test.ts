/** @jest-environment node */
import { HOOK_PII_BLOCK_REASON } from "./outbound"
import { appendHookFeedback, piiSafeHookDecision, postToolHookFeedback } from "./tool-feedback"

describe("piiSafeHookDecision", () => {
  it("passes a clean decision through and keeps nothing for no decision", () => {
    const decision = { warnings: [], additionalContext: "lint is clean", updatedInput: { a: 1 } }
    expect(piiSafeHookDecision(decision)).toEqual(decision)
    expect(piiSafeHookDecision(null)).toBeNull()
  })

  it("blocks a decision whose model-visible fields carry PII and drops its context and rewrites", () => {
    const decision = piiSafeHookDecision({
      warnings: ["w"],
      additionalContext: "card 4111 1111 1111 1111",
      updatedToolOutput: "card 4111 1111 1111 1111",
      updatedInput: { note: "ok" },
      permissionDecision: "allow",
    })
    expect(decision).toMatchObject({
      block: HOOK_PII_BLOCK_REASON,
      additionalContext: undefined,
      updatedInput: undefined,
      updatedToolOutput: undefined,
      warnings: ["w"],
    })
  })

  it("redacts the warnings, which name a hook's stderr", () => {
    const decision = piiSafeHookDecision({
      warnings: ["hook exited with code 1: no token for alice@example.com"],
    })
    expect(JSON.stringify(decision)).not.toContain("alice@example.com")
    expect(decision?.warnings[0]).toMatch(/^hook exited with code 1: no token for /)
  })
})

describe("postToolHookFeedback", () => {
  it("reads a block as feedback and joins it with the context", () => {
    expect(
      postToolHookFeedback({ warnings: [], block: "tests fail", additionalContext: "see CI" })
    ).toBe("Hook feedback: tests fail\n\nsee CI")
    expect(postToolHookFeedback({ warnings: [], additionalContext: "  " })).toBeUndefined()
    expect(postToolHookFeedback({ warnings: [] })).toBeUndefined()
  })
})

describe("appendHookFeedback", () => {
  it("keeps the output's shape", () => {
    expect(appendHookFeedback("out", "note")).toBe("out\n\nnote")
    expect(
      appendHookFeedback({ content: [{ type: "text", text: "a" }], isError: true }, "note")
    ).toEqual({
      content: [
        { type: "text", text: "a" },
        { type: "text", text: "note" },
      ],
      isError: true,
    })
    expect(appendHookFeedback({ ok: true }, "note")).toBe('{"ok":true}\n\nnote')
    expect(appendHookFeedback(undefined, "note")).toBe("null\n\nnote")
  })
})

it("drops both copies of a sensitive permission reason from a gated decision", () => {
  const reason = "alice@example.com"
  const safe = piiSafeHookDecision({
    warnings: [],
    permissionDecision: "ask",
    permissionDecisionReason: reason,
    sdkOutput: {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason: reason,
      },
    },
  })
  expect(safe?.block).toBe(HOOK_PII_BLOCK_REASON)
  expect(JSON.stringify(safe)).not.toContain(reason)
})
