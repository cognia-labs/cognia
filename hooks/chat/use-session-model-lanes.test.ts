/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"

import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { useCustomModeStore } from "@/stores/agent/custom-mode-store"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { useSettingsStore } from "@/stores/settings"
import { recordedRuntimeRef, useSessionModelLanes } from "./use-session-model-lanes"

describe("useSessionModelLanes", () => {
  beforeEach(() => {
    useAgentRuntimeStore.setState({
      runtimeRef: { kind: "builtin", engine: "claude-agent-sdk" },
      sessionRuntimeRefs: { s1: { kind: "external", agentId: "kimi" } },
    })
    useExternalAgentStore.setState({ agents: {} })
  })

  it("reads this device's per-conversation lanes and its default", () => {
    const { result } = renderHook(() => useSessionModelLanes())
    expect(result.current.modelContext.defaultRuntimeRef).toEqual({
      kind: "builtin",
      engine: "claude-agent-sdk",
    })
    expect(result.current.sessionRuntimeRefs).toEqual({ s1: { kind: "external", agentId: "kimi" } })
  })

  it("follows the model of a conversation's mode", () => {
    const { result } = renderHook(() => useSessionModelLanes())
    const read = () =>
      result.current.modelContext.modeModelOf?.(
        { id: "s2", kind: "direct" },
        { kind: "builtin", engine: "ai-sdk" }
      )
    expect(read()).toBeUndefined()
    act(() => {
      useCustomModeStore.setState({
        customModes: {
          reviewer: {
            id: "reviewer",
            type: "custom",
            name: "Reviewer",
            description: "",
            icon: "Sparkles",
            tools: [],
            modelOverride: "gpt-5.5",
            providerOverride: "openai",
          },
        } as never,
      })
      useAgentRuntimeStore.setState({ sessionCompositions: { s2: { presetId: "reviewer" } } })
    })
    expect(read()).toEqual({ model: "gpt-5.5", provider: "openai" })
    act(() => {
      useCustomModeStore.setState({ customModes: {} })
      useAgentRuntimeStore.setState({ sessionCompositions: {} })
    })
  })

  it("names a locally configured agent, and nothing it does not know", () => {
    act(() => {
      useExternalAgentStore.setState({
        agents: { kimi: { id: "kimi", name: "Kimi Code" } } as never,
      })
    })
    const { result } = renderHook(() => useSessionModelLanes())
    expect(result.current.modelContext.agentNameOf?.("kimi")).toBe("Kimi Code")
    expect(result.current.modelContext.agentNameOf?.("codex")).toBeUndefined()
    // Not a prototype walk.
    expect(result.current.modelContext.agentNameOf?.("toString")).toBeUndefined()
  })
})

it("hands every row the model settings, unchanged between renders", () => {
  act(() =>
    useSettingsStore.setState({
      settings: {
        defaultModel: "gpt-5.4",
        defaultProvider: "openai",
        providerSettings: { openai: { enabled: true, apiKey: "sk-x" } },
      },
    } as never)
  )
  const { result, rerender } = renderHook(() => useSessionModelLanes())
  const first = result.current.modelContext
  expect(first).toMatchObject({ defaultModel: "gpt-5.4", defaultProvider: "openai" })
  expect(first.derivedDefault).toBeDefined()
  rerender()
  expect(result.current.modelContext).toBe(first)
  act(() => useSettingsStore.setState({ settings: undefined as never }))
})

describe("recordedRuntimeRef", () => {
  it("returns only what the device recorded for that conversation", () => {
    const refs = { s1: { kind: "builtin", engine: "claude-agent-sdk" } as const }
    expect(recordedRuntimeRef(refs, "s1")).toEqual({ kind: "builtin", engine: "claude-agent-sdk" })
    expect(recordedRuntimeRef(refs, "s2")).toBeUndefined()
    expect(recordedRuntimeRef(refs, "constructor")).toBeUndefined()
  })
})
