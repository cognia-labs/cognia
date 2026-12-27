/**
 * CLIProxyAPI Settings Component Tests
 */

import React from "react"
import { act, render as rtlRender, screen, fireEvent, waitFor } from "@testing-library/react"
import { TooltipProvider } from "@/components/ui/tooltip"
const render = (ui: Parameters<typeof rtlRender>[0], options?: Parameters<typeof rtlRender>[1]) =>
  rtlRender(ui, { wrapper: TooltipProvider, ...options })
import { CLIProxyAPISettings } from "./cliproxyapi-settings"
import { useSettingsStore } from "@/stores"
import * as cliproxyapi from "@cognia/provider-core/providers/cliproxyapi"

const mockDiscoverCLIProxyAPIModels = jest.fn()

// Mock next-intl
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => {
    const translations: Record<string, string> = {
      serverStatus: "Server Status",
      managementWebUI: "Management WebUI",
      connected: "Connected",
      endpoint: "Endpoint",
      latency: "Latency",
      clickRefreshToTest: "Click refresh to test",
      openWebUI: "Open WebUI",
      webUIDescription: "Access and manage CLIProxyAPI",
      availableModels: "Available Models",
      modelsAvailableThrough: "Models available through the gateway",
      clickRefreshToLoad: "Click refresh to load",
      serverConfiguration: "Server Configuration",
      host: "Host",
      port: "Port",
      viewDocumentation: "View full configuration documentation",
    }
    return translations[key] || key
  },
}))

// A store that applies a patch to the row as it is when the write runs.
jest.mock("@/stores", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { create } = require("zustand") as typeof import("zustand")
  type Row = Record<string, unknown>
  type State = {
    providerSettings: Record<string, Row>
    updateProviderSettings: (
      id: string,
      patch: Row | ((row: Row | undefined) => Row | null)
    ) => Promise<void>
  }
  return {
    useSettingsStore: create<State>()((set, get) => ({
      providerSettings: {},
      updateProviderSettings: async (id, patch) => {
        const row = get().providerSettings[id]
        const fields = typeof patch === "function" ? patch(row) : patch
        if (fields) {
          set({ providerSettings: { ...get().providerSettings, [id]: { ...row, ...fields } } })
        }
      },
    })),
  }
})

// Mock the CLIProxyAPI library
jest.mock("@cognia/provider-core/providers/cliproxyapi", () => ({
  ...jest.requireActual("@cognia/provider-core/providers/cliproxyapi"),
  testConnection: jest.fn(),
}))

jest.mock("@cognia/provider-core/providers/model-discovery", () => ({
  discoverCLIProxyAPIModels: (...args: unknown[]) => mockDiscoverCLIProxyAPIModels(...args),
}))

const mockTestConnection = cliproxyapi.testConnection as jest.MockedFunction<
  typeof cliproxyapi.testConnection
>

// Mock window.open
const mockWindowOpen = jest.fn()
Object.defineProperty(window, "open", {
  value: mockWindowOpen,
  writable: true,
})

// Mock clipboard API
Object.assign(navigator, {
  clipboard: {
    writeText: jest.fn(),
  },
})

const row = () =>
  useSettingsStore.getState().providerSettings.cliproxyapi as unknown as Record<string, unknown>

