/**
 * @jest-environment jsdom
 */

import { act, render, screen, fireEvent } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("@/lib/ai/agent/execution/permissions/mode-options", () => ({
  PERMISSION_MODE_VALUES: ["default", "acceptEdits", "plan", "bypassPermissions"],
}))

import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import { useSettingsStore } from "@/stores/settings"
import { CapabilitySection } from "./capability-section"
import { emptyEditorState } from "../preset-editor-state"

mountWindowedRows()
afterEach(() => act(() => useSettingsStore.setState({ settings: undefined as never })))

describe("CapabilitySection", () => {
  it("renders the system prompt textarea and model/permission/effort selects", () => {
    render(<CapabilitySection state={emptyEditorState()} onPatch={jest.fn()} />)
    expect(screen.getByText("System prompt")).toBeInTheDocument()
    expect(screen.getByText("editor.model")).toBeInTheDocument()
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

  it("stores the picked model with its provider, and an emptied one with neither", () => {
    useSettingsStore.setState({
      settings: {
        customProviders: [
          {
            id: "gw",
            name: "Gateway",
            baseURL: "https://gw/v1",
            apiKey: "k",
            enabled: true,
            models: ["alpha"],
          },
        ],
      } as never,
    })
    const onPatch = jest.fn()
    const { rerender } = render(<CapabilitySection state={emptyEditorState()} onPatch={onPatch} />)
    fireEvent.click(screen.getByRole("button", { name: "editor.model: editor.useAppDefault" }))
    fireEvent.click(screen.getByText("alpha"))
    expect(onPatch).toHaveBeenLastCalledWith({ model: "alpha", providerId: "gw" })

    const saved = { ...emptyEditorState(), model: "alpha", providerId: "gw" }
    rerender(<CapabilitySection state={saved} onPatch={onPatch} />)
    fireEvent.click(screen.getByRole("button", { name: "editor.model: alpha · Gateway" }))
    fireEvent.click(screen.getByRole("option", { name: "editor.useAppDefault" }))
    expect(onPatch).toHaveBeenLastCalledWith({ model: "", providerId: undefined })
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
    expect(screen.queryByText("editor.model")).not.toBeInTheDocument()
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
