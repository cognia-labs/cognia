import { test } from "node:test"
import assert from "node:assert/strict"
import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from "@anthropic-ai/claude-agent-sdk"
import {
  withClaudeHistory,
  foldSystemPrompt,
  sendSystemPrompt,
  thinkingFromBudget,
} from "./system-prompt.ts"

test("foldSystemPrompt: neither part → undefined", () => {
  assert.equal(foldSystemPrompt(undefined, undefined), undefined)
  assert.equal(foldSystemPrompt("", ""), undefined)
  assert.equal(foldSystemPrompt("   ", "\n\t "), undefined)
  assert.equal(foldSystemPrompt(123, null), undefined)
})

test("foldSystemPrompt: base-only Cognia instructions stay dynamic on resume", () => {
  assert.deepEqual(foldSystemPrompt("You are Cognia.", undefined), {
    type: "custom",
    prompt: "You are Cognia.",
    snapshot: false,
  })
  assert.deepEqual(foldSystemPrompt("  leading kept  ", ""), {
    type: "custom",
    prompt: "  leading kept  ",
    snapshot: false,
  })
  assert.deepEqual(foldSystemPrompt("Changed instructions", undefined), {
    type: "custom",
    prompt: "Changed instructions",
    snapshot: false,
  })
})

test("foldSystemPrompt: append-only instructions stay dynamic", () => {
  assert.deepEqual(foldSystemPrompt(undefined, "Brief mode on."), {
    type: "custom",
    prompt: "Brief mode on.",
    snapshot: false,
  })
  assert.deepEqual(foldSystemPrompt("", "Plan mode."), {
    type: "custom",
    prompt: "Plan mode.",
    snapshot: false,
  })
})

test("foldSystemPrompt: both → [base, append] in stable→dynamic order", () => {
  const out = foldSystemPrompt("BASE", "APPEND")
  assert.deepEqual(out, { type: "custom", prompt: ["BASE", "APPEND"], snapshot: false })
})

test("foldSystemPrompt: array preserves original (untrimmed) content of both parts", () => {
  const out = foldSystemPrompt("  base  ", "  append  ")
  assert.deepEqual(out, { type: "custom", prompt: ["  base  ", "  append  "], snapshot: false })
})

test("thinkingFromBudget: positive → enabled with budgetTokens", () => {
  assert.deepEqual(thinkingFromBudget(8000), { type: "enabled", budgetTokens: 8000 })
})

test("thinkingFromBudget: zero requests disabled thinking, invalid or missing stays unspecified", () => {
  assert.deepEqual(thinkingFromBudget(0), { type: "disabled" })
  assert.equal(thinkingFromBudget(-1), undefined)
  assert.equal(thinkingFromBudget(undefined), undefined)
  assert.equal(thinkingFromBudget("8000"), undefined)
  assert.equal(thinkingFromBudget(null), undefined)
})

test("foldSystemPrompt preserves SDK custom and preset options while appending", () => {
  assert.deepEqual(foldSystemPrompt({ type: "custom", prompt: "" }), { type: "custom", prompt: "" })
  assert.deepEqual(foldSystemPrompt({ type: "preset", preset: "claude_code" }), {
    type: "preset",
    preset: "claude_code",
  })
  assert.deepEqual(foldSystemPrompt({ type: "preset", preset: "claude_code" }, "append"), {
    type: "preset",
    preset: "claude_code",
    append: "append",
  })
  assert.deepEqual(foldSystemPrompt(["one", "two"], "three"), {
    type: "custom",
    prompt: ["one", "two", "three"],
    snapshot: false,
  })
  assert.deepEqual(
    foldSystemPrompt(
      {
        type: "preset",
        preset: "claude_code",
        append: "one",
        snapshot: false,
        excludeDynamicSections: true,
      },
      "two"
    ),
    {
      type: "preset",
      preset: "claude_code",
      append: "one\n\ntwo",
      snapshot: false,
      excludeDynamicSections: true,
    }
  )
  assert.deepEqual(foldSystemPrompt({ type: "custom", prompt: ["one"], snapshot: false }, "two"), {
    type: "custom",
    prompt: ["one", "two"],
    snapshot: false,
  })
})

