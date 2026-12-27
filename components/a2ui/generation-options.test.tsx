/**
 * @jest-environment jsdom
 */
import React from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { TooltipProvider } from "@/components/ui/tooltip"

import { A2UIGenerationOptions } from "./generation-options"
import { useSettingsStore } from "@/stores/settings"
import { PROVIDERS } from "@cognia/provider-types/provider"
import type { Character } from "@cognia/agent-config-types"
import enMessages from "@/i18n/messages/en.json"
import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import { externalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"

const CHARACTERS: Character[] = [
  { id: "char_1", name: "Builder", isBuiltIn: true } as Character,
  { id: "char_2", name: "Analyst", isBuiltIn: true } as Character,
  { id: "char_3", name: "Relay user", model: "relay-large", providerId: "relay" } as Character,
]

jest.mock("@/lib/data-hooks/context", () => ({
  useCharacters: () => CHARACTERS,
}))

// The real picker is a CommandDialog over the plugin/character registries and
// has its own suite; here we only care that this component opens it and takes
// the pick, so a button stub keeps the assertion on the binding.
jest.mock("@/components/chat/character-picker", () => ({
  CharacterPicker: ({ open, onPick }: { open: boolean; onPick: (c: { id: string }) => void }) =>
    open ? (
      <button data-testid="stub-pick-char_2" onClick={() => onPick({ id: "char_2" })}>
        pick
      </button>
    ) : null,
}))

mountWindowedRows()

beforeAll(() => {
  if (!Element.prototype.hasPointerCapture) Element.prototype.hasPointerCapture = () => false
  if (!Element.prototype.setPointerCapture) Element.prototype.setPointerCapture = () => {}
  if (!Element.prototype.releasePointerCapture) Element.prototype.releasePointerCapture = () => {}
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
})

function renderOptions(props: Partial<React.ComponentProps<typeof A2UIGenerationOptions>> = {}) {
  const onChange = jest.fn()
  const utils = render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <TooltipProvider>
        <A2UIGenerationOptions value={{}} onChange={onChange} {...props} />
      </TooltipProvider>
    </NextIntlClientProvider>
  )
  return { ...utils, onChange }
}

