/**
 * @jest-environment jsdom
 */
import React from "react"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { OpenRouterSettings } from "./openrouter-settings"

// Mock next-intl
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => {
    const translations: Record<string, string> = {
      "openrouterSettings.credits": "OpenRouter Credits",
      "openrouterSettings.total": "Total",
      "openrouterSettings.used": "Used",
      "openrouterSettings.remaining": "Remaining",
      "openrouterSettings.clickRefreshToLoadCredits": "Click refresh to load credits",
      "openrouterSettings.providerOrdering": "Provider Ordering",
      "openrouterSettings.providerOrderingDescription": "Control provider priority",
      "openrouterSettings.enableProviderOrdering": "Enable Provider Ordering",
      "openrouterSettings.allowFallbacks": "Allow Fallbacks",
      "openrouterSettings.allowFallbacksDesc": "Allow fallback providers",
      "openrouterSettings.providerOrder": "Provider Order",
      "openrouterSettings.providerOrderHint": "Comma-separated order hint",
      "openrouterSettings.appAttribution": "App Attribution",
      "openrouterSettings.appAttributionDesc": "Optional leaderboard attribution",
      "openrouterSettings.siteUrl": "Site URL",
      "openrouterSettings.siteName": "Site Name",
    }
    return translations[key] || key
  },
}))

// Mock stores
const mockUpdateProviderSettings = jest.fn()
let mockSettings: {
  enabled: boolean
  apiKey: string
  apiKeys?: string[]
  baseURL?: string
  openRouterSettings: Record<string, unknown>
} = {
  enabled: true,
  apiKey: "test-api-key",
  openRouterSettings: {
    credits: 10.0,
    creditsUsed: 2.0,
    creditsRemaining: 8.0,
    providerOrdering: { enabled: false, allowFallbacks: true, order: [] },
  },
}

jest.mock("@/stores", () => ({
  useSettingsStore: (selector: (state: Record<string, unknown>) => unknown) => {
    const state = {
      providerSettings: {
        openrouter: mockSettings,
      },
      updateProviderSettings: mockUpdateProviderSettings,
    }
    return selector(state)
  },
}))

// Mock openrouter lib
const mockGetCredits = jest.fn()

jest.mock("@cognia/provider-core/providers/openrouter", () => ({
  getCredits: (...args: unknown[]) => mockGetCredits(...args),
  formatCredits: (credits: number) => `$${credits.toFixed(2)}`,
  OpenRouterError: class extends Error {},
}))

// Mock UI components
jest.mock("@/components/ui/button", () => ({
  Button: ({ children, onClick, disabled }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled} data-testid="button">
      {children}
    </button>
  ),
}))

jest.mock("@/components/ui/input")

jest.mock("@/components/ui/label")

jest.mock("@/components/ui/switch")

jest.mock("@/components/ui/textarea")

jest.mock("@/components/ui/collapsible")

jest.mock("@/components/ui/card")

