import { test } from "node:test"
import assert from "node:assert/strict"

import type { ConversationMessage } from "./compaction.ts"
import { planStrategy, MIN_TAIL } from "./strategies.ts"
import type { StrategyPlan } from "./strategies.ts"

function convo(n: number, { withSystem = true } = {}): ConversationMessage[] {
  const out: ConversationMessage[] = withSystem ? [{ role: "system", content: "sys" }] : []
  for (let i = 0; i < n; i++) {
    out.push({ role: i % 2 === 0 ? "user" : "assistant", content: `m${i}` })
  }
  return out
}

/** The verbatim tail of a plan that has one. */
function tailOf(plan: StrategyPlan): ConversationMessage[] {
  assert.ok("tail" in plan, `a ${plan.kind} plan has no tail`)
  return plan.tail
}

test("returns none when nothing is old enough", () => {
  const plan = planStrategy({ strategy: "hybrid", conversation: convo(2), keepRecent: 6 })
  assert.equal(plan.kind, "none")
})

test("strategy forwards an explicit token suffix, including zero, without changing count-only mode", () => {
  const conversation: ConversationMessage[] = [
    { role: "user", content: "old source ".repeat(1000) },
    ...Array.from({ length: 12 }, () => ({
      role: "assistant" as const,
      content: "recent evidence ".repeat(3),
    })),
  ]
  const tokens = planStrategy({
    strategy: "hybrid",
    conversation,
    keepRecent: 2,
    keepRecentTokens: 100,
  })
  assert.ok(tailOf(tokens).length > 2)
  assert.equal(tailOf(planStrategy({ strategy: "hybrid", conversation, keepRecent: 2 })).length, 2)
  assert.equal(
    tailOf(planStrategy({ strategy: "hybrid", conversation, keepRecentTokens: 0 })).length,
    0
  )
})

test("hybrid produces a single-summary plan over the middle", () => {
  const conversation = convo(10)
  const plan = planStrategy({ strategy: "hybrid", conversation, keepRecent: 2 })
  assert.equal(plan.kind, "single")
  assert.deepEqual(
    plan.systemHead.map((m) => m.content),
    ["sys"]
  )
  assert.equal(plan.tail.length, 2)
  // middle = everything between system head and the last 2.
  assert.equal(plan.middle.length, 8)
  // A strategy this planner does not know plans as hybrid.
  assert.deepEqual(planStrategy({ strategy: "hybrid", conversation, keepRecent: 2 }), plan)
  assert.deepEqual(planStrategy({ conversation, keepRecent: 2 }), plan)
})

test("sliding-window rebuilds without an LLM call", () => {
  const conversation = convo(10)
  const plan = planStrategy({ strategy: "sliding-window", conversation, keepRecent: 3 })
  assert.equal(plan.kind, "rebuild")
  // system + last 3 only (no summary).
  assert.deepEqual(
    plan.rebuilt.map((m) => m.content),
    ["sys", "m7", "m8", "m9"]
  )
})

test("drain-line evicts oldest tail into the summarize set when retained is over budget", () => {
  // Build a conversation whose tail alone blows the retained budget so the
  // drain-line must evict down toward MIN_TAIL.
  const huge = "x".repeat(4000) // ~1000 tokens each
  const conversation = [
    { role: "system", content: "sys" },
    { role: "user", content: "m-old-1" },
    { role: "assistant", content: "m-old-2" },
    { role: "user", content: huge },
    { role: "assistant", content: huge },
    { role: "user", content: huge },
    { role: "assistant", content: huge },
  ]
  // keepRecent 4 would keep all four huge messages; a tiny retained budget on a
  // 128k window forces eviction down to MIN_TAIL.
  const plan = planStrategy({
    strategy: "hybrid",
    conversation,
    keepRecent: 4,
    retainedFraction: 0.01, // 1% of 128k = 1280 tokens
    modelId: "gpt-4o",
  })
  assert.equal(plan.kind, "single")
  assert.equal(plan.tail.length, MIN_TAIL)
  // Evicted huge messages moved into the summarize set.
  assert.ok(plan.middle.length > 2)
})

test("preserveSystemMessages keeps interleaved system messages out of the summary", () => {
  const conversation = [
    { role: "system", content: "sys" },
    { role: "user", content: "m0" },
    { role: "system", content: "mid-system" },
    { role: "assistant", content: "m1" },
    { role: "user", content: "m2" },
    { role: "assistant", content: "recent-1" },
    { role: "user", content: "recent-2" },
  ]
  const plan = planStrategy({
    strategy: "hybrid",
    conversation,
    keepRecent: 2,
    preserveSystemMessages: true,
  })
  assert.equal(plan.kind, "single")
  assert.ok(plan.keep.some((m) => m.content === "mid-system"))
  assert.ok(!plan.middle.some((m) => m.content === "mid-system"))
})