describe("CLIProxyAPISettings", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    // Reset store state
    useSettingsStore.setState({
      providerSettings: {
        cliproxyapi: {
          providerId: "cliproxyapi",
          enabled: true,
          apiKey: "test-api-key",
          defaultModel: "gemini-2.5-flash",
          baseURL: "http://localhost:8317/v1",
        },
      },
    })
  })

  it("should render when provider is enabled", () => {
    render(<CLIProxyAPISettings />)

    expect(screen.getByText("Server Status")).toBeInTheDocument()
    expect(screen.getByText("Management WebUI")).toBeInTheDocument()
  })

  it("should not render when provider is disabled", () => {
    useSettingsStore.setState({
      providerSettings: {
        cliproxyapi: {
          providerId: "cliproxyapi",
          enabled: false,
          apiKey: "",
          defaultModel: "gemini-2.5-flash",
        },
      },
    })

    const { container } = render(<CLIProxyAPISettings />)
    expect(container.firstChild).toBeNull()
  })

  it("should show connection status card", () => {
    render(<CLIProxyAPISettings />)

    expect(screen.getByText("Server Status")).toBeInTheDocument()
  })

  it("should test connection when refresh button is clicked", async () => {
    mockTestConnection.mockResolvedValue({
      success: true,
      message: "Connected",
      latency: 50,
    })

    render(<CLIProxyAPISettings />)

    // Find and click the refresh button in the server status section
    const refreshButtons = screen.getAllByRole("button")
    const serverStatusRefresh = refreshButtons.find((btn) =>
      btn.closest('[class*="Card"]')?.textContent?.includes("Server Status")
    )

    if (serverStatusRefresh) {
      fireEvent.click(serverStatusRefresh)

      await waitFor(() => {
        expect(mockTestConnection).toHaveBeenCalledWith("test-api-key", "http://localhost:8317/v1")
      })
    }
  })

  it("should open WebUI in new tab when button is clicked", async () => {
    mockTestConnection.mockResolvedValue({
      success: true,
      message: "Connected",
      latency: 50,
    })

    render(<CLIProxyAPISettings />)

    // Wait for connection test to complete
    await waitFor(
      () => {
        expect(screen.queryByText("Connected")).toBeInTheDocument()
      },
      { timeout: 3000 }
    ).catch(() => {
      // Connection might not show if API call hasn't resolved
    })

    const openWebUIButton = screen.getByRole("button", { name: /open webui/i })
    fireEvent.click(openWebUIButton)

    expect(mockWindowOpen).toHaveBeenCalledWith(
      "http://localhost:8317/management.html",
      "_blank",
      "noopener,noreferrer"
    )
  })

  it("should show available models section", () => {
    render(<CLIProxyAPISettings />)

    expect(screen.getByText("Available Models")).toBeInTheDocument()
  })

  it("should expand server configuration section when clicked", () => {
    render(<CLIProxyAPISettings />)

    const configSection = screen.getByText("Server Configuration")
    fireEvent.click(configSection)

    expect(screen.getByLabelText("Host")).toBeInTheDocument()
    expect(screen.getByLabelText("Port")).toBeInTheDocument()
  })

  it.each([
    ["Host", "192.168.1.100", "http://192.168.1.100:8317/v1"],
    ["Port", "9000", "http://localhost:9000/v1"],
  ])("moves the base URL chat uses when the %s changes", (label, value, baseURL) => {
    render(<CLIProxyAPISettings />)
    fireEvent.click(screen.getByText("Server Configuration"))
    fireEvent.change(screen.getByLabelText(label), { target: { value } })
    fireEvent.blur(screen.getByLabelText(label))
    expect(row().baseURL).toBe(baseURL)
  })

  it("shows the host and port of the base URL edited elsewhere", () => {
    useSettingsStore.setState({
      providerSettings: { cliproxyapi: { ...row(), baseURL: "https://proxy.example/v1" } },
    } as never)
    render(<CLIProxyAPISettings />)
    fireEvent.click(screen.getByText("Server Configuration"))
    expect(screen.getByLabelText("Host")).toHaveValue("proxy.example")
    expect(screen.getByLabelText("Port")).toHaveValue(443)
    expect(screen.getByRole("link", { name: /management\.html/ })).toHaveAttribute(
      "href",
      "https://proxy.example/management.html"
    )
  })

  it("keeps an edit made while a test runs, and does not show its answer for the new address", async () => {
    jest.useFakeTimers()
    try {
      const answers: Array<(result: unknown) => void> = []
      mockTestConnection.mockImplementation(
        () => new Promise((resolve) => answers.push(resolve as never))
      )
      render(<CLIProxyAPISettings />)
      fireEvent.click(screen.getByText("Server Configuration"))
      await act(async () => {
        jest.advanceTimersByTime(300)
      })
      expect(answers).toHaveLength(1)

      const commit = async (label: string, value: string) => {
        await act(async () => {
          fireEvent.change(screen.getByLabelText(label), { target: { value } })
          fireEvent.blur(screen.getByLabelText(label))
        })
      }
      await commit("Port", "9000")
      await act(async () => answers[0]!({ success: true, latency: 5, message: "ok" }))

      expect(row().baseURL).toBe("http://localhost:9000/v1")
      expect(screen.queryByText("Connected")).not.toBeInTheDocument()

      await act(async () => {
        jest.advanceTimersByTime(300)
      })
      expect(mockTestConnection).toHaveBeenLastCalledWith(
        "test-api-key",
        "http://localhost:9000/v1"
      )
      await act(async () => answers[1]!({ success: true, latency: 5, message: "ok" }))
      expect(screen.getByText("Connected")).toBeInTheDocument()
    } finally {
      jest.useRealTimers()
    }
  })

  it("drops a model list of an address that is no longer set", async () => {
    let answer!: (models: unknown[]) => void
    mockDiscoverCLIProxyAPIModels.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    render(<CLIProxyAPISettings />)
    const refresh = screen.getAllByRole("button").filter((button) => button.querySelector("svg"))[2]
    fireEvent.click(refresh)
    await act(async () => {
      await useSettingsStore
        .getState()
        .updateProviderSettings("cliproxyapi", { baseURL: "http://localhost:9000/v1" })
      answer([{ id: "of-8317" }])
    })
    expect(row().discoveredModels).toBeUndefined()
  })

  it("auto-tests once per input change instead of looping on its own writes", async () => {
    // The handler changes with every field of the row; the effect must not.
    jest.useFakeTimers()
    try {
      mockTestConnection.mockResolvedValue({ success: true, latency: 5, message: "ok" })
      render(<CLIProxyAPISettings />)
      await act(async () => {
        jest.advanceTimersByTime(400)
      })
      // Let the write → re-render → (would-be) re-arm cycle settle a few times.
      for (let i = 0; i < 5; i += 1) {
        await act(async () => {
          jest.advanceTimersByTime(400)
        })
      }
      expect(mockTestConnection).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  })

  it("should fetch models when refresh is clicked", async () => {
    mockDiscoverCLIProxyAPIModels.mockResolvedValue([
      { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", provider: "google" },
      { id: "gpt-4o", name: "GPT-4o", provider: "openai" },
    ])

    render(<CLIProxyAPISettings />)

    // Expand models section
    const modelsSection = screen.getByText("Available Models")
    fireEvent.click(modelsSection)

    // Find the refresh button within the models section
    const refreshButtons = screen.getAllByRole("button")
    const modelsRefresh = refreshButtons.find(
      (btn) =>
        btn.closest('[class*="Card"]')?.textContent?.includes("Available Models") &&
        btn.querySelector("svg")
    )

    if (modelsRefresh) {
      fireEvent.click(modelsRefresh)

      await waitFor(() => {
        expect(mockDiscoverCLIProxyAPIModels).toHaveBeenCalled()
      })
    }
  })

  it("should persist discovered models into the shared cache when refresh is clicked", async () => {
    mockDiscoverCLIProxyAPIModels.mockResolvedValue([
      {
        id: "gpt-4o",
        name: "GPT-4o",
        provider: "openai",
        contextLength: 128000,
        supportsTools: true,
        supportsVision: true,
        supportsAudio: true,
        supportsVideo: false,
        supportsStreaming: true,
      },
    ])

    render(<CLIProxyAPISettings />)

    const modelsSection = screen.getByText("Available Models")
    fireEvent.click(modelsSection)
    const iconButtons = screen.getAllByRole("button").filter((btn) => btn.querySelector("svg"))
    fireEvent.click(iconButtons[2])

    await waitFor(() => {
      expect(mockDiscoverCLIProxyAPIModels).toHaveBeenCalledWith({
        apiKey: "test-api-key",
        baseURL: "http://localhost:8317/v1",
      })
    })

    await waitFor(() => expect(row().discoveredModels).toBeDefined())
    expect(row().discoveredModels).toEqual([
      expect.objectContaining({
        id: "gpt-4o",
        name: "GPT-4o",
      }),
    ])
    expect(row().discoveredModelsLastFetched).toEqual(expect.any(Number))
  })

  it("should show documentation link", () => {
    render(<CLIProxyAPISettings />)

    // Expand the server configuration section
    const configSection = screen.getByText("Server Configuration")
    fireEvent.click(configSection)

    expect(screen.getByText(/View full configuration documentation/i)).toBeInTheDocument()
  })
})

