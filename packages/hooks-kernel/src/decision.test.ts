/** @jest-environment node */
import {
  extractDecision,
  firstNonEmptyLine,
  foldOutcomes,
  mergeOutcome,
  parseZeroExitOutput,
} from "./decision"
import type { HookDecision } from "./types"

describe("extractDecision", () => {
  it("reads permissionDecision deny, nested or top-level", () => {
    expect(extractDecision({ permissionDecision: "deny", decisionReason: "nope" }).block).toBe(
      "nope"
    )
    expect(
      extractDecision({
        hookSpecificOutput: { permissionDecision: "block", permissionDecisionReason: "policy" },
      }).block
    ).toBe("policy")
    expect(extractDecision({ permissionDecision: "deny" }).block).toBe(
      "hook returned permissionDecision=deny"
    )
  })

  it("reads the legacy decision=block", () => {
    expect(extractDecision({ decision: "block", reason: "stop" }).block).toBe("stop")
    expect(extractDecision({ decision: "block" }).block).toBe("hook returned decision=block")
  })

  it("reads ask, allow, context and mutations", () => {
    expect(extractDecision({ permissionDecision: "ask" }).permissionDecision).toBe("ask")
    expect(extractDecision({ permissionDecision: "allow" }).permissionDecision).toBe("allow")
    expect(extractDecision({ permissionDecision: "defer" }).permissionDecision).toBe("defer")
    // A rewrite alone carries no decision.
    expect(extractDecision({ updatedInput: { command: "ls" } }).permissionDecision).toBeUndefined()
    expect(extractDecision({ additionalContext: "hi" }).additionalContext).toBe("hi")
    expect(extractDecision({ updatedInput: { command: "ls" } }).updatedInput).toEqual({
      command: "ls",
    })
    expect(extractDecision({ updatedToolOutput: "patched" }).updatedToolOutput).toBe("patched")
    expect(extractDecision({ updatedMCPToolOutput: "mcp" }).updatedToolOutput).toBe("mcp")
  })

  it("keeps the SDK's own structured output beside the decision", () => {
    const out = extractDecision({
      continue: false,
      stopReason: "done",
      hookSpecificOutput: { hookEventName: "Stop", additionalContext: "x" },
    })
    expect(out.sdkOutput).toEqual({
      continue: false,
      stopReason: "done",
      hookSpecificOutput: { hookEventName: "Stop", additionalContext: "x" },
    })
  })

  it("answers nothing for a value that is not an object", () => {
    expect(extractDecision(null)).toEqual({})
    expect(extractDecision("deny")).toEqual({})
  })
})

describe("parseZeroExitOutput", () => {
  it("allows on empty output, decides on JSON, takes plain text as context", () => {
    expect(parseZeroExitOutput("")).toEqual({})
    expect(parseZeroExitOutput("   ")).toEqual({})
    expect(parseZeroExitOutput('{"additionalContext":"x"}').additionalContext).toBe("x")
    expect(parseZeroExitOutput("just text").additionalContext).toBe("just text")
  })
})

describe("firstNonEmptyLine", () => {
  it("skips blank lines and trims", () => {
    expect(firstNonEmptyLine("\n  \n  first \nsecond")).toBe("first")
    expect(firstNonEmptyLine("")).toBeUndefined()
    expect(firstNonEmptyLine(undefined)).toBeUndefined()
  })
})

describe("mergeOutcome", () => {
  it("keeps the first block, concatenates contexts, takes the last mutation", () => {
    const dec: HookDecision = { warnings: [] }
    mergeOutcome(dec, { additionalContext: "a" })
    mergeOutcome(dec, { additionalContext: "b" })
    expect(dec.additionalContext).toBe("a\n\nb")
    mergeOutcome(dec, { block: "first" })
    mergeOutcome(dec, { block: "second" })
    expect(dec.block).toBe("first")
    mergeOutcome(dec, { updatedInput: { a: 1 } })
    mergeOutcome(dec, { updatedInput: { a: 2 } })
    expect(dec.updatedInput).toEqual({ a: 2 })
    mergeOutcome(dec, { warning: "w1" })
    expect(dec.warnings).toEqual(["w1"])
  })

  it("lets ask outrank allow in either order", () => {
    const up: HookDecision = { warnings: [] }
    mergeOutcome(up, { permissionDecision: "allow" })
    mergeOutcome(up, { permissionDecision: "ask" })
    expect(up.permissionDecision).toBe("ask")
    const down: HookDecision = { warnings: [] }
    mergeOutcome(down, { permissionDecision: "ask" })
    mergeOutcome(down, { permissionDecision: "allow" })
    expect(down.permissionDecision).toBe("ask")
  })

  it("follows Claude Code's precedence defer > ask > allow in any order", () => {
    const orders: Array<Array<"allow" | "ask" | "defer">> = [
      ["allow", "ask", "defer"],
      ["defer", "ask", "allow"],
      ["ask", "defer", "allow"],
    ]
    for (const order of orders) {
      const dec: HookDecision = { warnings: [] }
      for (const permissionDecision of order) mergeOutcome(dec, { permissionDecision })
      expect(dec.permissionDecision).toBe("defer")
    }
  })

  it("adds no decision when hooks only rewrite the input", () => {
    const dec: HookDecision = { warnings: [] }
    mergeOutcome(dec, { updatedInput: { command: "ls" } })
    mergeOutcome(dec, { updatedInput: { command: "ls -la" } })
    expect(dec.permissionDecision).toBeUndefined()
    expect(dec.updatedInput).toEqual({ command: "ls -la" })
    mergeOutcome(dec, { permissionDecision: "ask" })
    expect(dec.permissionDecision).toBe("ask")
  })

  it("keeps an earlier continue=false through a later SDK output", () => {
    const dec: HookDecision = { warnings: [] }
    mergeOutcome(dec, { sdkOutput: { continue: false } })
    mergeOutcome(dec, { sdkOutput: { continue: true, stopReason: "later" } })
    expect(dec.sdkOutput).toEqual({ continue: false, stopReason: "later" })
  })
})

describe("foldOutcomes", () => {
  it("stops folding at the first block", () => {
    const dec = foldOutcomes([
      { additionalContext: "kept" },
      { block: "no" },
      { additionalContext: "dropped", updatedInput: { x: 1 } },
    ])
    expect(dec.block).toBe("no")
    expect(dec.additionalContext).toBe("kept")
    expect(dec.updatedInput).toBeUndefined()
  })

  it("skips holes", () => {
    expect(foldOutcomes([null, undefined, { additionalContext: "x" }]).additionalContext).toBe("x")
  })
})

it("keeps the winning permission and its reason together in either order", () => {
  const vote = (permissionDecision: string, permissionDecisionReason?: string) =>
    extractDecision({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision,
        permissionDecisionReason,
      },
    })
  const ask = vote("ask", "first")
  const allow = vote("allow", "second")
  for (const order of [
    [ask, allow],
    [allow, ask],
  ]) {
    expect(foldOutcomes(order).sdkOutput?.hookSpecificOutput).toMatchObject({
      permissionDecision: "ask",
      permissionDecisionReason: "first",
    })
  }
  expect(
    foldOutcomes([allow, { permissionDecision: "ask" }]).sdkOutput?.hookSpecificOutput
      ?.permissionDecisionReason
  ).toBeUndefined()
})
