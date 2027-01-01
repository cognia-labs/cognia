/** @jest-environment jsdom */

import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ChatSession } from "@cognia/agent-config-types"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))
const rows = new Map<string, ChatSession>()
const mockGetSessionsByIds = jest.fn((ids: readonly string[]) =>
  ids.flatMap((id) => rows.get(id) ?? [])
)
jest.mock("@/lib/db/sessions", () => ({
  getSessionsByIds: (ids: readonly string[]) => mockGetSessionsByIds(ids),
}))
jest.mock("@/hooks/data/use-client-live-query", () => ({
  useClientLiveQuery: (query: () => unknown) => query(),
}))

import { useProjectStore } from "@/stores/project/project-store"
import { NeedsYouElsewhere, type NeedsYouElsewhereProps } from "./needs-you-elsewhere"

const session = (id: string, over: Partial<ChatSession> = {}): ChatSession => ({
  id,
  title: `Title ${id}`,
  kind: "direct",
  createdAt: 1,
  updatedAt: 1,
  ...over,
})

const needing = (...ids: string[]) => new Map(ids.map((id) => [id, ["approval"] as const]))

function renderEntry(over: Partial<NeedsYouElsewhereProps> = {}) {
  const props = { needsYou: needing("a", "b"), shownIds: ["a"], onOpen: jest.fn(), ...over }
  const view = render(<NeedsYouElsewhere {...props} />)
  return { ...view, props }
}

beforeEach(() => {
  rows.clear()
  mockGetSessionsByIds.mockClear()
  useProjectStore.setState({
    projects: [{ id: "w-2", name: "Docs" }] as never,
  })
  for (const row of [
    session("a"),
    session("b", { projectId: "w-2", updatedAt: 1 }),
    session("c", { archivedAt: 5, updatedAt: 9 }),
  ])
    rows.set(row.id, row)
})

it("draws nothing, and reads nothing, while the list shows every one of them", () => {
  const { container } = renderEntry({ shownIds: ["a", "b"] })
  expect(container).toBeEmptyDOMElement()
  expect(mockGetSessionsByIds).not.toHaveBeenCalled()
})

it("counts and lists exactly the ones the list does not show, latest first, with what they wait for and where they are", async () => {
  const user = userEvent.setup()
  renderEntry({ needsYou: needing("a", "b", "c") })
  const trigger = screen.getByTestId("needs-you-elsewhere-trigger")
  expect(trigger).toHaveTextContent('more:{"count":2}')
  await user.click(trigger)
  const items = await screen.findAllByRole("menuitem")
  expect(items.map((item) => item.textContent)).toEqual([
    "Title capprovalPlain · archived",
    "Title bapprovalPlain · Docs",
  ])
})

it("says what its host says instead, when the host draws no list", async () => {
  const user = userEvent.setup()
  renderEntry({ shownIds: [], label: (count) => `${count} need you`, hint: "The others" })
  const trigger = screen.getByTestId("needs-you-elsewhere-trigger")
  expect(trigger).toHaveTextContent("2 need you")
  await user.click(trigger)
  expect(await screen.findByText("The others")).toBeInTheDocument()
})

it("opens a conversation with its row, since the list does not hold it", async () => {
  const user = userEvent.setup()
  const { props } = renderEntry()
  await user.click(screen.getByTestId("needs-you-elsewhere-trigger"))
  await user.click(await screen.findByTestId("needs-you-elsewhere-b"))
  await waitFor(() => expect(props.onOpen).toHaveBeenCalledWith(rows.get("b")))
})

it("leaves out what no conversation list shows, and what is gone", () => {
  rows.set("sub", session("sub", { kind: "subagent" }))
  const { container } = renderEntry({ needsYou: needing("sub", "deleted"), shownIds: [] })
  expect(container).toBeEmptyDOMElement()
})
