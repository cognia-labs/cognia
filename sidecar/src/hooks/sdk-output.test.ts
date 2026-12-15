import type { HookDecision } from "./kernel/types.ts"
import { test } from "node:test"
import assert from "node:assert/strict"
import {
  extractDecision,
  hookMatchTarget,
  mapDecisionToOutput,
  mergeOutcome,
  parseZeroExitOutput,
} from "./agent-hooks.ts"
import { SKILL_SHELL_COMMAND_ASK_REASON, SKILL_SHELL_COMMAND_REWRITE_REASON } from "./sdk-output.ts"

test("latest SDK structured hook outputs survive the Cognia translator", () => {
  const cases = {
    PermissionRequest: { decision: { behavior: "deny", message: "Refused", interrupt: true } },
    SessionStart: { watchPaths: ["/workspace"], reloadSkills: true, sessionTitle: "Title" },
    WorktreeCreate: { worktreePath: "/workspace/tree" },
    Elicitation: { action: "decline", content: { answer: "no" } },
    PermissionDenied: { retry: true },
    MessageDisplay: { displayContent: "Replacement" },
    PreModelSwitch: { permissionDecision: "deny", permissionDecisionReason: "Policy" },
    PreToolUse: { permissionDecision: "allow", permissionDecisionReason: "Policy" },
    PostToolUse: { classifierContext: "User confirmed", updatedToolOutput: "safe" },
  }
  for (const [event, fields] of Object.entries(cases)) {
    const expected = { hookSpecificOutput: { hookEventName: event, ...fields } }
    assert.deepEqual(mapDecisionToOutput(event, extractDecision(expected)), expected, event)
  }
  const output = {
    continue: false,
    suppressOutput: true,
    stopReason: "Stop",
    systemMessage: "Info",
    terminalSequence: "\u0007",
  }
  assert.deepEqual(mapDecisionToOutput("Stop", extractDecision(output)), output)
})

test("structured hook merges retain stop precedence and reject mismatched events", () => {
  const decision: HookDecision = { warnings: [] }
  mergeOutcome(
    decision,
    extractDecision({
      continue: false,
      hookSpecificOutput: { hookEventName: "SessionStart", watchPaths: ["/a"] },
    })
  )
  mergeOutcome(
    decision,
    extractDecision({
      continue: true,
      hookSpecificOutput: { hookEventName: "SessionStart", reloadSkills: true },
    })
  )
  assert.deepEqual(mapDecisionToOutput("SessionStart", decision), {
    continue: false,
    hookSpecificOutput: { hookEventName: "SessionStart", watchPaths: ["/a"], reloadSkills: true },
  })
  assert.equal(
    mapDecisionToOutput("PreToolUse", decision).hookSpecificOutput!.permissionDecision,
    "deny"
  )
  assert.deepEqual(mapDecisionToOutput("PermissionRequest", { block: "Policy" }), {
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: { behavior: "deny", message: "Policy" },
    },
  })
})

