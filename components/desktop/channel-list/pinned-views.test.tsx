/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

import type { ConversationFilterViewModel } from "@/components/chat/conversation-filter-controls"
import { SidebarRowsScope } from "@/components/shell/sidebar-row-roving"
import { ChannelListPinnedViews } from "./pinned-views"

const views = ["a", "b"].map((id) => ({
  id,
  name: id.toUpperCase(),
  builtIn: false,
  createdAt: 1,
  overlay: { sortBy: "title" },
})) as ConversationFilterViewModel["views"]

function renderRows(over: Partial<ConversationFilterViewModel> = {}) {
  const actions = { applyView: jest.fn(), leaveView: jest.fn() }
  const model = {
    views,
    pinnedViews: views,
    activeView: undefined,
    activeViewDrift: [],
    hiddenViewIds: [],
    actions,
    ...over,
  } as unknown as ConversationFilterViewModel
  render(
    <SidebarRowsScope>
      <ChannelListPinnedViews model={model} />
    </SidebarRowsScope>
  )
  return actions
}

it("draws a toggle row per pinned view, not a page link", async () => {
  const user = userEvent.setup()
  const actions = renderRows({ activeView: views[0] })
  const row = screen.getByTestId("channel-list-pinned-view-a")
  expect(row).toHaveAttribute("aria-pressed", "true")
  expect(row).not.toHaveAttribute("aria-current")
  await user.click(row)
  expect(actions.leaveView).toHaveBeenCalled()
  await user.click(screen.getByTestId("channel-list-pinned-view-b"))
  expect(actions.applyView).toHaveBeenCalledWith("b")
})

it("says which one was changed", () => {
  renderRows({ activeView: views[1], activeViewDrift: ["sortBy"] })
  expect(screen.getByTestId("channel-list-pinned-view-b")).toHaveTextContent("views.modified")
  expect(screen.getByTestId("channel-list-pinned-view-a")).not.toHaveTextContent("views.modified")
})

it("is one tab stop, and the arrow keys go from row to row", async () => {
  const user = userEvent.setup()
  renderRows()
  await user.tab()
  expect(screen.getByTestId("channel-list-pinned-view-a")).toHaveFocus()
  await user.keyboard("{ArrowDown}")
  expect(screen.getByTestId("channel-list-pinned-view-b")).toHaveFocus()
})
