/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))
jest.mock("@/lib/tauri", () => ({ isTauri: () => false }))
jest.mock("@tauri-apps/plugin-dialog", () => ({ open: jest.fn() }))
jest.mock("@/hooks/agent/use-preset-catalog", () => ({ useStoredModeChoices: () => [] }))
jest.mock("@/lib/agent/modes/built-ins", () => ({ BUILT_IN_AGENT_MODES: [] }))
jest.mock("@/stores/agent/custom-mode-store", () => ({
  useCustomModeStore: (selector: (s: { customModes: Record<string, unknown> }) => unknown) =>
    selector({ customModes: {} }),
}))

import { toast } from "sonner"
import { PresetEditor } from "./preset-editor"
import { emptyEditorState, type PresetEditorState } from "./preset-editor-state"

const named: PresetEditorState = { ...emptyEditorState(), name: "Reviewer", content: "Review." }

describe("PresetEditor", () => {
  beforeEach(() => jest.clearAllMocks())

  it("renders the preset library's decoration and Advanced section by default", () => {
    render(
      <PresetEditor
        initial={named}
        skillsCatalog={[]}
        mcpCatalog={[]}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />
    )
    expect(screen.getByLabelText("Icon emoji")).toBeInTheDocument()
    expect(screen.getByText("Category")).toBeInTheDocument()
    expect(screen.getByPlaceholderText("Or paste a model id")).toBeInTheDocument()
    // Identity, Capability, Tools and the (collapsed) Advanced card, each titled
    // by its own section namespace's "title" key under the identity mock.
    expect(screen.getAllByText("title")).toHaveLength(4)
  })

  it("refuses to save without a name or, when required, a prompt", async () => {
    const onSave = jest.fn()
    render(
      <PresetEditor
        initial={{ ...named, content: " " }}
        skillsCatalog={[]}
        mcpCatalog={[]}
        onCancel={jest.fn()}
        onSave={onSave}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(onSave).not.toHaveBeenCalled()
  })

  it("hides preset-only fields in the member variant and hosts its pair field", async () => {
    const onSave = jest.fn(async (_preset: unknown) => {})
    render(
      <PresetEditor
        variant="member"
        initial={{ ...named, content: "" }}
        requireContent={false}
        skillsCatalog={[]}
        mcpCatalog={[]}
        onCancel={jest.fn()}
        onSave={onSave}
        unsetLabel="Inherit"
        hidePermissionMode
        parameterHint="Only effort applies."
        modelField={({ state, onPatch }) => (
          <button onClick={() => onPatch({ providerId: "openai", model: "gpt-5.6" })}>
            {`pair:${state.providerId ?? ""}|${state.model}`}
          </button>
        )}
      />
    )
    expect(screen.queryByLabelText("Icon emoji")).not.toBeInTheDocument()
    expect(screen.queryByText("Category")).not.toBeInTheDocument()
    // No Advanced card: Identity, Capability and Tools only.
    expect(screen.getAllByText("title")).toHaveLength(3)
    expect(screen.queryByTestId("preset-permission-mode")).not.toBeInTheDocument()
    expect(screen.getByTestId("preset-effort")).toHaveTextContent("Inherit")
    expect(screen.getByTestId("capability-parameter-hint")).toHaveTextContent(
      "Only effort applies."
    )

    fireEvent.click(screen.getByRole("button", { name: "pair:|" }))
    expect(screen.getByRole("button", { name: "pair:openai|gpt-5.6" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    expect(onSave.mock.calls[0][0]).toMatchObject({ providerId: "openai", model: "gpt-5.6" })
  })

  it("supports a state-aware parameterHint render function in the member variant", () => {
    render(
      <PresetEditor
        variant="member"
        initial={{ ...named, externalAgentPresetId: "codex" }}
        skillsCatalog={[]}
        mcpCatalog={[]}
        onCancel={jest.fn()}
        onSave={jest.fn(async () => {})}
        parameterHint={({ state }) => `hint:${state.externalAgentPresetId ?? "none"}`}
        extraSections={({ onPatch }) => (
          <button type="button" onClick={() => onPatch({ externalAgentPresetId: undefined })}>
            Clear external preset
          </button>
        )}
      />
    )
    expect(screen.getByTestId("capability-parameter-hint")).toHaveTextContent("hint:codex")
    fireEvent.click(screen.getByRole("button", { name: "Clear external preset" }))
    expect(screen.getByTestId("capability-parameter-hint")).toHaveTextContent("hint:none")
  })

  it("ignores the member-only props in the preset variant", () => {
    const invalidProps = {
      hidePermissionMode: true,
      unsetLabel: "Custom Unset",
      parameterHint: "Member-only hint",
      modelField: () => <div data-testid="host-model-field" />,
    } as unknown as Record<string, never>
    render(
      <PresetEditor
        initial={named}
        skillsCatalog={[]}
        mcpCatalog={[]}
        onCancel={jest.fn()}
        onSave={jest.fn()}
        {...invalidProps}
      />
    )
    expect(screen.queryByTestId("host-model-field")).not.toBeInTheDocument()
    expect(screen.queryByTestId("capability-parameter-hint")).not.toBeInTheDocument()
    expect(screen.getByTestId("preset-permission-mode")).toBeInTheDocument()
    expect(screen.getByTestId("preset-effort")).not.toHaveTextContent("Custom Unset")
  })

  it("passes extra sections the shared state and patcher", () => {
    render(
      <PresetEditor
        initial={named}
        skillsCatalog={[]}
        mcpCatalog={[]}
        onCancel={jest.fn()}
        onSave={jest.fn()}
        extraSections={({ state, onPatch }) => (
          <button onClick={() => onPatch({ name: "Renamed" })}>{`extra:${state.name}`}</button>
        )}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "extra:Reviewer" }))
    expect(screen.getByRole("button", { name: "extra:Renamed" })).toBeInTheDocument()
  })
})
