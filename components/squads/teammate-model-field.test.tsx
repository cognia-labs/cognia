/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import en from "@/i18n/messages/en.json"
import type {
  TeammateModelCatalog,
  TeammateModelSelection,
} from "@/lib/squads/teammate/teammate-model-selection"

const mockSettings: { settings: unknown } = { settings: null }
jest.mock("./use-squad-app-settings", () => ({
  useSquadAppSettings: () => mockSettings.settings,
}))

jest.mock("@/components/shared/model-select", () => ({
  ModelSelect: (props: {
    model: string
    provider: string
    placeholder?: string
    inheritedModelLabel?: string
    onSelect: (choice: { providerId: string; modelId: string }) => void
    onSelectAuto?: () => void
    onResetToInherited?: () => void
  }) => (
    <div>
      <output data-testid="picker-value">{`${props.provider}|${props.model}`}</output>
      <output data-testid="picker-placeholder">{props.placeholder}</output>
      <button onClick={() => props.onSelect({ providerId: "openai", modelId: "gpt-5.6" })}>
        Pick OpenAI
      </button>
      <button onClick={() => props.onSelectAuto?.()}>Pick Auto</button>
      {props.onResetToInherited ? (
        <button onClick={props.onResetToInherited}>Reset model</button>
      ) : null}
    </div>
  ),
}))

import {
  formatModelPair,
  TeammateModelField,
  type TeammateModelFieldProps,
} from "./teammate-model-field"

const catalog: TeammateModelCatalog = {
  providersServing: (model) =>
    model === "gpt-5.6" ? ["openai"] : model === "shared-model" ? ["openai", "relay"] : [],
  isAlias: (model) => model === "auto" || model === "fast",
}

function renderField(props: Partial<TeammateModelFieldProps> = {}) {
  const onChange = jest.fn()
  const effective: TeammateModelSelection = props.effective ?? { source: "app" }
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <TeammateModelField
        onChange={onChange}
        inheritedLabel="Squad default OpenAI · gpt-5.6"
        catalog={catalog}
        {...props}
        effective={effective}
      />
    </NextIntlClientProvider>
  )
  return onChange
}

beforeEach(() => {
  mockSettings.settings = {
    autoRouting: { enabled: true },
    modelMappings: [{ id: "m1", alias: "fast", enabled: true, providers: [] }],
    providerSettings: {
      openai: { enabled: true, apiKey: "k", defaultModel: "gpt-5.6" },
      anthropic: { enabled: true, apiKey: "k", defaultModel: "claude-sonnet-4-6" },
    },
  }
})