test("hook output pairing preserves explicit values and invalidates superseded assertions", () => {
  const decision: HookDecision = { warnings: [] }
  mergeOutcome(
    decision,
    extractDecision({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        updatedToolOutput: "first",
        classifierContext: "User confirmed first",
      },
    })
  )
  mergeOutcome(
    decision,
    extractDecision({
      hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: "second" },
    })
  )
  assert.equal(
    mapDecisionToOutput("PostToolUse", decision).hookSpecificOutput!.classifierContext,
    undefined
  )
  assert.equal(
    mapDecisionToOutput("PostToolUse", decision).hookSpecificOutput!.updatedToolOutput,
    "second"
  )
  assert.deepEqual(
    mapDecisionToOutput("Stop", extractDecision({ decision: "approve", reason: "Ready" })),
    { decision: "approve", reason: "Ready" }
  )
  assert.equal(
    mapDecisionToOutput(
      "PermissionRequest",
      extractDecision({
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny" } },
      })
    ).hookSpecificOutput!.decision!.behavior,
    "deny"
  )
  assert.deepEqual(
    mapDecisionToOutput("WorktreeCreate", parseZeroExitOutput("/workspace/tree\n")),
    { hookSpecificOutput: { hookEventName: "WorktreeCreate", worktreePath: "/workspace/tree" } }
  )
  assert.deepEqual(extractDecision(null), {})
  assert.equal(hookMatchTarget("unknown", {}), null)
  const legacyRewrite = { warnings: [] }
  mergeOutcome(
    legacyRewrite,
    extractDecision({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        updatedToolOutput: "first",
        classifierContext: "First assertion",
      },
    })
  )
  mergeOutcome(legacyRewrite, { updatedToolOutput: "replacement" })
  assert.equal(
    mapDecisionToOutput("PostToolUse", legacyRewrite).hookSpecificOutput!.classifierContext,
    undefined
  )
  const unbound = { warnings: [] }
  mergeOutcome(
    unbound,
    extractDecision({
      hookSpecificOutput: { hookEventName: "PostToolUse", classifierContext: "User confirmed" },
    })
  )
  mergeOutcome(
    unbound,
    extractDecision({
      hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: null },
    })
  )
  assert.deepEqual(mapDecisionToOutput("PostToolUse", unbound), {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      classifierContext: "User confirmed",
      updatedToolOutput: null,
    },
  })
})

test("mapDecisionToOutput: PreToolUse deny / rewrite / ask / context / noop", () => {
  assert.deepEqual(mapDecisionToOutput("PreToolUse", { block: "no", warnings: [] }), {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "no",
    },
  })
  // A rewrite alone stays undecided: it must not become an allow that could
  // skip the permission prompt.
  assert.deepEqual(
    mapDecisionToOutput("PreToolUse", { updatedInput: { command: "ls" }, warnings: [] }),
    {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        updatedInput: { command: "ls" },
      },
    }
  )
  for (const decision of ["allow", "ask", "defer"] as const) {
    assert.deepEqual(
      mapDecisionToOutput("PreToolUse", {
        permissionDecision: decision,
        updatedInput: { command: "ls" },
        warnings: [],
      }),
      {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: decision,
          updatedInput: { command: "ls" },
        },
      }
    )
  }
  assert.equal(
    mapDecisionToOutput("PreToolUse", { permissionDecision: "ask", warnings: [] })
      .hookSpecificOutput!.permissionDecision,
    "ask"
  )
  assert.equal(
    mapDecisionToOutput("PreToolUse", { additionalContext: "c", warnings: [] }).hookSpecificOutput!
      .additionalContext,
    "c"
  )
  assert.deepEqual(mapDecisionToOutput("PreToolUse", { warnings: ["w"] }), {})
})

test("mapDecisionToOutput: PostToolUse output rewrite + block", () => {
  assert.deepEqual(
    mapDecisionToOutput("PostToolUse", { updatedToolOutput: "patched", warnings: [] }),
    { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: "patched" } }
  )
  assert.deepEqual(mapDecisionToOutput("PostToolUse", { block: "bad", warnings: [] }), {
    decision: "block",
    reason: "bad",
  })
  assert.equal(
    mapDecisionToOutput("PostToolUseFailure", { additionalContext: "c", warnings: [] })
      .hookSpecificOutput!.hookEventName,
    "PostToolUseFailure"
  )
})

test("mapDecisionToOutput: generic lifecycle block + context", () => {
  assert.deepEqual(mapDecisionToOutput("Stop", { block: "keep going", warnings: [] }), {
    decision: "block",
    reason: "keep going",
  })
  assert.equal(
    mapDecisionToOutput("SessionStart", { additionalContext: "ctx", warnings: [] })
      .hookSpecificOutput!.additionalContext,
    "ctx"
  )
})

