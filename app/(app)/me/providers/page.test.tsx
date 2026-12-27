/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

const setProviderConfig = jest.fn(async (_id: string, _patch: unknown): Promise<void> => undefined)
// The store works a patch function out from the stored row; so does this.
const applyProviderConfig = (id: string, patch: (row: unknown) => unknown) =>
  setProviderConfig(
    id,
    patch((settingsRef.current?.providerSettings as Record<string, unknown> | undefined)?.[id])
  )
const setDefaultProvider = jest.fn(async (): Promise<void> => undefined)

const settingsRef: { current: Record<string, unknown> | null } = {
  current: { defaultProvider: "anthropic", providerSettings: {} },
}

jest.mock("@/stores/settings", () => ({
  useSettingsStore: (
    selector: (s: {
      settings: Record<string, unknown> | null
      setProviderConfig: typeof applyProviderConfig
      setDefaultProvider: typeof setDefaultProvider
    }) => unknown
  ) =>
    selector({
      settings: settingsRef.current,
      setProviderConfig: applyProviderConfig,
      setDefaultProvider,
    }),
}))

// Render Radix Select as a native <select> so onValueChange is drivable.
jest.mock("@/components/ui/select", () => {
  const React = jest.requireActual("react")
  const collect = (nodes: unknown, items: unknown[]) => {
    React.Children.forEach(
      nodes,
      (child: { type?: { __isItem?: boolean }; props?: Record<string, unknown> }) => {
        if (!child || typeof child !== "object" || !child.props) return
        if (child.type?.__isItem) items.push(child)
        else if (child.props.children) collect(child.props.children, items)
      }
    )
  }
  const Select = ({ value, onValueChange, children }: Record<string, unknown>) => {
    const items: { props: { value: string; children: unknown } }[] = []
    collect(children, items as unknown[])
    return React.createElement(
      "select",
      {
        "data-testid": "byok-provider",
        value: value as string,
        onChange: (e: { target: { value: string } }) =>
          (onValueChange as (v: string) => void)(e.target.value),
      },
      items.map((it) =>
        React.createElement(
          "option",
          { key: it.props.value, value: it.props.value },
          it.props.value
        )
      )
    )
  }
  const Item = ({ value, children }: Record<string, unknown>) =>
    React.createElement(React.Fragment, null, children ?? value)
  Item.__isItem = true
  const passthrough = ({ children }: { children?: unknown }) =>
    React.createElement(React.Fragment, null, children)
  return {
    Select,
    SelectItem: Item,
    SelectTrigger: passthrough,
    SelectValue: passthrough,
    SelectContent: passthrough,
  }
})

// Records which screens take the sensitive-screen protection (F23).
const mockSensitiveScreen = jest.fn()
jest.mock("@/hooks/use-sensitive-screen", () => ({
  useSensitiveScreen: (active?: boolean) => mockSensitiveScreen(active ?? true),
}))

jest.mock("@/components/settings/provider/routing/model-alias-list", () => ({
  ModelAliasList: () => "host aliases",
}))
const mockFollowsHost = jest.fn(() => false)
jest.mock("@/hooks/ai/use-aliases-follow-host", () => ({
  useAliasesFollowHost: () => mockFollowsHost(),
}))

import MobileProvidersPage from "./page"

beforeEach(() => {
  settingsRef.current = { defaultProvider: "anthropic", providerSettings: {} }
  jest.clearAllMocks()
})

