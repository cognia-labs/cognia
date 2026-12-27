/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

const saveMock = jest.fn()
let settingsState: Record<string, unknown> = {}
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      settings: settingsState,
      save: (edit: unknown) => saveMock(typeof edit === "function" ? edit(settingsState) : edit),
    }),
}))

import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import { AutoRoutingSection } from "./auto-routing-section"

mountWindowedRows()

const ENABLED_AUTO = {
  enabled: true,
  candidateAliases: ["fast", "balanced", "powerful"],
}

const TWO_PROVIDERS = {
  anthropic: { providerId: "anthropic", enabled: true, enabledModels: ["claude"] },
  openai: { providerId: "openai", enabled: true, enabledModels: ["gpt-4o"] },
}

beforeEach(() => {
  saveMock.mockClear()
  settingsState = {}
})

describe("AutoRoutingSection", () => {
  it("renders default OFF and toggles enabled via a save patch", () => {
    render(<AutoRoutingSection />)
    const toggle = screen.getByRole("switch", { name: "enabled" })
    expect(toggle).toHaveAttribute("aria-checked", "false")
    fireEvent.click(toggle)
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({
        enabled: true,
        candidateAliases: ["fast", "balanced", "powerful"],
      }),
    })
  })

  it("persists in-range thresholds and ignores out-of-range values", () => {
    settingsState = {
      autoRouting: {
        enabled: true,
        thresholds: { balanced: 0.34, powerful: 0.67 },
        candidateAliases: ["fast", "balanced", "powerful"],
      },
    }
    render(<AutoRoutingSection />)
    fireEvent.change(screen.getByLabelText("thresholdBalanced"), { target: { value: "0.4" } })
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({ thresholds: { balanced: 0.4, powerful: 0.67 } }),
    })
    fireEvent.change(screen.getByLabelText("thresholdPowerful"), { target: { value: "0.8" } })
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({ thresholds: { balanced: 0.4, powerful: 0.8 } }),
    })
    // Out-of-range is dropped.
    saveMock.mockClear()
    fireEvent.change(screen.getByLabelText("thresholdPowerful"), { target: { value: "5" } })
    expect(saveMock).not.toHaveBeenCalled()
  })

  it("refuses a pair out of order, says why, and saves it once it is repaired", () => {
    settingsState = {
      autoRouting: { ...ENABLED_AUTO, thresholds: { balanced: 0.34, powerful: 0.67 } },
    }
    render(<AutoRoutingSection />)
    const balanced = screen.getByLabelText("thresholdBalanced")
    const powerful = screen.getByLabelText("thresholdPowerful")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    for (const value of ["0.7", "0.67", ""]) {
      fireEvent.change(balanced, { target: { value } })
      expect(screen.getByRole("alert")).toHaveTextContent("thresholdsInvalid")
      expect(balanced).toBeInvalid()
      expect(balanced).toHaveAccessibleDescription("thresholdsInvalid")
    }
    expect(saveMock).not.toHaveBeenCalled()

    // What was typed stays while the other field is corrected.
    fireEvent.change(balanced, { target: { value: "0.7" } })
    fireEvent.blur(balanced)
    fireEvent.change(powerful, { target: { value: "0.9" } })
    expect(saveMock).toHaveBeenCalledTimes(1)
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({ thresholds: { balanced: 0.7, powerful: 0.9 } }),
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("disables the threshold inputs when auto routing is off", () => {
    render(<AutoRoutingSection />)
    expect(screen.getByLabelText("thresholdBalanced")).toBeDisabled()
    expect(screen.getByLabelText("thresholdPowerful")).toBeDisabled()
  })

  it("persists the default-selection and local-only switches", () => {
    settingsState = { autoRouting: ENABLED_AUTO }
    render(<AutoRoutingSection />)
    fireEvent.click(screen.getByRole("switch", { name: "defaultSelection" }))
    expect(saveMock).toHaveBeenLastCalledWith({
      autoRouting: expect.objectContaining({ defaultSelection: "auto" }),
    })
    fireEvent.click(screen.getByRole("switch", { name: "localOnly" }))
    expect(saveMock).toHaveBeenLastCalledWith({
      autoRouting: expect.objectContaining({
        dataPolicy: expect.objectContaining({ locality: "local-only" }),
      }),
    })
  })

  it("keeps the local-only policy editable while auto routing is off, since it also binds background work", () => {
    settingsState = {
      autoRouting: { enabled: false, dataPolicy: { locality: "local-only" } },
    }
    render(<AutoRoutingSection />)
    const toggle = screen.getByRole("switch", { name: "localOnly" })
    expect(toggle).toBeEnabled()
    expect(toggle).toHaveAttribute("aria-checked", "true")
    fireEvent.click(toggle)
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({
        enabled: false,
        dataPolicy: expect.objectContaining({ locality: "any" }),
      }),
    })
  })

  it("persists judge.enabled and merges with the stored judge object", () => {
    settingsState = {
      autoRouting: { ...ENABLED_AUTO, judge: { enabled: false, uncertaintyBand: 0.12 } },
    }
    render(<AutoRoutingSection />)
    fireEvent.click(screen.getByRole("switch", { name: "judgeEnabled" }))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({
        judge: expect.objectContaining({ enabled: true, uncertaintyBand: 0.12 }),
      }),
    })
  })

  it("persists judge band and timeout within range and drops out-of-range values", () => {
    settingsState = {
      autoRouting: { ...ENABLED_AUTO, judge: { enabled: true, uncertaintyBand: 0.08 } },
    }
    render(<AutoRoutingSection />)
    fireEvent.change(screen.getByLabelText("judgeUncertaintyBand"), { target: { value: "0.2" } })
    fireEvent.blur(screen.getByLabelText("judgeUncertaintyBand"))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({
        judge: expect.objectContaining({ uncertaintyBand: 0.2 }),
      }),
    })
    fireEvent.change(screen.getByLabelText("judgeTimeoutMs"), { target: { value: "900" } })
    fireEvent.blur(screen.getByLabelText("judgeTimeoutMs"))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({
        judge: expect.objectContaining({ timeoutMs: 900 }),
      }),
    })
    saveMock.mockClear()
    fireEvent.change(screen.getByLabelText("judgeTimeoutMs"), { target: { value: "50" } })
    expect(saveMock).not.toHaveBeenCalled()
    fireEvent.blur(screen.getByLabelText("judgeTimeoutMs"))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({
        judge: expect.objectContaining({ timeoutMs: 100 }),
      }),
    })
  })

  it("keeps the judge inputs disabled until both auto routing and the judge are on", () => {
    settingsState = { autoRouting: { ...ENABLED_AUTO, judge: { enabled: false } } }
    render(<AutoRoutingSection />)
    expect(screen.getByLabelText("judgeUncertaintyBand")).toBeDisabled()
    expect(screen.getByLabelText("judgeTimeoutMs")).toBeDisabled()
  })

  it("clears the router model back to the utility default", () => {
    settingsState = {
      autoRouting: {
        ...ENABLED_AUTO,
        judge: { enabled: true },
        routerModel: { provider: "openai", model: "gpt-4o", priority: 0 },
      },
    }
    render(<AutoRoutingSection />)
    fireEvent.click(screen.getByRole("button", { name: /^routerModel/ }))
    fireEvent.click(screen.getByRole("option", { name: "routerModelClear" }))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({ routerModel: undefined }),
    })
  })

  it("persists the cache switch and TTL, and disables TTL while caching is off", () => {
    settingsState = { autoRouting: { ...ENABLED_AUTO, enableCache: false, cacheTTL: 300 } }
    render(<AutoRoutingSection />)
    expect(screen.getByLabelText("cacheTtl")).toBeDisabled()
    fireEvent.click(screen.getByRole("switch", { name: "cacheEnabled" }))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({ enableCache: true }),
    })
    saveMock.mockClear()
    settingsState = { autoRouting: { ...ENABLED_AUTO, enableCache: true, cacheTTL: 300 } }
    render(<AutoRoutingSection />)
    fireEvent.change(screen.getByLabelText("cacheTtl"), { target: { value: "600" } })
    fireEvent.blur(screen.getByLabelText("cacheTtl"))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({ cacheTTL: 600 }),
    })
  })

  it("adds a provider to preferred and removes it from excluded in the same patch", () => {
    settingsState = {
      autoRouting: {
        ...ENABLED_AUTO,
        preferredProviders: [],
        excludedProviders: ["anthropic"],
      },
      providerSettings: TWO_PROVIDERS,
      customProviders: [],
    }
    render(<AutoRoutingSection />)
    fireEvent.click(screen.getByTestId("auto-preferred-anthropic"))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({
        preferredProviders: ["anthropic"],
        excludedProviders: [],
      }),
    })
  })

  it("adds a provider to excluded and removes it from preferred in the same patch", () => {
    settingsState = {
      autoRouting: {
        ...ENABLED_AUTO,
        preferredProviders: ["openai"],
        excludedProviders: [],
      },
      providerSettings: TWO_PROVIDERS,
      customProviders: [],
    }
    render(<AutoRoutingSection />)
    fireEvent.click(screen.getByTestId("auto-excluded-openai"))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({
        preferredProviders: [],
        excludedProviders: ["openai"],
      }),
    })
  })

  it("keeps exclusions editable while Auto is off, because background work follows them", () => {
    settingsState = {
      autoRouting: { ...ENABLED_AUTO, enabled: false },
      providerSettings: TWO_PROVIDERS,
      customProviders: [],
    }
    render(<AutoRoutingSection />)
    expect(screen.getByTestId("auto-preferred-openai")).toBeDisabled()
    fireEvent.click(screen.getByTestId("auto-excluded-openai"))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({ excludedProviders: ["openai"] }),
    })
  })

  it("removes a provider from its list when the chip is toggled off", () => {
    settingsState = {
      autoRouting: { ...ENABLED_AUTO, preferredProviders: ["anthropic", "openai"] },
      providerSettings: TWO_PROVIDERS,
      customProviders: [],
    }
    render(<AutoRoutingSection />)
    fireEvent.click(screen.getByTestId("auto-preferred-anthropic"))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({ preferredProviders: ["openai"] }),
    })
  })

  it("parses the cost cap in cents and maps an empty field back to undefined", async () => {
    const user = userEvent.setup()
    settingsState = { autoRouting: { ...ENABLED_AUTO, maxCostPerRequest: 50 } }
    render(<AutoRoutingSection />)
    const input = screen.getByLabelText("maxCostPerRequest")
    await user.clear(input)
    await user.tab()
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({ maxCostPerRequest: undefined }),
    })
    saveMock.mockClear()
    fireEvent.change(input, { target: { value: "250" } })
    fireEvent.blur(input)
    expect(saveMock).toHaveBeenLastCalledWith({
      autoRouting: expect.objectContaining({ maxCostPerRequest: 250 }),
    })
  })

  it("writes a category alias through the category select", async () => {
    const user = userEvent.setup()
    settingsState = {
      autoRouting: ENABLED_AUTO,
      modelMappings: [
        { id: "m1", alias: "code-tier", enabled: true, providers: [] },
        { id: "m2", alias: "off-tier", enabled: false, providers: [] },
      ],
    }
    render(<AutoRoutingSection />)
    await user.click(screen.getByRole("combobox", { name: "taskCategory.coding" }))
    await user.click(await screen.findByRole("option", { name: "code-tier" }))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({ categoryAliases: { coding: "code-tier" } }),
    })
    // Disabled aliases are not offered.
    expect(screen.queryByRole("option", { name: "off-tier" })).not.toBeInTheDocument()
  })

  it("deletes the category key when the follow-ladder option is chosen", async () => {
    const user = userEvent.setup()
    settingsState = {
      autoRouting: { ...ENABLED_AUTO, categoryAliases: { coding: "code-tier" } },
      modelMappings: [{ id: "m1", alias: "code-tier", enabled: true, providers: [] }],
    }
    render(<AutoRoutingSection />)
    await user.click(screen.getByRole("combobox", { name: "taskCategory.coding" }))
    await user.click(await screen.findByRole("option", { name: "categoryFollowLadder" }))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({ categoryAliases: {} }),
    })
  })

  it("persists the fallback tier alias and provider selects", async () => {
    const user = userEvent.setup()
    settingsState = {
      autoRouting: ENABLED_AUTO,
      providerSettings: TWO_PROVIDERS,
      customProviders: [],
    }
    render(<AutoRoutingSection />)
    await user.click(screen.getByRole("combobox", { name: "fallbackTier" }))
    await user.click(await screen.findByRole("option", { name: "powerful" }))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({ fallbackTier: "powerful" }),
    })
    await user.click(screen.getByRole("combobox", { name: "fallbackProvider" }))
    await user.click(await screen.findByRole("option", { name: "OpenAI" }))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({ fallbackProvider: "openai" }),
    })
  })

  it("clears the fallback provider through the none option", async () => {
    const user = userEvent.setup()
    settingsState = {
      autoRouting: { ...ENABLED_AUTO, fallbackProvider: "openai" },
      providerSettings: TWO_PROVIDERS,
      customProviders: [],
    }
    render(<AutoRoutingSection />)
    await user.click(screen.getByRole("combobox", { name: "fallbackProvider" }))
    await user.click(await screen.findByRole("option", { name: "fallbackNone" }))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({ fallbackProvider: undefined }),
    })
  })

  it("persists the routing-indicator switch even while auto routing is off", () => {
    settingsState = { autoRouting: { enabled: false, showRoutingIndicator: true } }
    render(<AutoRoutingSection />)
    const toggle = screen.getByRole("switch", { name: "showIndicator" })
    expect(toggle).not.toBeDisabled()
    fireEvent.click(toggle)
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({ showRoutingIndicator: false }),
    })
  })

  it("stores the cache time that was typed after the old one was cleared", async () => {
    const user = userEvent.setup()
    settingsState = { autoRouting: { ...ENABLED_AUTO, enableCache: true, cacheTTL: 300 } }
    render(<AutoRoutingSection />)
    const input = screen.getByLabelText("cacheTtl")
    await user.clear(input)
    await user.type(input, "600")
    await user.tab()
    expect(saveMock.mock.calls).toEqual([
      [{ autoRouting: expect.objectContaining({ cacheTTL: 600 }) }],
    ])
  })

  it("keeps what another edit stored since the section was drawn", () => {
    settingsState = { autoRouting: { ...ENABLED_AUTO, cacheTTL: 300, judge: { enabled: true } } }
    render(<AutoRoutingSection />)
    settingsState = {
      autoRouting: { ...ENABLED_AUTO, cacheTTL: 900, judge: { enabled: true, timeoutMs: 700 } },
    }
    fireEvent.change(screen.getByLabelText("judgeUncertaintyBand"), { target: { value: "0.2" } })
    fireEvent.blur(screen.getByLabelText("judgeUncertaintyBand"))
    expect(saveMock).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({
        cacheTTL: 900,
        judge: { enabled: true, uncertaintyBand: 0.2, timeoutMs: 700 },
      }),
    })
  })
})
