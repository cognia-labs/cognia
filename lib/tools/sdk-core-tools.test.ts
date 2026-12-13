import { SDK_CORE_TOOL_NAMES } from "./sdk-core-tools"

describe("SDK_CORE_TOOL_NAMES", () => {
  it("covers the tools the agent SDK provides itself", () => {
    // These exist nowhere at runtime — the SDK owns them — so they have to be
    // enumerated or every skill that uses Read/Write/Bash would report unknown.
    for (const name of ["Read", "Write", "Edit", "Bash", "Glob", "Grep", "Task"]) {
      expect(SDK_CORE_TOOL_NAMES).toContain(name)
    }
  })

  it("keeps the SDK-native tools Cognia has no equivalent for", () => {
    for (const name of ["ReadMcpResource", "EnterWorktree", "ExitWorktree", "AskUserQuestion"]) {
      expect(SDK_CORE_TOOL_NAMES).toContain(name)
    }
  })

  it("has no duplicates", () => {
    expect(new Set(SDK_CORE_TOOL_NAMES).size).toBe(SDK_CORE_TOOL_NAMES.length)
  })
})
