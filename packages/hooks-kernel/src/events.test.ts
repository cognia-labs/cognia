/** @jest-environment node */
import {
  MODEL_SWITCH_TIMEOUT_REASON,
  handlerForEvent,
  hookMatchTarget,
  timeoutBlocksEvent,
  usesNarrowExactSet,
} from "./events"

describe("hookMatchTarget", () => {
  it("reads each event's own discriminator", () => {
    expect(hookMatchTarget("PreToolUse", { tool_name: "Bash" })).toBe("Bash")
    expect(hookMatchTarget("SessionStart", { source: "resume" })).toBe("resume")
    expect(hookMatchTarget("PreCompact", { trigger: "auto" })).toBe("auto")
    expect(hookMatchTarget("FileChanged", { file_path: "/w/a.ts" })).toBe("/w/a.ts")
    expect(hookMatchTarget("Notification", { notification_type: "idle" })).toBe("idle")
    expect(hookMatchTarget("PreSkillShellCommand", { tool_name: "Bash", command_name: "x" })).toBe(
      "Bash"
    )
  })

  it("never lets a tool matcher read a non-tool event's fields", () => {
    expect(hookMatchTarget("SessionStart", { tool_name: "Bash" })).toBe("")
  })

  it("ignores matchers on events that take none", () => {
    expect(hookMatchTarget("Stop", { tool_name: "Bash" })).toBeNull()
    expect(hookMatchTarget("UserPromptSubmit", { prompt: "x" })).toBeNull()
    expect(hookMatchTarget("SomeFutureEvent", { tool_name: "Bash" })).toBeNull()
    expect(hookMatchTarget("Interrupt", { source: "user", reason: "stop" })).toBeNull()
  })
})

describe("event rules", () => {
  it("narrows the exact-set alphabet for path and free-text targets only", () => {
    expect(usesNarrowExactSet("FileChanged")).toBe(true)
    expect(usesNarrowExactSet("StopFailure")).toBe(true)
    expect(usesNarrowExactSet("PreToolUse")).toBe(false)
  })

  it("gives a model-switch hook a longer default and keeps an explicit one", () => {
    expect(handlerForEvent("PreModelSwitch", { type: "command" }).timeout).toBe(30)
    expect(handlerForEvent("PreModelSwitch", { type: "command", timeout: 2 }).timeout).toBe(2)
    expect(handlerForEvent("PreToolUse", { type: "command" }).timeout).toBeUndefined()
  })

  it("blocks a timed-out model switch whatever the entry's policy", () => {
    expect(timeoutBlocksEvent("PreModelSwitch")).toBe(MODEL_SWITCH_TIMEOUT_REASON)
    expect(timeoutBlocksEvent("PostModelSwitch")).toBeUndefined()
  })
})