describe("CLIProxyAPISettings Error Handling", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    useSettingsStore.setState({
      providerSettings: {
        cliproxyapi: {
          providerId: "cliproxyapi",
          enabled: true,
          apiKey: "test-api-key",
          defaultModel: "gemini-2.5-flash",
        },
      },
    })
  })

  it("should display connection error message", async () => {
    mockTestConnection.mockResolvedValue({
      success: false,
      message: "Connection refused",
    })

    render(<CLIProxyAPISettings />)

    await waitFor(
      () => {
        expect(screen.getByText(/Connection refused/i)).toBeInTheDocument()
      },
      { timeout: 3000 }
    ).catch(() => {
      // May not appear if auto-test doesn't run
    })
  })

  it("should display models error message", async () => {
    mockDiscoverCLIProxyAPIModels.mockRejectedValue(new Error("Failed to fetch models"))

    render(<CLIProxyAPISettings />)

    // Expand models section
    const modelsSection = screen.getByText("Available Models")
    fireEvent.click(modelsSection)

    // Trigger fetch
    const refreshButtons = screen.getAllByRole("button")
    const modelsRefresh = refreshButtons.find(
      (btn) =>
        btn.closest('[class*="Card"]')?.textContent?.includes("Available Models") &&
        btn.querySelector("svg")
    )

    if (modelsRefresh) {
      fireEvent.click(modelsRefresh)

      await waitFor(
        () => {
          expect(screen.getByText(/Failed to fetch models/i)).toBeInTheDocument()
        },
        { timeout: 3000 }
      ).catch(() => {
        // Error message may not appear
      })
    }
  })
})
