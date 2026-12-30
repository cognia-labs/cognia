import { renderHook } from "@testing-library/react"

let mockCharacter: Record<string, unknown> | undefined
jest.mock("@/lib/data-hooks/context", () => ({ useOptionalCharacter: () => mockCharacter }))
let mockSettings: Record<string, unknown> = {}
jest.mock("@/hooks/ai/use-model-settings", () => ({
  useModelSelectionSettings: () => mockSettings,
}))
let mockDerived: Record<string, unknown> = {}
jest.mock("@/hooks/ai/use-provider-availability", () => ({
  useDerivedDefault: () => mockDerived,
}))
const mockLabel = ({ model, providerId }: { model?: string; providerId?: string }) =>
  model ? [model, providerId].filter(Boolean).join(" · ") : undefined
jest.mock("@/hooks/ai/use-model-label", () => ({ useModelLabel: () => mockLabel }))

import { useAgentTaskPlacement } from "./use-agent-task-placement"

const placement = (host?: string) =>
  renderHook(() => useAgentTaskPlacement("agent-1", host)).result.current

beforeEach(() => {
  mockCharacter = { id: "agent-1" }
  mockSettings = { defaultModel: "sonnet", defaultProvider: "anthropic" }
  mockDerived = { soleEligibleDefault: null, unsetDefaultRuns: true }
})

it("uses the Agent's own model before the default", () => {
  mockCharacter = { id: "agent-1", model: "gpt-6", providerId: "openai" }
  expect(placement()).toEqual({
    device: "This computer",
    model: "gpt-6 · openai",
    modelSource: "agent",
  })
})

it("names the default model, and that it is the default", () => {
  expect(placement()).toEqual({
    device: "This computer",
    model: "sonnet · anthropic",
    modelSource: "app",
  })
})

it("says Auto when each run chooses", () => {
  mockSettings = { ...mockSettings, autoRouting: { enabled: true, defaultSelection: "auto" } }
  expect(placement()).toMatchObject({ model: "Auto", modelSource: "auto" })
})

it("says when nothing is set and nothing can be assumed", () => {
  mockSettings = {}
  mockDerived = { soleEligibleDefault: null, unsetDefaultRuns: false }
  expect(placement()).toMatchObject({ model: "No model set", modelSource: "unset" })
})

it("does not answer for another computer's default, only for the Agent's own model", () => {
  expect(placement("Studio")).toEqual({
    device: "Studio",
    model: "That computer's default model",
    modelSource: "host",
  })
  mockCharacter = { id: "agent-1", model: "gpt-6", providerId: "openai" }
  expect(placement("Studio")).toMatchObject({
    device: "Studio",
    model: "gpt-6 · openai",
    modelSource: "agent",
  })
})
