import type { SendOptions } from "@cognia/agent-config-types"

import { RESTRICTED_MODE_DENIED_TOOLS } from "@/lib/workspace/restricted-tools"

import { containerReplacements, SANDBOX_TOOLS_HINT, withContainerRule } from "./container-turn"

const hostTool = (name: string) => ({
  name,
  description: "",
  jsonSchema: {},
  pluginId: "cognia-sandboxed-tools",
  runsOnHost: true as const,
})
const ALL = ["sandbox_bash", "sandbox_edit", "sandbox_write", "sandbox_text_editor"]
const allTools = ALL.map(hostTool)

describe("containerReplacements", () => {
  it("gives an ordinary turn every sandboxed tool", () => {
    expect([...containerReplacements({})]).toEqual(ALL)
  })

  it.each([
    ["Bash", ["sandbox_edit", "sandbox_write", "sandbox_text_editor"]],
    ["mcp__cognia-tools__bash", ["sandbox_edit", "sandbox_write", "sandbox_text_editor"]],
    ["edit", ["sandbox_bash", "sandbox_write"]],
    ["Write", ["sandbox_bash", "sandbox_edit", "sandbox_text_editor"]],
  ])("does not bring back a denied %s under another name", (denied, left) => {
    expect([...containerReplacements({ disallowedTools: [denied] })]).toEqual(left)
  })

  it("reads the denials of a sandbox the device turned on as what they are", () => {
    expect(
      containerReplacements({
        disallowedTools: [...RESTRICTED_MODE_DENIED_TOOLS],
        sandboxRuntimeRef: "sandbox-runtime:device",
      }).size
    ).toBe(ALL.length)
  })

  it("gives a turn without tools none", () => {
    expect(containerReplacements({ toolSurface: "none" }).size).toBe(0)
  })
})

describe("withContainerRule", () => {
  it("takes every tool that changes this machine, and keeps the denials there were", () => {
    const sent: SendOptions = {
      disallowedTools: ["WebSearch"],
      anthropicTools: [{ name: "text_editor" }, { name: "web_fetch" }] as never,
      builtinProcessSandbox: { launcher: ["wrap"] } as never,
      pluginTools: allTools,
      appendSystemPrompt: "Be brief.",
    }
    const before = structuredClone(sent)
    const ruled = withContainerRule(sent)
    expect(ruled.disallowedTools).toEqual(
      expect.arrayContaining(["WebSearch", "Bash", "Edit", "Write", "bash", "start_process"])
    )
    expect(ruled.disallowedTools).toEqual(expect.arrayContaining([...RESTRICTED_MODE_DENIED_TOOLS]))
    expect(ruled.anthropicTools).toEqual([{ name: "web_fetch" }])
    expect(ruled).not.toHaveProperty("builtinProcessSandbox")
    expect(ruled.aiSdkSandboxTier).toBe("container")
    expect(ruled.appendSystemPrompt).toBe(`Be brief.\n\n${SANDBOX_TOOLS_HINT}`)
    expect(sent).toEqual(before)
  })

  it("says it once, and only where there is something to use instead", () => {
    const told = withContainerRule({ pluginTools: allTools })
    expect(told.appendSystemPrompt).toBe(SANDBOX_TOOLS_HINT)
    expect(withContainerRule(told).appendSystemPrompt).toBe(SANDBOX_TOOLS_HINT)
    expect(withContainerRule({})).not.toHaveProperty("appendSystemPrompt")
  })

  it("moves an allowance of a built-in to the tool that replaces it", () => {
    const ruled = withContainerRule({ allowedTools: ["Bash", "Read"], pluginTools: allTools })
    expect(ruled.allowedTools).toEqual([
      "Bash",
      "Read",
      "sandbox_bash",
      "mcp__cognia-plugin-tools__sandbox_bash",
    ])
    expect(withContainerRule({ pluginTools: allTools })).not.toHaveProperty("allowedTools")
    expect(withContainerRule({ allowedTools: ["Bash"] }).allowedTools).toEqual(["Bash"])
  })

  it("keeps the sandboxed tools loaded where a minimal turn kept the built-ins", () => {
    const minimal = (alwaysLoadTools: string[]) =>
      withContainerRule({
        engineMode: "minimal",
        alwaysLoadTools,
        pluginTools: [...allTools, { ...hostTool("ask_user"), pluginId: "cognia-ask-user" }],
      }).alwaysLoadTools
    expect(minimal(["bash", "read", "edit", "write", "ask_user", "prune_context"])).toEqual([
      "sandbox_bash",
      "sandbox_text_editor",
      "sandbox_edit",
      "sandbox_write",
      "ask_user",
      "prune_context",
    ])
    expect(minimal(["read", "grep", "glob", "prune_context"])).toEqual([
      "sandbox_text_editor",
      "read",
      "grep",
      "glob",
      "prune_context",
    ])
    expect(
      withContainerRule({ alwaysLoadTools: ["meetings_list"], pluginTools: allTools })
        .alwaysLoadTools
    ).toEqual(["meetings_list"])
  })
})
