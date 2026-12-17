/** @jest-environment jsdom */
import type { ReactNode } from "react"
import { render, screen } from "@testing-library/react"
import StaticSearchDialog from "./search-dialog"

const mockUseDocsSearch = jest.fn()

jest.mock("fumadocs-core/search/client", () => ({
  useDocsSearch: (...args: unknown[]) => mockUseDocsSearch(...args),
}))
jest.mock("fumadocs-core/search/client/orama-static", () => ({
  staticClient: (opts: unknown) => opts,
}))
jest.mock("fumadocs-ui/contexts/i18n", () => ({
  useI18n: () => ({ locale: "en" }),
}))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
jest.mock("fumadocs-ui/components/dialog/search", () => ({
  SearchDialog: ({ children }: { children: ReactNode }) => (
    <div data-testid="dialog">{children}</div>
  ),
  SearchDialogOverlay: () => null,
  SearchDialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SearchDialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SearchDialogIcon: () => null,
  SearchDialogInput: () => <input />,
  SearchDialogClose: () => null,
  SearchDialogList: ({ items }: { items: unknown }) => (
    <div data-testid="results">{items ? "has-items" : "no-items"}</div>
  ),
}))

describe("StaticSearchDialog", () => {
  beforeEach(() => {
    mockUseDocsSearch.mockReset()
  })

  it("renders a localized alert instead of crashing or showing empty results when the index fails to load", () => {
    mockUseDocsSearch.mockReturnValue({
      search: "auth",
      setSearch: jest.fn(),
      query: { isLoading: false, error: new Error("Failed to fetch index"), data: undefined },
    })

    render(<StaticSearchDialog open onOpenChange={jest.fn()} />)
    expect(screen.getByRole("alert")).toHaveTextContent("searchError")
    expect(screen.queryByTestId("results")).not.toBeInTheDocument()
  })

  it("renders SearchDialogList when the search query has no error", () => {
    mockUseDocsSearch.mockReturnValue({
      search: "auth",
      setSearch: jest.fn(),
      query: {
        isLoading: false,
        error: undefined,
        data: [{ id: "1", url: "/docs", content: "Auth" }],
      },
    })

    render(<StaticSearchDialog open onOpenChange={jest.fn()} />)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByTestId("results")).toHaveTextContent("has-items")
  })
})
