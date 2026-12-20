import { openCodeAcpProfile } from "./opencode"

describe("openCodeAcpProfile", () => {
  const modes = openCodeAcpProfile.permissionModes!

  it("maps executable modes to build and keeps the session's choice on echo", () => {
    expect(modes.toNative("plan")).toBe("plan")
    expect(modes.toNative("bypassPermissions")).toBe("build")
    expect(modes.toCanonical("build", "acceptEdits")).toBe("acceptEdits")
    expect(modes.toCanonical("custom-primary", "acceptEdits")).toBe("acceptEdits")
    expect(modes.toCanonical("build", "plan")).toBe("default")
    expect(modes.toCanonical("plan", "default")).toBe("plan")
  })

  it("declares OpenCode ACP SSE rejection, session-context usage scope, legacy terminalAuth and child-session toolMetadata", () => {
    expect(openCodeAcpProfile.sseMcpServersUnsupported).toMatch(/SSE/i)
    expect(openCodeAcpProfile.usageUpdateScope).toBe("session_context")
    expect(openCodeAcpProfile.terminalAuth).toEqual({
      methodId: "opencode-login",
      args: ["auth", "login"],
    })
    expect(
      openCodeAcpProfile.toolMetadata?.(
        {
          "opencode/child-session": {
            id: "ses_child",
            parentID: "ses_parent",
            depth: 1,
            title: "Explore",
          },
        },
        "ses_parent"
      )
    ).toEqual({
      nativeSubagent: {
        runtime: "opencode",
        parentSessionId: "ses_parent",
        sessionId: "ses_child",
        readOnly: true,
      },
    })
    expect(openCodeAcpProfile.toolMetadata?.({}, "ses_parent")).toBeUndefined()
  })
})
