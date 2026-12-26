/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

import type { ConversationFilterViewModel } from "@/components/chat/conversation-filter-controls"
import { MobilePinnedViews } from "./mobile-pinned-views"

const views = ["a", "b"].map((id) => ({
  id,
  name: id.toUpperCase(),
  builtIn: false,
  createdAt: 1,
  overlay: { sortBy: "title" },
})) as ConversationFilterViewModel["views"]

function renderChips(over: Partial<ConversationFilterViewModel> = {}) {
  const actions = { applyView: jest.fn(), leaveView: jest.fn(), setViewPinned: jest.fn() }
  const model = {
    views,
    pinnedViews: views,
    activeView: undefined,
    activeViewDrift: [],
    hiddenViewIds: [],
    actions,
    ...over,
  } as unknown as ConversationFilterViewModel
  return { ...render(<MobilePinnedViews model={model} />), actions }
}

it("draws nothing while nothing is pinned", () => {
  expect(renderChips({ pinnedViews: [] }).container).toBeEmptyDOMElement()
})

it("enters and leaves a view with a tap, and names a change", async () => {
  const user = userEvent.setup()
  const { actions, unmount } = renderChips({ activeView: views[0] })
  await user.click(screen.getByTestId("mobile-channel-pinned-view-b"))
  expect(actions.applyView).toHaveBeenCalledWith("b")
  await user.click(screen.getByTestId("mobile-channel-pinned-view-a"))
  expect(actions.leaveView).toHaveBeenCalled()
  unmount()
  renderChips({ activeView: views[0], activeViewDrift: ["sortBy"] })
  expect(screen.getByTestId("mobile-channel-pinned-view-a")).toHaveTextContent(
    'views.modifiedChip:{"name":"A"}'
  )
})

it("opens its menu at touch size", async () => {
  const { actions } = renderChips()
  fireEvent.contextMenu(screen.getByTestId("mobile-channel-pinned-view-a"))
  const unpin = await screen.findByTestId("mobile-channel-pinned-views-unpin")
  expect(unpin).toHaveClass("min-h-11")
  fireEvent.click(unpin)
  expect(actions.setViewPinned).toHaveBeenCalledWith("a", false)
})
