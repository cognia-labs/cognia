import { fireEvent, render, screen } from "@testing-library/react"
import { ProviderModelPickerField } from "./provider-model-picker-field"

jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: { settings: Record<string, unknown> }) => unknown) =>
    selector({ settings: { providerSettings: {}, customProviders: [] } }),
}))

jest.mock("@cognia/provider-routing/model-option-source", () => ({
  collectOptions: () => [{ providerId: "openai", modelId: "gpt-4o-mini", label: "gpt-4o-mini" }],
  groupByProvider: () => [
    {
      providerId: "openai",
      providerName: "OpenAI",
      models: [{ providerId: "openai", modelId: "gpt-4o-mini", label: "gpt-4o-mini" }],
    },
  ],
}))

jest.mock("@/components/shared/responsive-picker", () => ({
  ResponsivePicker: ({
    open,
    onOpenChange,
    trigger,
    children,
  }: {
    open: boolean
    onOpenChange: (next: boolean) => void
    trigger: React.ReactNode
    children: React.ReactNode
  }) => (
    <div>
      <div onClick={() => onOpenChange(!open)}>{trigger}</div>
      {open ? <div data-testid="picker-content">{children}</div> : null}
    </div>
  ),
}))

jest.mock("@/components/settings/provider/provider-model-list", () => ({
  ProviderModelList: ({
    onSelect,
    footer,
  }: {
    onSelect: (providerId: string, modelId: string) => void
    footer?: { label: string; disabled?: boolean; onSelect: () => void }
  }) => (
    <div>
      <button
        type="button"
        data-testid="pick-gpt"
        onClick={() => onSelect("openai", "gpt-4o-mini")}
      >
        gpt-4o-mini
      </button>
      {footer ? (
        <button
          type="button"
          data-testid="pick-inherit"
          disabled={footer.disabled}
          onClick={footer.onSelect}
        >
          {footer.label}
        </button>
      ) : null}
    </div>
  ),
}))

describe("ProviderModelPickerField", () => {
  it("renders empty selection label, flags unknown or mismatched models, and forwards select/clear", () => {
    const onSelectModel = jest.fn()
    const onClearModel = jest.fn()
    const { rerender } = render(
      <ProviderModelPickerField
        title="Model"
        emptySelectionLabel="Inherit default"
        searchPlaceholder="Search"
        emptyListLabel="None"
        invalidLabel="Model unavailable"
        icon={<span />}
        panelTestId="panel"
        triggerTestId="trigger"
        invalidTestId="invalid"
        onSelectModel={onSelectModel}
        onClearModel={onClearModel}
      />
    )
    expect(screen.getByTestId("trigger")).toHaveTextContent("Inherit default")
    expect(screen.queryByTestId("invalid")).toBeNull()

    fireEvent.click(screen.getByTestId("trigger"))
    expect(screen.getByTestId("pick-inherit")).toBeDisabled()
    fireEvent.click(screen.getByTestId("pick-gpt"))
    expect(onSelectModel).toHaveBeenCalledWith("openai", "gpt-4o-mini")
    expect(screen.queryByTestId("picker-content")).toBeNull()

    rerender(
      <ProviderModelPickerField
        model="gpt-4o-mini"
        provider="anthropic"
        title="Model"
        emptySelectionLabel="Inherit default"
        searchPlaceholder="Search"
        emptyListLabel="None"
        invalidLabel="Model unavailable"
        icon={<span />}
        panelTestId="panel"
        triggerTestId="trigger"
        invalidTestId="invalid"
        onSelectModel={onSelectModel}
        onClearModel={onClearModel}
      />
    )
    expect(screen.getByTestId("invalid")).toHaveTextContent("Model unavailable")

    fireEvent.click(screen.getByTestId("trigger"))
    expect(screen.getByTestId("pick-inherit")).not.toBeDisabled()
    fireEvent.click(screen.getByTestId("pick-inherit"))
    expect(onClearModel).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("picker-content")).toBeNull()
  })
})
