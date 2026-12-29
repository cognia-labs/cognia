/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import { TooltipProvider } from "@/components/ui/tooltip"
import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import enMessages from "@/i18n/messages/en.json"
import {
  clearRemoteHostKeyedProviders,
  setRemoteHostKeyedProviders,
} from "@/lib/host-secrets/remote-host-keys"
import { useSettingsStore } from "@/stores/settings"
import { useModelPickerPreferencesStore } from "@/stores/shared/model-picker-preferences-store"
import { ModelField, type ModelFieldProps } from "./model-field"

jest.mock("@/lib/runtime/standalone-mode", () => ({
  ...jest.requireActual("@/lib/runtime/standalone-mode"),
  isStandaloneChatMode: () => true,
}))

mountWindowedRows()

const gateway = (over: object = {}) => ({
  id: "gw",
  name: "Gateway",
  baseURL: "https://gw.example/v1",
  apiKey: "k",
  enabled: true,
  models: ["alpha", "beta"],
  ...over,
})
const provide = (...customProviders: object[]) =>
  useSettingsStore.setState({ settings: { customProviders } as never })

beforeEach(() => {
  useModelPickerPreferencesStore.setState({ favoriteModels: [], recentModels: [] })
  provide(gateway())
})
afterEach(() =>
  act(() => {
    clearRemoteHostKeyedProviders()
    useSettingsStore.setState({ settings: undefined as never })
  })
)

function renderField(props: Partial<ModelFieldProps> = {}) {
  const onChange = jest.fn()
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <TooltipProvider>
        <ModelField
          label="Judge model"
          provider={undefined}
          model={undefined}
          emptyLabel="Same as the chat"
          onChange={onChange}
          {...props}
        />
      </TooltipProvider>
    </NextIntlClientProvider>
  )
  return onChange
}
const open = () => fireEvent.click(screen.getByRole("button", { name: /^Judge model/ }))
const note = () => screen.queryByTestId("model-field-note")?.textContent

it("says what runs while it is empty, and offers nothing to clear", () => {
  renderField()
  expect(screen.getByRole("button")).toHaveAccessibleName("Judge model: Same as the chat")
  open()
  expect(screen.queryByRole("option", { name: "Same as the chat" })).toBeNull()
})

it("takes the wallpaper's control fill, like the fields beside it", () => {
  renderField()
  expect(screen.getByRole("button")).toHaveClass("bg-[var(--control-bg,var(--control-fill))]")
})

it("stores the provider together with the model", () => {
  const onChange = renderField()
  open()
  fireEvent.click(screen.getByText("beta"))
  expect(onChange).toHaveBeenCalledWith({ providerId: "gw", modelId: "beta" })
})

it("empties a set field, unless it must name a model", () => {
  const onChange = renderField({ provider: "gw", model: "alpha" })
  open()
  fireEvent.click(screen.getByRole("option", { name: "Same as the chat" }))
  expect(onChange).toHaveBeenCalledWith(null)
})

it("keeps a required field filled", () => {
  renderField({ provider: "gw", model: "alpha", required: true })
  open()
  expect(screen.queryByRole("option", { name: "Same as the chat" })).toBeNull()
})

it("does not let a model be saved that has no key to run on", () => {
  provide(gateway({ apiKey: "" }))
  const onChange = renderField()
  open()
  fireEvent.click(screen.getByText("beta"))
  expect(onChange).not.toHaveBeenCalled()
})

describe("a saved model that is not offered any more", () => {
  it.each([
    [
      "removed from the provider",
      gateway({ models: ["beta"] }),
      "Gateway",
      "does not offer this model, or it is turned off.",
    ],
    [
      "on a provider that is switched off",
      gateway({ enabled: false }),
      "Gateway",
      "is turned off or missing on this device.",
    ],
    [
      "on a provider that is gone",
      gateway({ id: "other" }),
      "gw",
      "is turned off or missing on this device.",
    ],
  ])("is shown and flagged: %s", (_case, provider, name, reason) => {
    provide(provider)
    renderField({ provider: "gw", model: "alpha" })
    expect(screen.getByRole("button")).toHaveAccessibleName(`Judge model: alpha · ${name}`)
    expect(note()).toBe(`${name} ${reason}`)
  })

  it("is not flagged while it is offered or the field is empty", () => {
    renderField({ provider: "gw", model: "alpha" })
    renderField()
    expect(note()).toBeUndefined()
  })

  it("is not flagged on a provider only the paired Host has a key for", () => {
    act(() => setRemoteHostKeyedProviders("host-1", ["openai"]))
    renderField({ provider: "openai", model: "gpt-5.4" })
    expect(note()).toBeUndefined()
    open()
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("gpt-5.4")
  })
})

