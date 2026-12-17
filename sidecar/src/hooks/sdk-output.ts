/**
 * Maps internal hook outcomes into Claude Agent SDK `HookOutput` payloads.
 */

import type { HookOutcome, HookOutput, HookSpecificOutput } from "./kernel/types.ts"

// --- Decision → SDK HookJSONOutput mapping ----------------------------------

/** Map an aggregated decision to the SDK's per-event HookJSONOutput. */
export function mapDecisionToOutput(eventName: string, dec: HookOutcome): HookOutput {
  if (eventName === "PreSkillShellCommand") return mapSkillShellCommandOutput(dec)
  const preserved = dec.sdkOutput ?? {}
  if (preserved.hookSpecificOutput && preserved.hookSpecificOutput.hookEventName !== eventName) {
    return mapDecisionToOutput(eventName, {
      block: "Hook output event does not match the invoked event",
    })
  }
  const mapped = mapLegacyDecisionToOutput(eventName, dec)
  const result = { ...preserved, ...mapped }
  if (dec.block !== undefined && (eventName === "PreToolUse" || eventName === "PreModelSwitch")) {
    delete result.decision
    delete result.reason
    return result
  }
  if (dec.block !== undefined && eventName === "UserPromptSubmit") {
    delete result.hookSpecificOutput
    return result
  }
  if (preserved.hookSpecificOutput || mapped.hookSpecificOutput)
    result.hookSpecificOutput = {
      ...preserved.hookSpecificOutput,
      ...mapped.hookSpecificOutput,
    }
  if (eventName === "PermissionRequest" && dec.block !== undefined) {
    const original = preserved.hookSpecificOutput?.decision
    delete result.decision
    delete result.reason
    result.hookSpecificOutput = {
      hookEventName: eventName,
      decision: {
        ...(original?.behavior === "deny" ? original : {}),
        behavior: "deny",
        message: dec.block,
      },
    }
  }
  return result
}

export const SKILL_SHELL_COMMAND_REWRITE_REASON =
  "A PreSkillShellCommand hook cannot rewrite a skill's shell command, so it was not run"
export const SKILL_SHELL_COMMAND_ASK_REASON =
  "A PreSkillShellCommand hook cannot ask about a skill's shell command, so it was not run"

/**
 * A skill's injected shell command can only be blocked: Claude Code applies no
 * rewrite or context, and treats `ask`, `defer` and any `updatedInput` as a
 * denial (hooks reference, "PreSkillShellCommand decision control"). Those
 * three become an explicit deny here so the reason says why the command did
 * not run. A hook may answer in the PreToolUse format, so one script can guard
 * both a tool call and a skill's command.
 */
function mapSkillShellCommandOutput(dec: HookOutcome): HookOutput {
  const eventName = "PreSkillShellCommand"
  const {
    hookSpecificOutput: specific,
    decision: _decision,
    reason: _reason,
    ...universal
  } = dec.sdkOutput ?? {}
  if (
    specific?.hookEventName !== undefined &&
    specific.hookEventName !== eventName &&
    specific.hookEventName !== "PreToolUse"
  ) {
    return mapSkillShellCommandOutput({
      block: "Hook output event does not match the invoked event",
    })
  }
  const reason =
    dec.block ??
    (dec.updatedInput !== undefined
      ? SKILL_SHELL_COMMAND_REWRITE_REASON
      : dec.permissionDecision === "ask" || dec.permissionDecision === "defer"
        ? SKILL_SHELL_COMMAND_ASK_REASON
        : undefined)
  if (reason === undefined) return universal
  return {
    ...universal,
    hookSpecificOutput: {
      hookEventName: eventName,
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  }
}

function mapLegacyDecisionToOutput(eventName: string, dec: HookOutcome): HookOutput {
  if (eventName === "PreToolUse" || eventName === "PreModelSwitch") {
    if (dec.block !== undefined) {
      return {
        hookSpecificOutput: {
          hookEventName: eventName,
          permissionDecision: "deny",
          permissionDecisionReason: dec.block,
        },
      }
    }
    const hso: HookSpecificOutput = { hookEventName: eventName }
    let enriched = false
    // A rewrite alone is not an approval: Claude Code keeps "updatedInput
    // with no decision" apart from an explicit allow, which can skip the
    // permission prompt. Only a hook that said allow, ask or defer says so.
    if (dec.permissionDecision !== undefined) {
      hso.permissionDecision = dec.permissionDecision
      if (dec.permissionDecisionReason !== undefined)
        hso.permissionDecisionReason = dec.permissionDecisionReason
      enriched = true
    }
    if (dec.updatedInput !== undefined) {
      hso.updatedInput = dec.updatedInput
      enriched = true
    }
    if (dec.additionalContext !== undefined) {
      hso.additionalContext = dec.additionalContext
      enriched = true
    }
    return enriched ? { hookSpecificOutput: hso } : {}
  }

  if (eventName === "PostToolUse" || eventName === "PostToolUseFailure") {
    if (dec.block !== undefined) return { decision: "block", reason: dec.block }
    const hso: HookSpecificOutput = { hookEventName: eventName }
    let enriched = false
    if (dec.updatedToolOutput !== undefined) {
      hso.updatedToolOutput = dec.updatedToolOutput
      enriched = true
    }
    if (dec.additionalContext !== undefined) {
      hso.additionalContext = dec.additionalContext
      enriched = true
    }
    return enriched ? { hookSpecificOutput: hso } : {}
  }

  // Legacy Cognia outputs remain supported; structured SDK fields are merged
  // by the caller without flattening event-specific decisions.
  if (dec.block !== undefined) return { decision: "block", reason: dec.block }
  if (eventName === "WorktreeCreate" && dec.additionalContext !== undefined) {
    return { hookSpecificOutput: { hookEventName: eventName, worktreePath: dec.additionalContext } }
  }
  if (dec.additionalContext !== undefined) {
    return {
      hookSpecificOutput: { hookEventName: eventName, additionalContext: dec.additionalContext },
    }
  }
  return {}
}
