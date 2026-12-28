/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import type { HistoryHydrationResult } from "@/hooks/connectors/use-history-hydration"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars && "count" in vars ? `${key}:${vars.count}` : key,
}))

jest.mock("sonner", () => ({ toast: { success: jest.fn() } }))

const mockHydrate = jest.fn()
const mockHook = jest.fn()
let hookReturn: HistoryHydrationResult
jest.mock("@/hooks/connectors/use-history-hydration", () => ({
  useHistoryHydration: (...args: unknown[]) => {
    mockHook(...args)
    return hookReturn
  },
}))

import { HistoryLoadEarlier } from "./history-load-earlier"
import { toast } from "sonner"

type Loaded = Extract<NonNullable<HistoryHydrationResult["outcome"]>, { status: "loaded" }>
const loaded = (inserted: number, extra: Partial<Loaded> = {}): Loaded => ({
  status: "loaded",
  inserted,
  more: false,
  ...extra,
})

const mockToastSuccess = toast.success as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  hookReturn = {
    hydrate: mockHydrate,
    hydrating: false,
    blocked: null,
    outcome: null,
  }
})

describe("HistoryLoadEarlier", () => {
  it("renders an enabled button and toasts the inserted count on click", async () => {
    mockHydrate.mockResolvedValue(loaded(3))
    render(<HistoryLoadEarlier conversationKey="k" adapterId="adp" />)

    const btn = screen.getByRole("button", { name: "aria" })
    expect(btn).not.toBeDisabled()
    expect(screen.getByText("button")).toBeInTheDocument()

    fireEvent.click(btn)
    await waitFor(() => {
      expect(mockHydrate).toHaveBeenCalledTimes(1)
      expect(mockToastSuccess).toHaveBeenCalledWith("loaded:3")
    })
  })

  it("does not announce a load that brought nothing as a success", async () => {
    mockHydrate.mockResolvedValue(loaded(0))
    render(<HistoryLoadEarlier conversationKey="k" adapterId="adp" />)
    fireEvent.click(screen.getByRole("button", { name: "aria" }))
    await waitFor(() => expect(mockHydrate).toHaveBeenCalled())
    expect(mockToastSuccess).not.toHaveBeenCalled()
  })

  it.each(["no_host", "host_offline", "host_outdated"] as const)(
    "is disabled and says so when the bot's device cannot be asked (%s, G08)",
    (blocked) => {
      hookReturn = { ...hookReturn, blocked }
      render(<HistoryLoadEarlier conversationKey="k" adapterId="adp" />)
      expect(screen.getByRole("button", { name: "aria" })).toBeDisabled()
      expect(screen.getByText(`blocked.${blocked}`)).toBeInTheDocument()
    }
  )

  it("shows the loading label and disables while hydrating", () => {
    hookReturn = { ...hookReturn, hydrating: true }
    render(<HistoryLoadEarlier conversationKey="k" adapterId="adp" />)
    expect(screen.getByText("loading")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "aria" })).toBeDisabled()
  })

  it("surfaces a failed-load error message", () => {
    hookReturn = { ...hookReturn, outcome: { status: "failed" } }
    render(<HistoryLoadEarlier conversationKey="k" adapterId="adp" />)
    expect(screen.getByText("error")).toBeInTheDocument()
  })

  it("says why nothing could be asked, which is no failure of the platform (E08, G06)", () => {
    hookReturn = { ...hookReturn, outcome: { status: "unavailable", reason: "unsupported" } }
    render(<HistoryLoadEarlier conversationKey="k" adapterId="adp" />)
    expect(screen.getByText("reason.unsupported")).toBeInTheDocument()
    expect(screen.queryByText("none")).not.toBeInTheDocument()
  })

  it("leads to the other chat that already shows what was found (E06)", () => {
    hookReturn = {
      ...hookReturn,
      outcome: loaded(0, { elsewhere: { count: 2, sessionId: "old" } }),
    }
    render(<HistoryLoadEarlier conversationKey="k" adapterId="adp" />)
    expect(screen.getByText(/elsewhere:2/)).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "openElsewhere" })).toHaveAttribute(
      "href",
      "/inbox/c?key=k&sessionId=old"
    )
  })

  /**
   * The bar used to be unmounted entirely here, which made "the bot cannot
   * read history" indistinguishable from "there is nothing earlier" and from a
   * page that failed to render.
   */
  it("stays mounted, disabled and explained when the bot cannot fetch history", () => {
    render(
      <HistoryLoadEarlier
        conversationKey="k"
        adapterId="adp"
        unavailable={{
          available: false,
          capability: "history.fetch",
          cause: "missing_oauth_scope",
          detail: "channels:history",
          actionable: true,
        }}
      />
    )
    expect(screen.getByTestId("history-load-earlier-unavailable")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "aria" })).toBeDisabled()
    expect(screen.getByTestId("capability-notice")).toHaveAttribute(
      "data-cause",
      "missing_oauth_scope"
    )
  })

  // The capability is the more specific fact, and reaching the bot's device
  // would not fix it.
  it("prefers the capability reason over a missing connection when both apply", () => {
    hookReturn = { ...hookReturn, blocked: "no_host" }
    render(
      <HistoryLoadEarlier
        conversationKey="k"
        adapterId="adp"
        unavailable={{
          available: false,
          capability: "history.fetch",
          cause: "not_declared",
          actionable: false,
        }}
      />
    )
    expect(screen.queryByText("blocked.no_host")).not.toBeInTheDocument()
    expect(screen.getByTestId("capability-notice")).toHaveAttribute("data-cause", "not_declared")
  })
})

it("forwards an exact session target to history hydration", () => {
  render(<HistoryLoadEarlier conversationKey="k" adapterId="adp" sessionId="old" />)
  expect(mockHook).toHaveBeenCalledWith("k", "adp", "old")
})

it("shows an empty-history result only after a successful completed load", () => {
  hookReturn = { ...hookReturn, outcome: loaded(0) }
  const view = render(<HistoryLoadEarlier conversationKey="k" adapterId="adp" />)
  expect(screen.getByText("none")).toBeInTheDocument()
  hookReturn = { ...hookReturn, hydrating: true }
  view.rerender(<HistoryLoadEarlier conversationKey="k" adapterId="adp" />)
  expect(screen.queryByText("none")).not.toBeInTheDocument()
  hookReturn = { ...hookReturn, hydrating: false, outcome: { status: "failed" } }
  view.rerender(<HistoryLoadEarlier conversationKey="k" adapterId="adp" />)
  expect(screen.queryByText("none")).not.toBeInTheDocument()
})

it("does not claim the start of the history while older pages are left", () => {
  hookReturn = { ...hookReturn, outcome: loaded(0, { more: true }) }
  render(<HistoryLoadEarlier conversationKey="k" adapterId="adp" />)
  expect(screen.getByText("noneYet")).toBeInTheDocument()
  expect(screen.queryByText("none")).not.toBeInTheDocument()
})