describe("OpenRouterSettings", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetCredits.mockResolvedValue({
      credits: 10,
      credits_used: 2,
      credits_remaining: 8,
    })
    mockSettings = {
      enabled: true,
      apiKey: "test-api-key",
      openRouterSettings: {
        credits: 10.0,
        creditsUsed: 2.0,
        creditsRemaining: 8.0,
        creditsLastFetched: 123,
        providerOrdering: { enabled: false, allowFallbacks: true, order: [] },
      },
    }
  })

  it("renders nothing when provider is disabled", () => {
    mockSettings = { ...mockSettings, enabled: false }
    const { container } = render(<OpenRouterSettings />)
    expect(container.firstChild).toBeNull()
  })

  it("renders credits card when enabled", () => {
    render(<OpenRouterSettings />)
    expect(screen.getByText("OpenRouter Credits")).toBeInTheDocument()
  })

  it("displays credits information", () => {
    render(<OpenRouterSettings />)
    expect(screen.getByText("Total")).toBeInTheDocument()
    expect(screen.getByText("Used")).toBeInTheDocument()
    expect(screen.getByText("Remaining")).toBeInTheDocument()
  })

  it("shows refresh button for credits", () => {
    render(<OpenRouterSettings />)
    const buttons = screen.getAllByTestId("button")
    expect(buttons.length).toBeGreaterThan(0)
  })

  it("displays provider ordering section", () => {
    render(<OpenRouterSettings />)
    expect(screen.getByText("Provider Ordering")).toBeInTheDocument()
  })

  it("displays app attribution section", () => {
    render(<OpenRouterSettings />)
    expect(screen.getByText("App Attribution")).toBeInTheDocument()
  })

  it("shows site URL input", () => {
    render(<OpenRouterSettings />)
    expect(screen.getByText("Site URL")).toBeInTheDocument()
  })

  it("shows site name input", () => {
    render(<OpenRouterSettings />)
    expect(screen.getByText("Site Name")).toBeInTheDocument()
  })

  it("says when a site field cannot be sent", () => {
    render(<OpenRouterSettings />)
    expect(screen.queryByText("openrouterSettings.siteNotSent")).not.toBeInTheDocument()
    cleanup()
    mockSettings = { ...mockSettings, openRouterSettings: { siteName: "我的应用" } }
    render(<OpenRouterSettings />)
    expect(screen.getByLabelText("Site Name")).toBeInvalid()
    expect(screen.getByLabelText("Site URL")).toBeValid()
    expect(screen.getByText("openrouterSettings.siteNotSent")).toBeInTheDocument()
  })

  it("applies custom className", () => {
    render(<OpenRouterSettings className="custom-class" />)
    const cards = screen.getAllByTestId("card")
    expect(cards.length).toBeGreaterThan(0)
  })

  describe("writes", () => {
    /** What the last write leaves of the block when `row` is stored by then. */
    const writtenTo = (row: Record<string, unknown> | undefined) => {
      const [id, patch] = mockUpdateProviderSettings.mock.calls.at(-1)!
      expect(id).toBe("openrouter")
      return patch(row)
    }

    it("saves the order as names, next to the other choices of the row", () => {
      mockSettings = {
        ...mockSettings,
        openRouterSettings: {
          providerOrdering: { enabled: true, allowFallbacks: true, order: ["azure"] },
        },
      }
      render(<OpenRouterSettings />)
      const input = screen.getByLabelText("Provider Order")
      expect(input).toHaveValue("azure")
      fireEvent.change(input, { target: { value: "groq, , azure " } })
      fireEvent.blur(input)
      const providerOrdering = { enabled: true, allowFallbacks: false, order: ["azure"] }
      expect(writtenTo({ openRouterSettings: { providerOrdering } })).toEqual({
        openRouterSettings: { providerOrdering: { ...providerOrdering, order: ["groq", "azure"] } },
      })
    })

    it("saves a site field once it is finished, next to edits made meanwhile", () => {
      render(<OpenRouterSettings />)
      const input = screen.getByLabelText("Site Name")
      fireEvent.change(input, { target: { value: "My App" } })
      expect(mockUpdateProviderSettings).not.toHaveBeenCalled()
      fireEvent.blur(input)
      expect(writtenTo({ openRouterSettings: { siteUrl: "https://new.example" } })).toEqual({
        openRouterSettings: { siteUrl: "https://new.example", siteName: "My App" },
      })
    })

    it("asks for credits with a pooled key and stores them only for a row that has it", async () => {
      mockSettings = {
        enabled: true,
        apiKey: "",
        apiKeys: ["fake-pooled"],
        openRouterSettings: {},
      }
      mockGetCredits.mockResolvedValue({ credits: 5, credits_used: 1, credits_remaining: 4 })
      render(<OpenRouterSettings />)
      await waitFor(() => expect(mockUpdateProviderSettings).toHaveBeenCalled())
      expect(mockGetCredits).toHaveBeenCalledWith("fake-pooled")
      expect(writtenTo({ apiKeys: ["fake-pooled"] })).toEqual({
        openRouterSettings: expect.objectContaining({ credits: 5, creditsRemaining: 4 }),
      })
      expect(writtenTo({ apiKey: "fake-other" })).toBeNull()
    })

    it("offers nothing at another address, where none of it is sent", () => {
      jest.useFakeTimers()
      mockSettings = {
        enabled: true,
        apiKey: "fake-relay-key",
        baseURL: "https://relay.example/v1",
        openRouterSettings: {},
      }
      const { container } = render(<OpenRouterSettings />)
      jest.runAllTimers()
      jest.useRealTimers()
      expect(mockGetCredits).not.toHaveBeenCalled()
      expect(container).toBeEmptyDOMElement()
    })
  })
})

describe("OpenRouterSettings error handling", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetCredits.mockResolvedValue({
      credits: 10,
      credits_used: 2,
      credits_remaining: 8,
    })
    mockSettings = {
      enabled: true,
      apiKey: "test-api-key",
      openRouterSettings: {
        creditsLastFetched: 123,
      },
    }
  })

  it("renders error handling UI", () => {
    render(<OpenRouterSettings />)
    const cards = screen.getAllByTestId("card")
    expect(cards.length).toBeGreaterThan(0)
  })

  it("shows placeholder when credits not fetched", () => {
    mockSettings = {
      enabled: true,
      apiKey: "test-api-key",
      openRouterSettings: {
        creditsLastFetched: 123,
      },
    }
    render(<OpenRouterSettings />)
    expect(screen.getAllByText("Click refresh to load credits").length).toBeGreaterThan(0)
  })
})