test("a preset's append carries the dynamic tail without the boundary marker", () => {
  // Enhanced Claude Code (ADR-0268 §2): Cognia's stable sections, then the
  // per-turn tail, after the claude_code preset. The CLI does not split an
  // append at the marker, so it must not reach the model as text.
  const folded = foldSystemPrompt(
    { type: "preset", preset: "claude_code", snapshot: false },
    "stable\n\ntail",
    "tail"
  )
  assert.deepEqual(folded, {
    type: "preset",
    preset: "claude_code",
    snapshot: false,
    append: "stable\n\ntail",
  })
  assert.ok(!JSON.stringify(folded).includes(SYSTEM_PROMPT_DYNAMIC_BOUNDARY))
  assert.deepEqual(
    foldSystemPrompt({ type: "preset", preset: "claude_code", snapshot: false }, undefined, "tail"),
    { type: "preset", preset: "claude_code", snapshot: false, append: "tail" }
  )
})

test("explicit SDK snapshot choices survive prompt composition", () => {
  for (const snapshot of [true, false]) {
    assert.deepEqual(foldSystemPrompt({ type: "custom", prompt: "base", snapshot }, "next"), {
      type: "custom",
      prompt: ["base", "next"],
      snapshot,
    })
    assert.deepEqual(
      foldSystemPrompt({ type: "preset", preset: "claude_code", snapshot }, "next"),
      { type: "preset", preset: "claude_code", append: "next", snapshot }
    )
  }
})

test("foldSystemPrompt splits appendSystemPrompt at dynamicSystemPrompt with SYSTEM_PROMPT_DYNAMIC_BOUNDARY", () => {
  assert.deepEqual(foldSystemPrompt("BASE", "STABLE_SECTION\n\nDYNAMIC_TAIL", "DYNAMIC_TAIL"), {
    type: "custom",
    prompt: ["BASE", "STABLE_SECTION", SYSTEM_PROMPT_DYNAMIC_BOUNDARY, "DYNAMIC_TAIL"],
    snapshot: false,
  })
  assert.deepEqual(foldSystemPrompt("BASE", "DYNAMIC_ONLY", "DYNAMIC_ONLY"), {
    type: "custom",
    prompt: ["BASE", SYSTEM_PROMPT_DYNAMIC_BOUNDARY, "DYNAMIC_ONLY"],
    snapshot: false,
  })
  assert.deepEqual(foldSystemPrompt(undefined, "DYNAMIC_ONLY", "DYNAMIC_ONLY"), {
    type: "custom",
    prompt: [SYSTEM_PROMPT_DYNAMIC_BOUNDARY, "DYNAMIC_ONLY"],
    snapshot: false,
  })
})

test("an enhanced turn runs on the claude_code preset with Cognia's whole prompt appended", () => {
  assert.deepEqual(
    sendSystemPrompt({
      engineMode: "enhanced",
      systemPrompt: "## Memory\n\nPrefers pnpm.",
      appendSystemPrompt: "## Goal\n\nShip it.\n\ntail",
      dynamicSystemPrompt: "tail",
    }),
    {
      type: "preset",
      preset: "claude_code",
      snapshot: false,
      append: "## Memory\n\nPrefers pnpm.\n\n## Goal\n\nShip it.\n\ntail",
    }
  )
  assert.deepEqual(sendSystemPrompt({ engineMode: "enhanced" }), {
    type: "preset",
    preset: "claude_code",
    snapshot: false,
  })
})

test("a pure turn runs on the preset alone, whatever prompt arrives", () => {
  assert.deepEqual(sendSystemPrompt({ engineMode: "pure", systemPrompt: "Cognia" }), {
    type: "preset",
    preset: "claude_code",
  })
})

test("a caller's SDK prompt wins, and a turn without a mode keeps Cognia's", () => {
  assert.deepEqual(
    sendSystemPrompt({
      engineMode: "enhanced",
      systemPrompt: "ignored",
      claudeAgentSdk: { version: 1, systemPrompt: { type: "custom", prompt: "Release bot" } },
      appendSystemPrompt: "rules",
    }),
    { type: "custom", prompt: ["Release bot", "rules"] }
  )
  assert.deepEqual(sendSystemPrompt({ systemPrompt: "base", appendSystemPrompt: "more" }), {
    type: "custom",
    prompt: ["base", "more"],
    snapshot: false,
  })
})

test("pure recovery prepends gated history only to the initial user input", () => {
  const opts = {
    engineMode: "pure" as const,
    initialConversation: [{ role: "user", content: "previous question" }],
  }
  assert.equal(withClaudeHistory("new", opts), "[Conversation history]\n\nprevious question\n\nnew")
  assert.deepEqual(withClaudeHistory([{ type: "text", text: "new" }], opts), [
    { type: "text", text: "[Conversation history]\n\nprevious question\n\n" },
    { type: "text", text: "new" },
  ])
  assert.equal(withClaudeHistory("new", { ...opts, resumeSessionId: "existing" }), "new")
})