it("tells the same model of two providers apart while closed", () => {
  provide(gateway(), gateway({ id: "gw2", name: "Backup" }))
  renderField({ provider: "gw", model: "alpha" })
  renderField({ provider: "gw2", model: "alpha" })
  expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
    "alpha · Gateway",
    "alpha · Backup",
  ])
})

describe("a field that starts a turn", () => {
  const route = (autoRouting: object, modelMappings: object[] = []) =>
    useSettingsStore.setState({
      settings: { customProviders: [gateway()], autoRouting, modelMappings } as never,
    })
  const providers = [{ providerId: "gw", modelId: "alpha" }]
  const fast = { id: "m1", alias: "fast", enabled: true, providers }
  const old = { id: "m2", alias: "old", enabled: false, providers }

  it("offers the user's aliases and Auto, which name no provider", () => {
    route({ enabled: true }, [fast, old])
    const onChange = renderField({ offersRouting: true })
    open()
    expect(screen.queryByText("old")).toBeNull()
    fireEvent.click(screen.getByText("fast"))
    expect(onChange).toHaveBeenLastCalledWith({ providerId: "", modelId: "fast" })
    open()
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))
    expect(onChange).toHaveBeenLastCalledWith({ providerId: "", modelId: "auto" })
  })

  it("does not offer Auto while it is off, or routing where nothing asked for it", () => {
    route({ enabled: false }, [fast])
    renderField({ offersRouting: true })
    open()
    expect(screen.queryByRole("option", { name: /^Auto/ })).toBeNull()
  })

  it("offers neither to a field that needs one model", () => {
    route({ enabled: true }, [fast])
    renderField()
    open()
    expect(screen.queryByText("fast")).toBeNull()
    expect(screen.queryByRole("option", { name: /^Auto/ })).toBeNull()
  })

  it("does not flag an alias saved beside a provider", () => {
    route({ enabled: true }, [fast])
    renderField({ offersRouting: true, provider: "gw", model: "Fast" })
    expect(screen.getByRole("button")).toHaveAccessibleName("Judge model: Fast")
    expect(note()).toBeUndefined()
  })

  it("reads a model the provider offers as that model, also when an alias has its name", () => {
    route({ enabled: true }, [{ ...fast, alias: "alpha" }])
    renderField({ offersRouting: true, provider: "gw", model: "alpha" })
    expect(screen.getByRole("button")).toHaveAccessibleName("Judge model: alpha · Gateway")
    open()
    expect(screen.getAllByRole("option", { selected: true }).map((row) => row.textContent)).toEqual(
      [expect.stringContaining("alpha")]
    )
  })

  it.each([
    ["gone", []],
    ["old", [old]],
  ])("says that the alias %s does not route", (model, mappings) => {
    route({ enabled: true }, [fast, ...mappings])
    renderField({ offersRouting: true, model })
    expect(note()).toBe("No provider here offers this model or alias.")
    expect(screen.getByRole("button")).toHaveAccessibleDescription(note())
  })

  it("does not blame the model for a provider this device lacks", () => {
    route({ enabled: true }, [])
    renderField({ offersRouting: true, provider: "custom-elsewhere", model: "relay-large" })
    expect(note()).toBe("custom-elsewhere is turned off or missing on this device.")
  })

  it("says that an alias has nothing to run on", () => {
    route({ enabled: true }, [{ ...fast, providers: [{ providerId: "openai", modelId: "x" }] }])
    renderField({ offersRouting: true, model: "fast" })
    expect(note()).toBe("None of this alias's models can run now.")
  })

  it("says what answers instead of Auto while it is off", () => {
    route({ enabled: false })
    renderField({ offersRouting: true, model: "auto" })
    expect(note()).toBe("Auto is off, so the default model answers.")
  })

  it("has nothing to say about an alias, Auto or a model without a provider that will run", () => {
    route({ enabled: true }, [fast])
    for (const model of ["fast", "auto", "alpha"]) renderField({ offersRouting: true, model })
    expect(note()).toBeUndefined()
  })
})

it("does not name the provider's default where a model has to be named", () => {
  renderField({ provider: "gw", required: true })
  expect(screen.getByRole("button")).toHaveAccessibleName("Judge model: Same as the chat")
})

it("says that a provider saved alone runs its default model", () => {
  const onChange = renderField({ provider: "gw" })
  expect(screen.getByRole("button")).toHaveAccessibleName("Judge model: Default model of Gateway")
  open()
  fireEvent.click(screen.getByRole("option", { name: "Same as the chat" }))
  expect(onChange).toHaveBeenCalledWith(null)
})