describe("A2UIGenerationOptions", () => {
  beforeEach(() => {
    useSettingsStore.setState({
      settings: {
        providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant-test" } },
        customProviders: [],
        defaultModel: PROVIDERS.anthropic.defaultModel,
        defaultProvider: "anthropic",
      },
    } as never)
  })

  it("reads as the default agent until one is chosen", () => {
    renderOptions()
    expect(screen.getByTestId("a2ui-agent-chip")).toHaveTextContent(enMessages.a2ui.defaultAgent)
    // Nothing to clear when nothing is set.
    expect(screen.queryByTestId("a2ui-agent-clear")).not.toBeInTheDocument()
  })

  it("does not offer an app default that belongs to an external agent", () => {
    // The app-wide pair doubles as the external lane's default. A mini-app
    // generation runs on the provider lane, so the chip must show the anthropic
    // fallback rather than promise a model the turn will never use.
    useSettingsStore.setState({
      settings: {
        providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant-test" } },
        customProviders: [],
        defaultModel: "commandcode/meta/muse-spark-1.3-contributor",
        defaultProvider: externalAgentProviderId("pi-rpc"),
      },
    } as never)
    const { container } = renderOptions()
    expect(container.textContent).not.toContain("commandcode/meta/muse-spark-1.3-contributor")
    expect(container.textContent).not.toContain("cognia:external-agent")
    // Fell all the way through to the anthropic fallback, which is what the
    // generation actually runs on.
    const fallback = PROVIDERS.anthropic.models.find(
      (m) => m.id === PROVIDERS.anthropic.defaultModel
    )
    expect(container.textContent).toContain(fallback?.name ?? PROVIDERS.anthropic.defaultModel)
  })

  it("shows an app default that is an alias by its name", () => {
    const settings = useSettingsStore.getState().settings!
    useSettingsStore.setState({
      settings: {
        ...settings,
        defaultModel: "fast",
        modelMappings: [
          {
            id: "m",
            alias: "fast",
            providers: [{ providerId: "anthropic", modelId: PROVIDERS.anthropic.defaultModel }],
            distribution: "priority",
            enabled: true,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      },
    })
    renderOptions()
    // Without the aliases it reads as a model Anthropic does not list.
    expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent(/^fast$/)
  })

  it("says no model is configured while nothing can run", () => {
    useSettingsStore.setState({
      settings: {
        providerSettings: { anthropic: { enabled: false } },
        customProviders: [],
      },
    } as never)
    renderOptions()
    expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent(
      enMessages.chat.composer.modelPicker.noModelConfigured
    )
  })

  it("asks for a choice when two providers are ready and neither is the default", () => {
    useSettingsStore.setState({
      settings: {
        providerSettings: {
          anthropic: { enabled: false },
          openai: { enabled: true, apiKey: "k" },
          deepseek: { enabled: true, apiKey: "k" },
        },
        customProviders: [],
      },
    } as never)
    renderOptions()
    expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent(
      enMessages.chat.composer.modelPicker.chooseModel
    )
  })

  it("shows the chosen agent's name and reports the pick", () => {
    const { onChange } = renderOptions()
    fireEvent.click(screen.getByTestId("a2ui-agent-chip"))
    fireEvent.click(screen.getByTestId("stub-pick-char_2"))
    expect(onChange).toHaveBeenCalledWith({ characterId: "char_2" })
  })

  it("resolves a stored character id to its name", () => {
    renderOptions({ value: { characterId: "char_1" } })
    expect(screen.getByTestId("a2ui-agent-chip")).toHaveTextContent("Builder")
  })

  it("falls back to the default agent when the stored character no longer exists", () => {
    renderOptions({ value: { characterId: "deleted" } })
    // A deleted character must not pin a ghost the send path cannot resolve.
    expect(screen.getByTestId("a2ui-agent-chip")).toHaveTextContent(enMessages.a2ui.defaultAgent)
    expect(screen.queryByTestId("a2ui-agent-clear")).not.toBeInTheDocument()
  })

  it("clears back to the default agent", () => {
    const { onChange } = renderOptions({ value: { characterId: "char_1", model: "m" } })
    fireEvent.click(screen.getByTestId("a2ui-agent-clear"))
    expect(onChange).toHaveBeenCalledWith({ characterId: undefined, model: "m" })
  })

  it("shows the app default model until one is overridden", () => {
    renderOptions()
    const name = PROVIDERS.anthropic.models.find(
      (m) => m.id === PROVIDERS.anthropic.defaultModel
    )?.name
    expect(screen.getByRole("button", { name: /switch model/i }).textContent).toContain(name)
  })

  it("records both the model and its provider when one is picked", () => {
    const { onChange } = renderOptions()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const other = PROVIDERS.anthropic.models.find((m) => m.id !== PROVIDERS.anthropic.defaultModel)!
    fireEvent.click(screen.getByText(other.name))
    // Provider travels with the model: `resolveSendOptions` resolves them as a
    // pair, and a model id alone would be re-homed to the wrong provider.
    expect(onChange).toHaveBeenCalledWith({ model: other.id, provider: "anthropic" })
  })

  it("shows the chosen agent's own model, and Auto when that is the app default", () => {
    const relay = {
      id: "relay",
      name: "Relay",
      baseURL: "https://relay.example/v1",
      apiKey: "k",
      enabled: true,
      models: ["relay-large"],
    }
    const settings = useSettingsStore.getState().settings!
    useSettingsStore.setState({
      settings: {
        ...settings,
        customProviders: [relay],
        autoRouting: { enabled: true, defaultSelection: "auto" },
      } as never,
    })
    const chip = () => screen.getByRole("button", { name: /switch model/i })
    const { unmount } = renderOptions()
    expect(chip()).toHaveTextContent(enMessages.chat.composer.modelPicker.autoModel)
    unmount()
    renderOptions({ value: { characterId: "char_3" } })
    expect(chip()).toHaveTextContent("relay-large")
  })

  it("goes back to the inherited model, dropping the provider with it", () => {
    const { onChange } = renderOptions({
      value: { model: PROVIDERS.anthropic.defaultModel, provider: "anthropic" },
    })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    fireEvent.click(
      screen.getByRole("option", {
        name: new RegExp(enMessages.chat.composer.modelPicker.resetToInherited),
      })
    )
    expect(onChange).toHaveBeenCalledWith({ model: undefined, provider: undefined })
  })

  it("does not offer the Auto row, which would flip a global setting", () => {
    renderOptions()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(
      screen.queryByText(enMessages.chat.composer.modelPicker.autoModel)
    ).not.toBeInTheDocument()
  })
})
