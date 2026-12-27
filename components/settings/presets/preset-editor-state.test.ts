import type { SystemPromptPreset } from "@cognia/agent-config-types"
import { emptyEditorState, presetToEditorState } from "./preset-editor-state"

describe("preset-editor-state", () => {
  it("starts empty with no provider and no member extensions", () => {
    const state = emptyEditorState()
    expect(state.name).toBe("")
    expect(state.model).toBe("")
    expect(state.providerId).toBeUndefined()
    expect(state.permissionMode).toBeUndefined()
    expect(state.effort).toBeUndefined()
    expect(state.externalAgentPresetId).toBeUndefined()
  })

  it("projects a saved preset with the provider of its model", () => {
    const preset = {
      id: "p1",
      name: "Reviewer",
      content: "Review.",
      model: "claude-sonnet-4-6",
      providerId: "anthropic",
      permissionMode: "plan",
      effort: "high",
      isDefault: true,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    } as unknown as SystemPromptPreset
    const state = presetToEditorState(preset)
    expect(state).toMatchObject({
      name: "Reviewer",
      content: "Review.",
      model: "claude-sonnet-4-6",
      providerId: "anthropic",
      permissionMode: "plan",
      effort: "high",
      isDefault: true,
      isFavorite: false,
      skillIds: [],
    })
  })
})
