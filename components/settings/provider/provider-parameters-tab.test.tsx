import { act, fireEvent, render, screen } from "@testing-library/react"
import { getSchemaForProvider } from "@cognia/provider-core/providers/provider-parameter-schemas"
import type { UserProviderSettings } from "@cognia/provider-types"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { HOVER_REVEAL_REQUIRED_VARIANTS } from "@/lib/ui/hover-reveal"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { ProviderParametersTab } from "./provider-parameters-tab"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

const settings: UserProviderSettings = {
  providerId: "custom-openai",
  enabled: true,
  defaultModel: "gpt-compatible",
}

describe("ProviderParametersTab", () => {
  it("renders an inherited custom-provider schema and reports source-neutral updates", () => {
    const onSettingsChange = jest.fn()
    const schema = getSchemaForProvider("custom-openai", {
      "custom-openai": { apiProtocol: "openai", name: "Private Gateway" },
    })

    render(
      <ProviderParametersTab
        providerId="custom-openai"
        settings={settings}
        schema={schema}
        onSettingsChange={onSettingsChange}
      />
    )

    fireEvent.click(screen.getByText("advanced"))
    fireEvent.change(screen.getByLabelText("openai.seed.label"), {
      target: { value: "42", valueAsNumber: 42 },
    })

    expect(onSettingsChange.mock.calls[0][0](settings)).toEqual({
      advancedParams: { "openai.seed": 42 },
    })
  })

  it("clears provider concurrency with the connection reset", () => {
    const onSettingsChange = jest.fn()
    render(
      <ProviderParametersTab
        providerId="openai"
        settings={{
          ...settings,
          providerId: "openai",
          connectionParams: { concurrentLimit: 3 },
        }}
        onSettingsChange={onSettingsChange}
      />
    )

    fireEvent.click(screen.getAllByTitle("resetAll")[2])

    expect(onSettingsChange).toHaveBeenCalledWith({
      connectionParams: {
        concurrentLimit: undefined,
        maxRetries: undefined,
      },
    })
  })

  it("keeps each section's reset reachable without a hover", () => {
    render(
      <ProviderParametersTab providerId="openai" settings={settings} onSettingsChange={jest.fn()} />
    )
    const resets = screen.getAllByTitle("resetAll")
    expect(resets.length).toBeGreaterThan(0)
    for (const reset of resets) {
      // Focus, an open popup and touch reveal it too; it only ever fades.
      for (const variant of HOVER_REVEAL_REQUIRED_VARIANTS.control) {
        expect(reset).toHaveClass(variant)
      }
      expect(reset).not.toHaveClass("invisible", "pointer-events-none")
    }
  })
})

describe("changes made faster than they are stored", () => {
  const fixture = createRecreatedDbTestFixture()
  beforeAll(fixture.initialize)
  afterAll(fixture.dispose)
  beforeEach(async () => {
    await fixture.restore()
    useSettingsStore.setState({ settings: null, loaded: false })
  })

  /** The tab over the real store, as the provider page mounts it. */
  function StoredParameters() {
    const row = useSettingsStore((state) => state.settings?.providerSettings?.openai)
    return (
      <ProviderParametersTab
        providerId="openai"
        settings={row!}
        onSettingsChange={(patch) => useSettingsStore.getState().setProviderConfig("openai", patch)}
      />
    )
  }

  it("keeps every one of them, in every section", async () => {
    await saveSettings({
      providerSettings: {
        openai: {
          providerId: "openai",
          enabled: true,
          defaultModel: "",
          inferenceDefaults: { topP: 0.5 },
        },
      },
    })
    await useSettingsStore.getState().load()
    render(<StoredParameters />)
    for (const section of ["connectionSection", "advanced"]) {
      fireEvent.click(screen.getByText(section))
    }

    const numbers = screen.getAllByRole<HTMLInputElement>("spinbutton")
    expect(numbers.length).toBeGreaterThan(3)
    // None of the saves has come back when the next change is made.
    for (const [index, input] of numbers.entries()) {
      fireEvent.change(input, { target: { value: String(index + 11) } })
    }
    await act(() => useSettingsStore.getState().providerEditsSettled())

    const row = (await getSettings()).providerSettings!.openai
    const stored = {
      ...row.inferenceDefaults,
      ...row.providerSpecificParams,
      ...row.connectionParams,
      ...row.advancedParams,
    }
    expect(stored).toEqual({
      topP: 0.5,
      ...Object.fromEntries(numbers.map((input, index) => [input.id, index + 11])),
    })
  })
})
