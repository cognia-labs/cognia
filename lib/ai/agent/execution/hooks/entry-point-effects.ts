/**
 * The hook rows of Cognia's own runtimes (ADR-0040, 2026-11-24 amendment, D13).
 *
 * External protocols declare theirs in their package manifests; these two are
 * the sidecar's rails. `scripts/build/gen-agent-capabilities.mjs` writes both
 * into the `hookEntryPoints` section of `protocol/agent-capabilities.json`,
 * which is what every reader reads; edit them here, never there.
 *
 * - `claude-agent-sdk`: the SDK fires every event and reads the hook's JSON
 *   output itself. Each cell is what the pinned SDK's `HookSpecificOutput` for
 *   that event (plus the shared `decision: "block"`) lets a hook change; an
 *   event whose output only shapes the SDK's own bookkeeping is `observe`.
 * - `ai-sdk`: `streamText` has no hook system, so the runtime fires the events
 *   at its own seams (`sidecar/src/hooks/ai-sdk-lifecycle.ts`, whose
 *   `AI_SDK_HOOK_EVENTS` a sidecar test pins to this row).
 */

import type {
  HookEntryPointEffects,
  HookEventEffectCell,
} from "@cognia/agent-contracts/hook-effects"

const observe: HookEventEffectCell = { effects: ["observe"], reasonKey: "observeOnly" }

export const HOOK_ENTRY_POINTS: Readonly<Record<string, HookEntryPointEffects>> = {
  "claude-agent-sdk": {
    owner: "sdk",
    toolGate: "every-call",
    events: {
      PreToolUse: { effects: ["deny", "ask", "rewrite", "inject"] },
      PermissionRequest: { effects: ["deny", "rewrite"] },
      PermissionDenied: observe,
      PostToolUse: { effects: ["rewrite", "inject"] },
      PostToolUseFailure: { effects: ["inject"] },
      PostToolBatch: { effects: ["inject"] },
      UserPromptSubmit: { effects: ["deny", "inject"] },
      UserPromptExpansion: { effects: ["deny", "inject"] },
      SessionStart: { effects: ["inject"] },
      SessionEnd: observe,
      Stop: { effects: ["deny", "inject"] },
      StopFailure: observe,
      SubagentStart: { effects: ["inject"] },
      SubagentStop: { effects: ["deny", "inject"] },
      Notification: { effects: ["inject"] },
      PreCompact: observe,
      PostCompact: observe,
      PreModelSwitch: { effects: ["deny", "ask"] },
      PostModelSwitch: { effects: ["inject"] },
      Interrupt: observe,
      // Block only: Claude Code reads ask, defer and a rewrite as a denial.
      PreSkillShellCommand: { effects: ["deny"] },
      Setup: { effects: ["inject"] },
      TeammateIdle: observe,
      TaskCreated: observe,
      TaskCompleted: observe,
      Elicitation: { effects: ["deny", "rewrite"] },
      ElicitationResult: { effects: ["rewrite"] },
      ConfigChange: observe,
      WorktreeCreate: { effects: ["rewrite"] },
      WorktreeRemove: observe,
      InstructionsLoaded: observe,
      CwdChanged: observe,
      FileChanged: observe,
      DirectoryAdded: observe,
      MessageDisplay: { effects: ["rewrite"] },
    },
  },
  "ai-sdk": {
    owner: "host",
    toolGate: "every-call",
    events: {
      UserPromptSubmit: { effects: ["deny", "inject"] },
      PreToolUse: { effects: ["deny", "ask", "rewrite", "inject"] },
      PostToolUse: { effects: ["rewrite", "inject"] },
      PostToolUseFailure: { effects: ["rewrite", "inject"] },
      // A block is the reason the turn continues, as on Claude Code.
      Stop: { effects: ["deny"] },
      StopFailure: observe,
      SessionStart: { effects: ["inject"] },
      SessionEnd: observe,
      PreCompact: observe,
    },
  },
}