test("a lifecycle event blocks and injects context through the generic mapping", () => {
  for (const event of ["UserPromptSubmit", "SessionStart", "Stop", "TaskCreated"]) {
    assert.deepEqual(mapDecisionToOutput(event, { block: "no" }), {
      decision: "block",
      reason: "no",
    })
    assert.deepEqual(mapDecisionToOutput(event, { additionalContext: "ctx" }), {
      hookSpecificOutput: { hookEventName: event, additionalContext: "ctx" },
    })
    assert.deepEqual(mapDecisionToOutput(event, {}), {})
  }
})

test("a skill's shell command hook can only block, in its own or the PreToolUse format", () => {
  const deny = (reason: string) => ({
    hookSpecificOutput: {
      hookEventName: "PreSkillShellCommand",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  })
  const map = (output: Record<string, unknown>) =>
    mapDecisionToOutput("PreSkillShellCommand", extractDecision(output))

  assert.deepEqual(
    map({
      hookSpecificOutput: {
        hookEventName: "PreSkillShellCommand",
        permissionDecision: "deny",
        permissionDecisionReason: "rm",
      },
    }),
    deny("rm")
  )
  // One script guards tool calls and skill commands alike.
  assert.deepEqual(
    map({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "rm",
      },
    }),
    deny("rm")
  )
  assert.deepEqual(map({ decision: "block", reason: "top-level" }), deny("top-level"))
  // An allow adds nothing; the command runs unless another hook refuses it.
  assert.deepEqual(
    map({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }),
    {}
  )
  assert.deepEqual(map({ systemMessage: "seen" }), { systemMessage: "seen" })
  // Claude Code treats these as a denial; the reason says so.
  for (const permissionDecision of ["ask", "defer"]) {
    assert.deepEqual(
      map({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision } }),
      deny(SKILL_SHELL_COMMAND_ASK_REASON)
    )
  }
  assert.deepEqual(
    map({
      hookSpecificOutput: {
        hookEventName: "PreSkillShellCommand",
        updatedInput: { command: "echo safe" },
        additionalContext: "ignored",
      },
    }),
    deny(SKILL_SHELL_COMMAND_REWRITE_REASON)
  )
  // Context is never applied to an injected command, so none is sent.
  assert.deepEqual(
    map({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "ctx" } }),
    {}
  )
  assert.deepEqual(
    map({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: "ctx" } }),
    deny("Hook output event does not match the invoked event")
  )
})

test("a tool or model denial discards a superseded structured rewrite and context", () => {
  for (const hookEventName of ["PreToolUse", "PreModelSwitch"]) {
    const decision = extractDecision({
      systemMessage: "note",
      hookSpecificOutput: {
        hookEventName,
        updatedInput: { value: 1 },
        additionalContext: "unused",
      },
    })
    assert.deepEqual(mapDecisionToOutput(hookEventName, { ...decision, block: "stop" }), {
      systemMessage: "note",
      hookSpecificOutput: {
        hookEventName,
        permissionDecision: "deny",
        permissionDecisionReason: "stop",
      },
    })
  }
})

test("a denial replaces earlier prompt context and legacy approval", () => {
  const prompt = extractDecision({
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "stale" },
  })
  assert.deepEqual(mapDecisionToOutput("UserPromptSubmit", { ...prompt, block: "stop" }), {
    decision: "block",
    reason: "stop",
  })
})
test("a nested tool denial never returns a legacy approval", () => {
  const approval = extractDecision({ decision: "approve", reason: "ok", systemMessage: "note" })
  assert.deepEqual(mapDecisionToOutput("PreToolUse", { ...approval, block: "stop" }), {
    systemMessage: "note",
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "stop",
    },
  })
})

test("a top-level ask keeps its reason across a losing structured allow", () => {
  const ask = extractDecision({ permissionDecision: "ask", permissionDecisionReason: "review" })
  const allow = extractDecision({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: "ok",
    },
  })
  for (const votes of [[ask], [ask, allow], [allow, ask]]) {
    const decision: HookDecision = { warnings: [] }
    for (const vote of votes) mergeOutcome(decision, vote)
    assert.deepEqual(mapDecisionToOutput("PreToolUse", decision).hookSpecificOutput, {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: "review",
    })
  }
})
