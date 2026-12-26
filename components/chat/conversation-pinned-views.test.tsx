/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

import type { ConversationFilterViewModel } from "./conversation-filter-controls"
import { ConversationPinnedViews, ConversationViewIcon } from "./conversation-pinned-views"
import type { ResolvedConversationView } from "@/lib/chat/conversation-views"

const view = (id: string, over: Partial<ResolvedConversationView> = {}) =>
  ({
    id,
    name: id.toUpperCase(),
    builtIn: false,
    createdAt: 1,
    overlay: { sortBy: "title" },
    ...over,
  }) as ResolvedConversationView

const a = view("a")
const b = view("b", { name: "views.builtIn.unread", builtIn: true })

function setup(over: Partial<ConversationFilterViewModel> = {}) {
  const actions = {
    applyView: jest.fn(),
    leaveView: jest.fn(),
    revertView: jest.fn(),
    updateView: jest.fn(),
    setViewPinned: jest.fn(),
    movePinnedView: jest.fn(),
    renameView: jest.fn(),
    removeView: jest.fn(),
    restoreView: jest.fn(),
  }
  const model = (extra: Partial<ConversationFilterViewModel> = {}) =>
    ({
      views: [a, b],
      pinnedViews: [a, b],
      activeView: undefined,
      activeViewDrift: [],
      hiddenViewIds: [],
      actions,
      ...over,
      ...extra,
    }) as unknown as ConversationFilterViewModel
  const ui = (extra?: Partial<ConversationFilterViewModel>) => (
    <ConversationPinnedViews model={model(extra)} orientation="vertical" testId="pins">
      {({ view, label, pressed, title, onPress }) => (
        <button type="button" aria-pressed={pressed} title={title} onClick={onPress}>
          <ConversationViewIcon view={view} className="glyph" />
          {label}
        </button>
      )}
    </ConversationPinnedViews>
  )
  const utils = render(ui())
  return {
    ...utils,
    actions,
    update: (extra: Partial<ConversationFilterViewModel>) => utils.rerender(ui(extra)),
  }
}

const openMenu = async (name: string) => {
  fireEvent.contextMenu(screen.getByRole("button", { name }))
  return screen.findByTestId("pins-menu")
}

describe("ConversationPinnedViews", () => {
  it("draws nothing while nothing is pinned", () => {
    const { container } = setup({ pinnedViews: [] })
    expect(container).toBeEmptyDOMElement()
  })

  it("enters a view, and leaves the one in effect", async () => {
    const user = userEvent.setup()
    const { actions, update } = setup()
    const row = screen.getByRole("button", { name: "A" })
    expect(row).toHaveAttribute("aria-pressed", "false")
    await user.click(row)
    expect(actions.applyView).toHaveBeenCalledWith("a")

    update({ activeView: a })
    expect(row).toHaveAttribute("aria-pressed", "true")
    expect(row).toHaveAttribute("title", "A · views.leave")
    await user.click(row)
    expect(actions.leaveView).toHaveBeenCalledTimes(1)
    expect(actions.applyView).toHaveBeenCalledTimes(1)
  })

  it("resets a view that was changed before it leaves it", async () => {
    const user = userEvent.setup()
    const { actions } = setup({ activeView: a, activeViewDrift: ["sortBy"] })
    const row = screen.getByRole("button", { name: "A" })
    expect(row).toHaveAttribute("aria-pressed", "mixed")
    await user.click(row)
    expect(actions.applyView).toHaveBeenCalledWith("a")
    expect(actions.leaveView).not.toHaveBeenCalled()
  })

  it("moves, unpins and manages from its menu", async () => {
    const { actions } = setup()
    await openMenu("A")
    // Not in the view: nothing to leave, reset or update. First in the order.
    expect(screen.queryByTestId("pins-leave")).toBeNull()
    expect(screen.queryByTestId("pins-revert")).toBeNull()
    expect(screen.getByTestId("pins-move-earlier")).toHaveAttribute("data-disabled")
    fireEvent.click(screen.getByTestId("pins-move-later"))
    expect(actions.movePinnedView).toHaveBeenCalledWith("a", 1)

    await openMenu("views.builtIn.unread")
    expect(screen.getByTestId("pins-move-later")).toHaveAttribute("data-disabled")
    fireEvent.click(screen.getByTestId("pins-unpin"))
    expect(actions.setViewPinned).toHaveBeenCalledWith("b", false)
  })

  it("keeps the manage dialog open when the last view is unpinned in it", async () => {
    const { update } = setup()
    await openMenu("A")
    fireEvent.click(screen.getByTestId("pins-manage"))
    expect(await screen.findByTestId("conversation-view-manage-dialog")).toBeInTheDocument()
    update({ pinnedViews: [] })
    expect(screen.queryByTestId("pins")).toBeNull()
    expect(screen.getByTestId("conversation-view-manage-dialog")).toBeInTheDocument()
  })

  it("offers to update a changed view of the user's own, never a built-in one", async () => {
    const { actions, update } = setup({ activeView: a, activeViewDrift: ["sortBy"] })
    await openMenu("A")
    fireEvent.click(screen.getByTestId("pins-update"))
    expect(actions.updateView).toHaveBeenCalledWith("a")

    update({ activeView: b, activeViewDrift: ["sortBy"] })
    await openMenu("views.builtIn.unread")
    expect(screen.queryByTestId("pins-update")).toBeNull()
    fireEvent.click(screen.getByTestId("pins-revert"))
    expect(actions.revertView).toHaveBeenCalled()
  })
})

describe("ConversationViewIcon", () => {
  it("shows the first thing the view changes", () => {
    const icon = (overlay: ResolvedConversationView["overlay"]) => {
      const { container, unmount } = render(<ConversationViewIcon view={view("x", { overlay })} />)
      const name = container.querySelector("svg")!.getAttribute("class")
      unmount()
      return name
    }
    const sort = icon({ sortBy: "title", search: { workspace: "all" } })
    expect(sort).toBe(icon({ sortBy: "created" }))
    expect(sort).not.toBe(icon({ search: { workspace: "all" } }))
    expect(sort).not.toBe(icon({ groupBy: "agent" }))
  })
})
