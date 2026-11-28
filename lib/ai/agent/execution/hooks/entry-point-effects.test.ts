import { validateHookEffects } from "@cognia/agent-contracts/hook-effects"

import { HOOK_ENTRY_POINTS } from "./entry-point-effects"
import { HOOK_EVENTS } from "./event-catalog"

describe("HOOK_ENTRY_POINTS (ADR-0040, D13)", () => {
  it("declares a valid row for each of Cognia's own runtimes", () => {
    expect(Object.keys(HOOK_ENTRY_POINTS).sort()).toEqual(["ai-sdk", "claude-agent-sdk"])
    for (const [runtime, row] of Object.entries(HOOK_ENTRY_POINTS)) {
      expect(validateHookEffects(`hookEntryPoints.${runtime}`, row, HOOK_EVENTS)).toEqual([])
    }
  })

  it("has the Claude Agent SDK fire every event and gate every tool call itself", () => {
    const row = HOOK_ENTRY_POINTS["claude-agent-sdk"]!
    expect(Object.keys(row.events).sort()).toEqual([...HOOK_EVENTS].sort())
    expect(row).toMatchObject({ owner: "sdk", toolGate: "every-call" })
    expect(row.events.PreToolUse?.effects).toEqual(
      expect.arrayContaining(["deny", "ask", "rewrite", "inject"])
    )
  })

  it("has the AI SDK rail deny at the tool, prompt and stop seams it owns", () => {
    const row = HOOK_ENTRY_POINTS["ai-sdk"]!
    expect(row.toolGate).toBe("every-call")
    for (const event of ["PreToolUse", "UserPromptSubmit", "Stop"]) {
      expect(row.events[event]?.effects).toContain("deny")
    }
    // Events the rail has no seam for are absent, so they resolve to `noSeam`.
    expect(row.events.PermissionRequest).toBeUndefined()
  })
})
