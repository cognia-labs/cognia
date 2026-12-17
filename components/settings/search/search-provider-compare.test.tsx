import { render, screen, fireEvent, waitFor } from "@testing-library/react"

const searchWithAppSettingsMock = jest.fn()
let settings: { searchProviders?: Record<string, unknown>; searchSafeSearchLevel?: string } = {}

jest.mock("@/lib/search/configured-search", () => ({
  searchWithAppSettings: (...args: unknown[]) => searchWithAppSettingsMock(...args),
}))

jest.mock("@/stores/settings", () => ({
  useSettingsStore: <T,>(selector: (s: { settings: typeof settings }) => T) =>
    selector({ settings }),
}))

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

const mockLogInfo = jest.fn()
const mockLogError = jest.fn()
jest.mock("@cognia/logging", () => ({
  ...jest.requireActual("@cognia/logging"),
  createLogger: () => ({
    info: (...args: unknown[]) => mockLogInfo(...args),
    error: (...args: unknown[]) => mockLogError(...args),
    warn: jest.fn(),
    debug: jest.fn(),
    trace: jest.fn(),
    fatal: jest.fn(),
  }),
}))

jest.mock("@/components/ui/select", () => ({
  Select: ({
    children,
    value,
    onValueChange,
  }: {
    children: React.ReactNode
    value?: string
    onValueChange?: (v: string) => void
  }) => (
    <select data-testid="select" value={value} onChange={(e) => onValueChange?.(e.target.value)}>
      {children}
    </select>
  ),
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({
    value,
    children,
    disabled,
  }: {
    value: string
    children: React.ReactNode
    disabled?: boolean
  }) => (
    <option value={value} disabled={disabled}>
      {children}
    </option>
  ),
  SelectValue: () => null,
}))

import { SearchProviderCompare } from "./search-provider-compare"

beforeEach(() => {
  searchWithAppSettingsMock.mockReset()
  mockLogInfo.mockReset()
  mockLogError.mockReset()
  settings = {
    searchProviders: {
      tavily: { providerId: "tavily", apiKey: "k", enabled: true, priority: 1 },
      brave: { providerId: "brave", apiKey: "k", enabled: true, priority: 2 },
    },
  }
})

