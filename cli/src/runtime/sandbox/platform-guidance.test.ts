/**
 * @jest-environment node
 */
import {
  HEADLESS_SANDBOX_NOTICE,
  isSandboxPlatformRefusal,
  processSandboxPlatformReason,
  sandboxedToolGuidance,
  sandboxUnsupportedHere,
  TURN_SANDBOX_OFF_COMMAND,
} from "./platform-guidance"

describe("processSandboxPlatformReason", () => {
  it("names the platform, both ways to turn the sandbox off, and what that costs", () => {
    const reason = processSandboxPlatformReason("win32")
    expect(reason).toContain("on Windows")
    expect(reason).toContain("Calling it again gives the same answer")
    expect(reason).toContain("`/sandbox off`")
    expect(reason).toContain(TURN_SANDBOX_OFF_COMMAND)
    expect(reason).toContain("all of the user's own permissions")
  })

  it("names another platform without a sandbox by its id", () => {
    expect(processSandboxPlatformReason("freebsd")).toContain("on freebsd")
  })

  it.each(["darwin", "linux"] as const)("has nothing to say on %s", (platform) => {
    expect(processSandboxPlatformReason(platform)).toBeUndefined()
  })
})

describe("sandboxedToolGuidance", () => {
  it("says which setup makes sandboxed commands work on Windows, and the other way out", () => {
    const guidance = sandboxedToolGuidance("win32")
    expect(guidance).toContain("WSL2 with bubblewrap and python3-seccomp")
    expect(guidance).toContain(TURN_SANDBOX_OFF_COMMAND)
  })

  it.each(["darwin", "linux"] as const)("has nothing to add on %s", (platform) => {
    expect(sandboxedToolGuidance(platform)).toBeUndefined()
  })
})

describe("isSandboxPlatformRefusal", () => {
  it("recognizes both refusals as text and inside a structured tool result", () => {
    expect(isSandboxPlatformRefusal(processSandboxPlatformReason("win32"))).toBe(true)
    expect(isSandboxPlatformRefusal([{ type: "text", text: sandboxedToolGuidance("win32") }])).toBe(
      true
    )
  })

  it("ignores every other failure", () => {
    expect(isSandboxPlatformRefusal("fatal: not a git repository")).toBe(false)
    expect(isSandboxPlatformRefusal(undefined)).toBe(false)
  })
})

describe("sandboxUnsupportedHere", () => {
  const on = { sandbox: { enabled: true, tier: "os" as const } }

  it("applies only while the OS sandbox is on where it does not exist", () => {
    expect(sandboxUnsupportedHere(on, "win32")).toBe(true)
    expect(sandboxUnsupportedHere({ sandbox: { enabled: true } }, "win32")).toBe(true)
    expect(sandboxUnsupportedHere(on, "linux")).toBe(false)
    expect(sandboxUnsupportedHere({ sandbox: { enabled: false } }, "win32")).toBe(false)
    expect(sandboxUnsupportedHere({ sandbox: { enabled: true, tier: "microvm" } }, "win32")).toBe(
      false
    )
  })
})

it("gives a headless run the command that turns the sandbox off", () => {
  expect(HEADLESS_SANDBOX_NOTICE).toContain(TURN_SANDBOX_OFF_COMMAND)
})
