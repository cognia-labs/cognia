/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("@/lib/ai/providers/anthropic-model-options", () => ({
  // Options carry their own display name now — the catalog's `name` is a
  // proper noun that reads the same in both locales, so there is no i18n key
  // per model id to keep in sync (and four had already gone stale).
  modelPresetOptions: () => [
    { id: "claude-sonnet-5", name: "Claude Sonnet 5" },
    { id: "claude-opus-4-8", name: "Claude Opus 4.8" },
  ],
  MODEL_PRESET_VALUES: ["claude-sonnet-5", "claude-opus-4-8"],
}))

jest.mock("@/lib/ai/agent/execution/permissions/mode-options", () => ({
  PERMISSION_MODE_VALUES: ["default", "acceptEdits", "plan", "bypassPermissions"],
}))

import { CapabilitySection } from "./capability-section"
import { emptyEditorState } from "../preset-editor-state"

describe("CapabilitySection", () => {
  it("renders the system prompt textarea and model/permission/effort selects", () => {
    render(<CapabilitySection state={emptyEditorState()} onPatch={jest.fn()} />)
    expect(screen.getByText("System prompt")).toBeInTheDocument()
    expect(screen.getByText("Model")).toBeInTheDocument()
    expect(screen.getByText("Permission mode")).toBeInTheDocument()
    expect(screen.getByText("Effort")).toBeInTheDocument()
  })

  it("invokes onPatch when system prompt changes", () => {
    const onPatch = jest.fn()
    render(<CapabilitySection state={emptyEditorState()} onPatch={onPatch} />)
    fireEvent.change(screen.getByPlaceholderText("You are…"), {
      target: { value: "You are a code reviewer." },
    })
    expect(onPatch).toHaveBeenCalledWith({ content: "You are a code reviewer." })
  })

  it("invokes onPatch when the custom model input changes", () => {
    const onPatch = jest.fn()
    render(<CapabilitySection state={emptyEditorState()} onPatch={onPatch} />)
    fireEvent.change(screen.getByPlaceholderText("Or paste a model id"), {
      target: { value: "claude-3-opus" },
    })
    expect(onPatch).toHaveBeenCalledWith({ model: "claude-3-opus" })
  })

  it("reflects the current model value in the custom input", () => {
    const state = { ...emptyEditorState(), model: "claude-3-opus" }
    render(<CapabilitySection state={state} onPatch={jest.fn()} />)
    expect(screen.getByPlaceholderText("Or paste a model id")).toHaveValue("claude-3-opus")
  })

  it("lets the host replace the model picker and relabel the unset options", () => {
    render(
      <CapabilitySection
        state={emptyEditorState()}
        onPatch={jest.fn()}
        modelField={<div data-testid="host-model-field" />}
        unsetLabel="Inherit"
        parameterHint="Effort reaches every engine."
      />
    )
    expect(screen.getByTestId("host-model-field")).toBeInTheDocument()
    expect(screen.queryByPlaceholderText("Or paste a model id")).not.toBeInTheDocument()
    expect(screen.getByTestId("preset-permission-mode")).toHaveTextContent("Inherit")
    expect(screen.getByTestId("preset-effort")).toHaveTextContent("Inherit")
    expect(screen.getByTestId("capability-parameter-hint")).toHaveTextContent(
      "Effort reaches every engine."
    )
  })

  it("hides the permission cap for a subject that runs no tools", () => {
    render(<CapabilitySection state={emptyEditorState()} onPatch={jest.fn()} hidePermissionMode />)
    expect(screen.queryByTestId("preset-permission-mode")).not.toBeInTheDocument()
    expect(screen.getByTestId("preset-effort")).toBeInTheDocument()
  })
})