describe("SearchProviderCompare", () => {
  it("keeps a disabled provider unavailable even when its key is stored", () => {
    settings.searchProviders!.brave = {
      providerId: "brave",
      apiKey: "stored-key",
      enabled: false,
      priority: 2,
    }
    render(<SearchProviderCompare />)
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "query" } })
    expect(screen.getByText("compare")).toBeDisabled()
    fireEvent.click(screen.getByText("compare"))
    expect(searchWithAppSettingsMock).not.toHaveBeenCalled()
  })
  it("renders the query label", () => {
    render(<SearchProviderCompare />)
    expect(screen.getByText("query")).toBeInTheDocument()
  })

  it("compare button disabled with no query", () => {
    render(<SearchProviderCompare />)
    expect(screen.getByText("compare")).toBeDisabled()
  })

  it("triggers parallel searches on compare", async () => {
    searchWithAppSettingsMock
      .mockResolvedValueOnce({
        provider: "tavily",
        query: "q",
        results: [],
        responseTime: 10,
      })
      .mockResolvedValueOnce({
        provider: "brave",
        query: "q",
        results: [],
        responseTime: 12,
      })
    render(<SearchProviderCompare />)
    const input = screen.getByRole("textbox")
    fireEvent.change(input, { target: { value: "react" } })
    fireEvent.click(screen.getByText("compare"))
    await waitFor(() => expect(searchWithAppSettingsMock).toHaveBeenCalledTimes(2))
    expect(searchWithAppSettingsMock).toHaveBeenNthCalledWith(
      1,
      "react",
      expect.objectContaining({
        settings,
        useCache: false,
        options: {
          provider: "tavily",
          preferredProviders: ["tavily"],
          fallbackEnabled: false,
          searchType: "general",
          recency: "any",
        },
      })
    )
  })

  it("renders result columns with parsed hostnames and a noResult column", async () => {
    searchWithAppSettingsMock
      .mockResolvedValueOnce({
        provider: "tavily",
        query: "q",
        results: [
          { title: "Good", content: "c", url: "https://example.com/path" },
          { title: "Bad", content: "c", url: "::not-a-url::" },
        ],
        responseTime: 10,
      })
      .mockResolvedValueOnce({ provider: "brave", query: "q", results: [], responseTime: 5 })
    render(<SearchProviderCompare />)
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "react" } })
    fireEvent.click(screen.getByText("compare"))
    await waitFor(() => expect(screen.getByText("Good")).toBeInTheDocument())
    // Valid URL → hostname; invalid URL → raw string fallback.
    expect(screen.getByText("example.com")).toBeInTheDocument()
    expect(screen.getByText("::not-a-url::")).toBeInTheDocument()
  })

  it("displays error on search failure", async () => {
    searchWithAppSettingsMock.mockRejectedValueOnce(new Error("network"))
    render(<SearchProviderCompare />)
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "q" } })
    fireEvent.click(screen.getByText("compare"))
    await waitFor(() => expect(screen.getByText(/network/)).toBeInTheDocument())
  })

  it("logs compare_started with queryLen only (no raw query)", async () => {
    searchWithAppSettingsMock
      .mockResolvedValueOnce({ provider: "tavily", query: "q", results: [], responseTime: 1 })
      .mockResolvedValueOnce({ provider: "brave", query: "q", results: [], responseTime: 1 })
    render(<SearchProviderCompare />)
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "secret-query" } })
    fireEvent.click(screen.getByText("compare"))
    await waitFor(() => expect(searchWithAppSettingsMock).toHaveBeenCalled())
    expect(mockLogInfo).toHaveBeenCalledWith(
      "compare_started",
      expect.objectContaining({ queryLen: "secret-query".length })
    )
    const allArgs = JSON.stringify(mockLogInfo.mock.calls)
    expect(allArgs).not.toContain("secret-query")
  })

  it("logs compare_failed via log.error on rejection", async () => {
    const err = new Error("boom")
    searchWithAppSettingsMock.mockRejectedValueOnce(err)
    render(<SearchProviderCompare />)
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "q" } })
    fireEvent.click(screen.getByText("compare"))
    await waitFor(() => expect(mockLogError).toHaveBeenCalled())
    expect(mockLogError).toHaveBeenCalledWith(
      "compare_failed",
      err,
      expect.objectContaining({ providerA: "tavily", providerB: "brave" })
    )
  })
  it("lists all catalogue providers while preventing retired/unconfigured comparisons", () => {
    render(<SearchProviderCompare />)
    const selects = screen.getAllByRole("combobox")
    expect(selects[0].querySelectorAll("option")).toHaveLength(13)
    expect(selects[0].querySelector('option[value="bing"]')).toBeDisabled()
    expect(selects[0].querySelector('option[value="searxng"]')).toBeDisabled()
    expect(selects[0].querySelector('option[value="tavily"]')).not.toBeDisabled()
  })

  it("auto-selects non-default configured providers and keeps surviving column when one side fails", async () => {
    settings = {
      searchProviders: {
        exa: { providerId: "exa", apiKey: "exa-k", enabled: true, priority: 1 },
        perplexity: { providerId: "perplexity", apiKey: "pplx-k", enabled: true, priority: 2 },
      },
    }
    searchWithAppSettingsMock
      .mockRejectedValueOnce(new Error("exa timeout"))
      .mockResolvedValueOnce({
        provider: "perplexity",
        query: "rust",
        answer: "Perplexity answer",
        results: [{ title: "Perplexity Hit", content: "snippet", url: "https://rust-lang.org" }],
        responseTime: 42,
      })

    render(<SearchProviderCompare />)
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "rust" } })
    fireEvent.click(screen.getByText("compare"))

    await waitFor(() => expect(screen.getByText("Perplexity Hit")).toBeInTheDocument())
    expect(screen.getByText("exa timeout")).toBeInTheDocument()
    expect(screen.getByText("Perplexity answer")).toBeInTheDocument()
  })

  it("snapshots column provider labels, blocks javascript: links, and surfaces degradedControls", async () => {
    settings = {
      searchProviders: {
        tavily: { providerId: "tavily", apiKey: "k", enabled: true, priority: 1 },
        brave: { providerId: "brave", apiKey: "k", enabled: true, priority: 2 },
        exa: { providerId: "exa", apiKey: "k", enabled: true, priority: 3 },
      },
    }
    searchWithAppSettingsMock
      .mockResolvedValueOnce({
        provider: "tavily",
        query: "sec",
        results: [{ title: "XSS", content: "c", url: "javascript:alert(1)" }],
        diagnostics: { degradedControls: ["country"] },
        responseTime: 9,
      })
      .mockResolvedValueOnce({
        provider: "brave",
        query: "sec",
        results: [{ title: "OK", content: "c", url: "https://ok.example/a" }],
        responseTime: 11,
      })

    render(<SearchProviderCompare />)
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "sec" } })
    fireEvent.click(screen.getByText("compare"))
    await waitFor(() => expect(screen.getByText("OK")).toBeInTheDocument())

    // Changing Provider A dropdown afterward must NOT relabel Tavily's column to Exa.
    const selects = screen.getAllByRole("combobox")
    fireEvent.change(selects[0], { target: { value: "exa" } })
    expect(screen.getByText("Tavily")).toBeInTheDocument()
    expect(screen.getByText("degradedControls")).toBeInTheDocument()
    for (const anchor of screen.getAllByRole("link")) {
      expect(anchor.getAttribute("href")).not.toMatch(/^javascript:/i)
    }
  })
})
