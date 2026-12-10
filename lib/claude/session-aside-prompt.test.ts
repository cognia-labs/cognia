import type { SendOptions } from "@cognia/agent-config-types"
import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import {
  resolvedSessionAsideRuntime,
  sessionAsideSystemPrompt,
  setResolvedSessionAsideRuntime,
} from "./session-aside-prompt"

describe("session-aside-prompt", () => {
  it("builds aside prompt with and without read-only addendum", () => {
    const writable = sessionAsideSystemPrompt(false)
    const readOnly = sessionAsideSystemPrompt(true)
    expect(writable.length).toBeGreaterThan(0)
    expect(readOnly.length).toBeGreaterThan(writable.length)
    expect(readOnly.startsWith(writable)).toBe(true)
  })

  it("stores and reads aside runtime metadata per SendOptions instance", () => {
    const opts: SendOptions = { agentKind: "chat" }
    const other: SendOptions = { agentKind: "chat" }
    const ref: AgentRuntimeRef = { kind: "builtin", engine: "claude-agent-sdk" }
    expect(resolvedSessionAsideRuntime(opts)).toBeUndefined()
    setResolvedSessionAsideRuntime(opts, ref)
    expect(resolvedSessionAsideRuntime(opts)).toEqual(ref)
    expect(resolvedSessionAsideRuntime(other)).toBeUndefined()
  })
})
