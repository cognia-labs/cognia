/** @jest-environment node */
import { HOOK_EVENTS as APP_HOOK_EVENTS } from "@/lib/ai/agent/execution/hooks/event-catalog"
import { HOOK_EVENTS } from "./types"

describe("HOOK_EVENTS", () => {
  it("includes the full round-trip set", () => {
    expect(HOOK_EVENTS).toContain("PreToolUse")
    expect(HOOK_EVENTS).toContain("PostToolUse")
    expect(HOOK_EVENTS).toContain("UserPromptSubmit")
    expect(HOOK_EVENTS).toContain("PostCompact")
    expect(HOOK_EVENTS).toContain("StopFailure")
    expect(HOOK_EVENTS).toContain("PostToolUseFailure")
    expect(HOOK_EVENTS).toEqual(
      expect.arrayContaining([
        "Setup",
        "SubagentStart",
        "DirectoryAdded",
        "MessageDisplay",
        "PreModelSwitch",
        "PostModelSwitch",
        "Interrupt",
        "PreSkillShellCommand",
      ])
    )
    expect(HOOK_EVENTS).toHaveLength(35)
    // No duplicates.
    expect(new Set(HOOK_EVENTS).size).toBe(HOOK_EVENTS.length)
  })

  // The CLI walks its own list to validate a hooks config and to show it in
  // `/hooks`. When the app's catalog gained the model-switch events this list
  // did not, so hooks configured for them were silently left out of both.
  it("recognizes exactly the app's hook events", () => {
    expect([...HOOK_EVENTS].sort()).toEqual([...APP_HOOK_EVENTS].sort())
  })
})
