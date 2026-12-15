/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"

const useSessionsMock = jest.fn((..._args: unknown[]) => ({
  sessions: [],
  select: jest.fn(),
  create: jest.fn(),
}))

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useNow: () => new Date(0),
  useFormatter: () => ({}),
}))
jest.mock("dexie-react-hooks", () => ({ useLiveQuery: () => [] }))
jest.mock("@/lib/db/schema", () => ({ getDb: () => ({}) }))
jest.mock("@/hooks/chat", () => ({
  useSessions: (...args: unknown[]) => useSessionsMock(...args),
}))
jest.mock("@/hooks/global-search/use-global-search-context", () => ({
  useGlobalSearchContext: () => ({ workspaces: [], activeProjectId: null }),
}))
const mockSearchResult = jest.fn()
jest.mock("@/hooks/global-search/use-global-search", () => ({
  useGlobalSearch: () =>
    mockSearchResult() ?? {
      parsed: { raw: "", text: "", scope: "all", tokens: [], filters: {} },
      outcome: { groups: [], totalCount: 0, truncated: false },
      suggestions: [],
      loading: false,
      error: null,
    },
}))
jest.mock("@/hooks/global-search/use-global-search-actions", () => ({
  useGlobalSearchActions: () => ({ runItem: jest.fn(), runStoredAction: jest.fn() }),
}))
jest.mock("@/hooks/ui/use-keyboard-insets", () => ({
  useKeyboardInsets: () => ({ keyboardHeight: 0 }),
}))
jest.mock("@/hooks/ui/use-pointer", () => ({
  useCoarsePointer: () => false,
  useShowKeyboardHints: () => true,
}))
const mockTrackEvent = jest.fn().mockResolvedValue(true)
jest.mock("@/lib/telemetry/events/track-event", () => ({
  trackEvent: (...args: unknown[]) => mockTrackEvent(...args),
}))
jest.mock("@/hooks/use-platform", () => ({ usePlatform: () => "desktop" }))

import { GlobalSearchDialogContent } from "./global-search-dialog-content"

describe("GlobalSearchDialogContent", () => {
  beforeEach(() => {
    mockTrackEvent.mockClear()
    mockSearchResult.mockReset()
  })

  it("displays a fresh local group while the paired Host is still loading", () => {
    mockSearchResult.mockReturnValue({
      parsed: { raw: "local", text: "local", scope: "all", tokens: [], filters: {} },
      outcome: {
        groups: [
          {
            kind: "message",
            providerId: "m",
            total: 1,
            items: [
              {
                id: "m1",
                title: "Local result",
                kind: "message",
                score: 1,
                action: { type: "navigate", href: "/" },
              },
            ],
          },
        ],
        totalHits: 1,
        pendingHost: true,
        coverage: "partial",
      },
      suggestions: [],
      loading: true,
      error: null,
    })
    render(
      <GlobalSearchDialogContent
        host={{ onOpenSettings: jest.fn() }}
        open
        onOpenChange={jest.fn()}
      />
    )
    expect(screen.getByText("Local result")).toBeInTheDocument()
  })

  it("renders the dialog body when open and gates live queries when closed", () => {
    const host = { onOpenSettings: jest.fn() }
    const { rerender } = render(
      <GlobalSearchDialogContent host={host} open={false} onOpenChange={jest.fn()} />
    )
    expect(screen.queryByTestId("global-search-dialog")).toBeNull()
    expect(useSessionsMock).toHaveBeenCalledWith(
      expect.objectContaining({ crossWorkspace: true, listOnly: true, enabled: false })
    )

    rerender(<GlobalSearchDialogContent host={host} open={true} onOpenChange={jest.fn()} />)
    expect(screen.getByTestId("global-search-dialog")).toBeInTheDocument()
    expect(useSessionsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        crossWorkspace: true,
        listOnly: true,
        enabled: true,
        hydrateMessages: false,
      })
    )
    expect(mockTrackEvent).toHaveBeenCalledWith("app.search.opened", {
      via: "button",
      scope: "all",
      seeded: false,
    })
  })
})