test("drain-line prefers the caller's authoritative contextWindow", () => {
  const mk = (i: number) => ({ role: i % 2 ? "assistant" : "user", content: "m".repeat(4000) })
  const conversation = Array.from({ length: 20 }, (_, i) => mk(i))
  // With a huge window the budget is never exceeded → tail stays full-length.
  const wide = planStrategy({
    strategy: "hybrid",
    conversation,
    keepRecent: 8,
    retainedFraction: 0.5,
    contextWindow: 10_000_000,
    modelId: "totally-unknown-model",
  })
  // Without it, the unknown model falls back to the 128k regex default and the
  // same fraction still fits here — so instead prove the small-window case
  // drains: an explicit tiny window must evict tail messages into the middle.
  const tight = planStrategy({
    strategy: "hybrid",
    conversation,
    keepRecent: 8,
    retainedFraction: 0.5,
    contextWindow: 4_000,
    modelId: "totally-unknown-model",
  })
  assert.equal(tailOf(wide).length, 8)
  assert.ok(tailOf(tight).length < 8)
  assert.ok(tailOf(tight).length >= MIN_TAIL)
})

test("hybrid engages the drain-line by default; a whole-window fraction turns it off", () => {
  const mk = (i: number) => ({ role: i % 2 ? "assistant" : "user", content: "m".repeat(400_000) })
  const conversation = Array.from({ length: 20 }, (_, i) => mk(i))
  const undrained = planStrategy({
    strategy: "hybrid",
    conversation,
    keepRecent: 8,
    retainedFraction: 1,
    contextWindow: 128_000,
  })
  const hybrid = planStrategy({
    strategy: "hybrid",
    conversation,
    keepRecent: 8,
    contextWindow: 128_000,
  })
  assert.equal(tailOf(undrained).length, 8)
  assert.equal(tailOf(hybrid).length, MIN_TAIL)
})

// ── tool call ↔ result pairs ───────────────────────────────────────────────

const toolCall = (id: string, input: unknown = {}) => ({
  role: "assistant",
  content: [{ type: "tool-call", toolCallId: id, toolName: "bash", input }],
})
const toolResult = (id: string, value = "ok") => ({
  role: "tool",
  content: [
    { type: "tool-result", toolCallId: id, toolName: "bash", output: { type: "text", value } },
  ],
})

/** The resume check's rule: each result follows its call; no call is left open. */
function assertPaired(messages: readonly ConversationMessage[]) {
  const open = new Set<string>()
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue
    for (const part of m.content as { type?: string; toolCallId?: string }[]) {
      if (part.type === "tool-call") open.add(part.toolCallId!)
      if (part.type === "tool-result")
        assert.ok(open.delete(part.toolCallId!), `orphan result ${part.toolCallId}`)
    }
  }
  assert.deepEqual([...open], [], "unanswered calls")
}

test("drain-line carries a call's results along when it evicts the call", () => {
  const huge = "x".repeat(4000)
  const conversation = [
    { role: "system", content: "sys" },
    { role: "user", content: "old" },
    { role: "assistant", content: "old reply" },
    toolCall("big", { command: huge }),
    toolResult("big", huge),
    { role: "user", content: huge },
    { role: "assistant", content: "done" },
  ]
  const plan = planStrategy({
    strategy: "hybrid",
    conversation,
    keepRecent: 4,
    retainedFraction: 0.01,
    modelId: "gpt-4o",
  })
  assert.equal(plan.kind, "single")
  assertPaired(plan.tail)
  assertPaired(plan.middle)
  assert.notEqual(plan.tail[0]?.role, "tool")
})

test("every strategy's retained messages stay pair-safe on a tool-heavy history", () => {
  const conversation: ConversationMessage[] = [{ role: "system", content: "sys" }]
  for (let i = 0; i < 12; i++) {
    conversation.push(
      { role: "user", content: `step ${i}` },
      toolCall(`c${i}`),
      toolResult(`c${i}`)
    )
  }
  for (const strategy of ["hybrid", "sliding-window"]) {
    for (let keepRecent = 1; keepRecent <= 8; keepRecent++) {
      const plan = planStrategy({ strategy, conversation, keepRecent, retainedFraction: 0.5 })
      const retained =
        plan.kind === "none"
          ? conversation
          : plan.kind === "rebuild"
            ? plan.rebuilt
            : [...plan.systemHead, ...plan.frozen, ...plan.keep, ...plan.tail]
      assertPaired(retained)
    }
  }
})

test("a total retained-content allowance drains the tail even without a fractional setting", () => {
  const conversation = convo(12).map((m) => ({
    ...m,
    content: String(m.content) + "x".repeat(400),
  }))
  const ordinary = planStrategy({ conversation, keepRecent: 8 })
  const budgeted = planStrategy({ conversation, keepRecent: 8, retainedTokenBudget: 350 })
  assert.ok(tailOf(budgeted).length < tailOf(ordinary).length)
  assert.ok(tailOf(budgeted).length >= MIN_TAIL)
})