describe("MobileProvidersPage (BYOK)", () => {
  it("shows the Host's aliases on a paired phone only", () => {
    const { unmount } = render(<MobileProvidersPage />)
    expect(screen.queryByTestId("me-section-aliases")).not.toBeInTheDocument()
    unmount()
    mockFollowsHost.mockReturnValueOnce(true)
    render(<MobileProvidersPage />)
    expect(screen.getByTestId("me-section-aliases")).toHaveTextContent("host aliases")
  })

  it("saves the entered key via setProviderConfig and makes it the default provider", async () => {
    render(<MobileProvidersPage />)
    fireEvent.change(screen.getByTestId("byok-api-key"), { target: { value: " sk-ant-123 " } })
    fireEvent.click(screen.getByTestId("byok-save"))
    expect(setProviderConfig).toHaveBeenCalledWith("anthropic", {
      enabled: true,
      apiKey: "sk-ant-123",
      baseURL: "",
    })
    await waitFor(() => expect(setDefaultProvider).toHaveBeenCalledWith("anthropic"))
  })

  it("leaves the default of a paired Host alone, which runs nothing on this phone's key", async () => {
    mockFollowsHost.mockReturnValue(true)
    try {
      render(<MobileProvidersPage />)
      fireEvent.change(screen.getByTestId("byok-api-key"), { target: { value: "sk-ant-123" } })
      fireEvent.click(screen.getByTestId("byok-save"))
      await waitFor(() => expect(screen.getByTestId("byok-save")).toHaveTextContent(/saved/i))
      expect(setProviderConfig).toHaveBeenCalled()
      expect(setDefaultProvider).not.toHaveBeenCalled()
    } finally {
      mockFollowsHost.mockReturnValue(false)
    }
  })

  it("keeps the provider key screen out of screenshots and the app switcher", () => {
    mockSensitiveScreen.mockClear()
    render(<MobileProvidersPage />)
    expect(mockSensitiveScreen).toHaveBeenCalledWith(true)
  })

  it("disables save until a key or base URL is entered", () => {
    render(<MobileProvidersPage />)
    expect(screen.getByTestId("byok-save")).toBeDisabled()
    fireEvent.change(screen.getByTestId("byok-api-key"), { target: { value: "k" } })
    expect(screen.getByTestId("byok-save")).not.toBeDisabled()
  })

  it.each([
    ["key", { apiKey: "fake-stored" }, "byok-api-key"],
    ["address", { baseURL: "https://gateway.test/v1" }, "byok-base-url"],
  ])("clears the only stored %s", async (_field, row, input) => {
    settingsRef.current = { defaultProvider: "openai", providerSettings: { openai: row } }
    render(<MobileProvidersPage />)
    fireEvent.change(screen.getByTestId(input), { target: { value: "" } })
    fireEvent.click(screen.getByTestId("byok-save"))
    await waitFor(() =>
      expect(setProviderConfig).toHaveBeenCalledWith(
        "openai",
        expect.objectContaining({ apiKey: "", baseURL: "" })
      )
    )
    // Nothing is left to run on, so it is not made the default again.
    expect(setDefaultProvider).not.toHaveBeenCalled()
  })

  it("loads the stored key when switching providers", () => {
    settingsRef.current = {
      defaultProvider: "anthropic",
      providerSettings: { openai: { apiKey: "sk-oai" } },
    }
    render(<MobileProvidersPage />)
    fireEvent.change(screen.getByTestId("byok-provider"), { target: { value: "openai" } })
    expect(screen.getByTestId("byok-api-key")).toHaveValue("sk-oai")
  })

  it("waits for the settings, so a page opened early cannot save over the stored key", async () => {
    settingsRef.current = null
    const { rerender } = render(<MobileProvidersPage />)
    expect(screen.queryByTestId("byok-save")).not.toBeInTheDocument()

    settingsRef.current = {
      defaultProvider: "openai",
      providerSettings: { openai: { apiKey: "fake-stored" } },
    }
    rerender(<MobileProvidersPage />)
    expect(screen.getByTestId("byok-api-key")).toHaveValue("fake-stored")
    fireEvent.change(screen.getByTestId("byok-base-url"), {
      target: { value: "https://gateway.test/v1" },
    })
    fireEvent.click(screen.getByTestId("byok-save"))
    await waitFor(() =>
      expect(setProviderConfig).toHaveBeenCalledWith("openai", {
        enabled: true,
        apiKey: "fake-stored",
        baseURL: "https://gateway.test/v1",
      })
    )
  })

  it("keeps an address saved without a key, and leaves the default alone", async () => {
    render(<MobileProvidersPage />)
    fireEvent.change(screen.getByTestId("byok-provider"), { target: { value: "openai" } })
    fireEvent.change(screen.getByTestId("byok-base-url"), {
      target: { value: "https://gateway.test/v1" },
    })
    fireEvent.click(screen.getByTestId("byok-save"))
    await waitFor(() => expect(screen.getByTestId("byok-save")).toHaveTextContent(/^Saved$/))
    expect(setProviderConfig.mock.calls).toEqual([
      ["openai", { apiKey: "", baseURL: "https://gateway.test/v1" }],
    ])
    expect(setDefaultProvider).not.toHaveBeenCalled()
  })

  it("opens on a provider it offers when the default is not one of them", () => {
    settingsRef.current = { defaultProvider: "custom-elsewhere", providerSettings: {} }
    render(<MobileProvidersPage />)
    expect(screen.getByTestId("byok-provider")).toHaveValue("anthropic")
  })
})
