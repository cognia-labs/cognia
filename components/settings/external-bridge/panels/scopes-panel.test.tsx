import { fireEvent, render, screen } from "@testing-library/react"

import { BridgeScopesPanel } from "./scopes-panel"
import {
  ALL_BRIDGE_SCOPES,
  type ExternalBridgeSettings,
} from "@cognia/plugin-contract/types/external-bridge/index"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join(",")}` : key,
}))

function setup(over: Partial<ExternalBridgeSettings> = {}) {
  const onChange = jest.fn()
  const settings: ExternalBridgeSettings = {
    enabled: true,
    enabledScopes: ["memory:read"],
    ...over,
  } as ExternalBridgeSettings
  render(<BridgeScopesPanel settings={settings} onChange={onChange} />)
  return { onChange }
}

describe("BridgeScopesPanel", () => {
  it("renders every declared scope", () => {
    setup()

    expect(ALL_BRIDGE_SCOPES.length).toBe(27)
    for (const scope of ALL_BRIDGE_SCOPES) {
      expect(screen.getByTestId(`bridge-scope-row-${scope}`)).toBeInTheDocument()
    }
  })

  it("buckets scopes under namespace headings", () => {
    setup()

    expect(screen.getByTestId("bridge-scope-group-runtime")).toBeInTheDocument()
    expect(screen.getByTestId("bridge-scope-group-memory")).toBeInTheDocument()
    expect(screen.getByTestId("bridge-scope-group-workflow")).toBeInTheDocument()
    expect(screen.getByTestId("bridge-scope-group-retrieval")).toBeInTheDocument()
  })

  it("grants a scope", () => {
    const { onChange } = setup({ enabledScopes: [] })

    fireEvent.click(screen.getByRole("switch", { name: "scopes.toggleAria:issues:read" }))

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ enabledScopes: ["issues:read"] })
    )
  })

  it("revokes a granted scope", () => {
    const { onChange } = setup({ enabledScopes: ["memory:read", "issues:read"] })

    fireEvent.click(screen.getByRole("switch", { name: "scopes.toggleAria:memory:read" }))

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ enabledScopes: ["issues:read"] })
    )
  })

  it("offers every scope as a live switch", () => {
    setup({ enabledScopes: [] })
    for (const scope of ALL_BRIDGE_SCOPES) {
      expect(screen.getByRole("switch", { name: `scopes.toggleAria:${scope}` })).toBeEnabled()
    }
  })

  it("counts granted scopes against the total", () => {
    setup({ enabledScopes: ["memory:read", "issues:read"] })
    expect(
      screen.getByText(`scopes.grantedCount:2,${ALL_BRIDGE_SCOPES.length}`)
    ).toBeInTheDocument()
  })
})