describe("TeammateModelField", () => {
  it("shows the inherited pair while the level names nothing, with no reset", () => {
    renderField()
    expect(screen.getByTestId("picker-placeholder")).toHaveTextContent(
      "Inherit · Squad default OpenAI · gpt-5.6"
    )
    expect(screen.getByTestId("teammate-model-hint")).toHaveTextContent(
      "Inherits Squad default OpenAI · gpt-5.6."
    )
    expect(screen.queryByRole("button", { name: "Reset model" })).not.toBeInTheDocument()
  })

  it("reports a picked row as one pair, Auto with no provider, and Reset as both cleared", () => {
    const onChange = renderField({ provider: "anthropic", model: "claude-sonnet-4-6" })
    fireEvent.click(screen.getByRole("button", { name: "Pick OpenAI" }))
    expect(onChange).toHaveBeenLastCalledWith({ provider: "openai", model: "gpt-5.6" })
    fireEvent.click(screen.getByRole("button", { name: "Pick Auto" }))
    expect(onChange).toHaveBeenLastCalledWith({ model: "auto" })
    fireEvent.click(screen.getByRole("button", { name: "Reset model" }))
    expect(onChange).toHaveBeenLastCalledWith({})
  })

  it("offers Auto only while it is on, and says what a saved Auto runs while it is off", () => {
    mockSettings.settings = {
      ...(mockSettings.settings as object),
      autoRouting: { enabled: false },
    }
    const onChange = renderField({ model: "auto" })
    fireEvent.click(screen.getByRole("button", { name: "Pick Auto" }))
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByTestId("teammate-model-hint")).toHaveTextContent(
      en.chat.composer.modelPicker.autoIsOff
    )
  })

  it("keeps a provider's own model that has the name of an alias", () => {
    const settings = mockSettings.settings as { providerSettings: Record<string, object> }
    Object.assign(settings.providerSettings.openai, { discoveredModels: [{ id: "fast" }] })
    const onChange = renderField({
      provider: "openai",
      model: "fast",
      catalog: { ...catalog, providersServing: () => ["openai"] },
    })
    expect(screen.queryByTestId("teammate-model-hint")).not.toBeInTheDocument()
    const input = screen.getByTestId("teammate-model-manual")
    fireEvent.change(input, { target: { value: "FAST" } })
    fireEvent.blur(input)
    expect(onChange).toHaveBeenLastCalledWith({ model: "FAST" })
    fireEvent.change(input, { target: { value: "gpt-5.6" } })
    fireEvent.blur(input)
    expect(onChange).toHaveBeenLastCalledWith({ provider: "openai", model: "gpt-5.6" })
  })

  it("commits a typed id on blur, keeping the pin unless it is a routing alias", () => {
    const onChange = renderField({ provider: "openai", model: "gpt-5.6" })
    const input = screen.getByTestId("teammate-model-manual")
    fireEvent.change(input, { target: { value: "gpt-5.6-mini" } })
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.blur(input)
    expect(onChange).toHaveBeenLastCalledWith({ provider: "openai", model: "gpt-5.6-mini" })
  })

  it("drops the pinned provider when the typed id is a routing alias", () => {
    const onChange = renderField({ provider: "openai", model: "gpt-5.6" })
    const input = screen.getByTestId("teammate-model-manual")
    fireEvent.change(input, { target: { value: "fast" } })
    fireEvent.keyDown(input, { key: "Enter" })
    fireEvent.blur(input)
    expect(onChange).toHaveBeenLastCalledWith({ model: "fast" })
  })

  it("warns when the pinned provider does not serve the model and offers the one that does", () => {
    const onChange = renderField({
      provider: "anthropic",
      model: "gpt-5.6",
      effective: { provider: "anthropic", model: "gpt-5.6", source: "member" },
    })
    const hint = screen.getByTestId("teammate-model-hint")
    expect(hint).toHaveTextContent("Anthropic doesn't list gpt-5.6; OpenAI does.")
    expect(hint).toHaveClass("text-warning-ink")
    fireEvent.click(screen.getByTestId("teammate-model-use-serving"))
    expect(onChange).toHaveBeenLastCalledWith({ provider: "openai", model: "gpt-5.6" })
  })

  it("says when no configured provider lists a model", () => {
    renderField({
      model: "mystery-model",
      effective: { model: "mystery-model", source: "member", unresolvedProvider: true },
    })
    expect(screen.getByTestId("teammate-model-hint")).toHaveTextContent(
      "No configured provider lists mystery-model."
    )
  })

  it("names the provider a model-only level resolves to, and a provider-only level's default", () => {
    renderField({
      model: "gpt-5.6",
      effective: { provider: "openai", model: "gpt-5.6", source: "member" },
    })
    expect(screen.getByTestId("teammate-model-hint")).toHaveTextContent(
      "Runs on OpenAI, the provider that serves it."
    )
  })

  it("shows a provider-only level running that provider's default model", () => {
    renderField({ provider: "openai", effective: { provider: "openai", source: "member" } })
    expect(screen.getByTestId("picker-value")).toHaveTextContent("openai|gpt-5.6")
    expect(screen.getByTestId("teammate-model-hint")).toHaveTextContent(
      "Runs OpenAI's default model, gpt-5.6."
    )
  })

  it("explains a routing alias", () => {
    renderField({ model: "fast", effective: { model: "fast", source: "member", alias: true } })
    expect(screen.getByTestId("teammate-model-hint")).toHaveTextContent(
      "fast is a routing alias: routing picks the provider."
    )
  })

  it("gives an external member a native model id and no provider picker", () => {
    const onChange = renderField({ external: { agentLabel: "Codex" } })
    expect(screen.queryByRole("button", { name: "Pick OpenAI" })).not.toBeInTheDocument()
    expect(screen.getByTestId("teammate-model-hint")).toHaveTextContent(
      "Sent to Codex as its own model id."
    )
    const input = screen.getByTestId("teammate-model-native")
    fireEvent.change(input, { target: { value: " gpt-5.6-codex " } })
    fireEvent.blur(input)
    expect(onChange).toHaveBeenLastCalledWith({ model: "gpt-5.6-codex" })
  })
})

describe("formatModelPair", () => {
  const label = (id: string) => (id === "openai" ? "OpenAI" : id)

  it("formats both halves, single halves, empty/whitespace strings, and unset consistently", () => {
    expect(formatModelPair({ provider: "openai", model: "gpt-5.6" }, label, "Unset")).toBe(
      "OpenAI · gpt-5.6"
    )
    expect(formatModelPair({ model: "gpt-5.6" }, label, "Unset")).toBe("gpt-5.6")
    expect(formatModelPair({ provider: "openai" }, label, "Unset")).toBe("OpenAI")
    expect(formatModelPair({ provider: "openai", model: "" }, label, "Unset")).toBe("OpenAI")
    expect(formatModelPair({ provider: "openai", model: "   " }, label, "Unset")).toBe("OpenAI")
    expect(formatModelPair({ provider: "  ", model: "" }, label, "Unset")).toBe("Unset")
    expect(formatModelPair({}, label, "Unset")).toBe("Unset")
  })
})
