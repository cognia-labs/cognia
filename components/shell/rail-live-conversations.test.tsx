/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"

import { TooltipProvider } from "@/components/ui/tooltip"
import { useElementAxisSize } from "@/hooks/use-element-axis-size"
import type { NeedsYouReason } from "@/lib/chat/conversation-attention"
import { useChatStore } from "@/stores/chat"
import type { ChatSession } from "@cognia/agent-config-types"
import { RailLiveConversations } from "./rail-live-conversations"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
let pathname = "/"
const push = jest.fn()
jest.mock("next/navigation", () => ({
  usePathname: () => pathname,
  useRouter: () => ({ push }),
}))
jest.mock("@/hooks/use-element-axis-size", () => ({ useElementAxisSize: jest.fn(() => 400) }))
jest.mock("@/hooks/chat/use-needs-you-lines", () => ({
  useNeedsYouLines: () => new Map([["a", "Approve: Bash"]]),
}))
const rows = new Map<string, ChatSession>()
jest.mock("@/lib/db/sessions", () => ({
  getSessionsByIds: (ids: readonly string[]) => ids.flatMap((id) => rows.get(id) ?? []),
}))
jest.mock("@/hooks/data/use-client-live-query", () => ({
  useClientLiveQuery: (query: () => unknown) => {
    const result = query()
    return Array.isArray(result) ? result : undefined
  },
}))
const focusSession = jest.fn<boolean, unknown[]>(() => true)
jest.mock("@/lib/chat/focus-session", () => ({
  ...jest.requireActual("@/lib/chat/focus-session"),
  focusSession: (...args: unknown[]) => focusSession(...args),
}))

const session = (id: string, updatedAt: number, over: Partial<ChatSession> = {}): ChatSession => ({
  id,
  title: `${id} title`,
  kind: "direct",
  createdAt: 1,
  updatedAt,
  ...over,
})
const draw = (needsYou: Record<string, NeedsYouReason[]>, working: string[] = []) =>
  render(
    <TooltipProvider>
      <RailLiveConversations
        needsYou={new Map(Object.entries(needsYou))}
        working={new Set(working)}
      />
    </TooltipProvider>
  )
const shown = () => screen.queryAllByRole("button").map((button) => button.dataset.testid)

beforeEach(() => {
  jest.clearAllMocks()
  pathname = "/"
  jest.mocked(useElementAxisSize).mockReturnValue(400)
  useChatStore.setState({ activeSessionId: null })
  rows.clear()
  for (const row of [
    session("a", 1),
    session("b", 5),
    session("c", 9),
    session("d", 3),
    session("e", 2),
  ])
    rows.set(row.id, row)
})

it("draws nothing while nothing is live", () => {
  draw({})
  expect(screen.queryByTestId("guild-live")).toBeNull()
})

it("puts what waits before what runs, each with its own ring", () => {
  draw({ a: ["approval"], b: ["error"] }, ["c"])
  expect(shown()).toEqual(["guild-live-b", "guild-live-a", "guild-live-c"])
  const ring = (id: string) =>
    screen
      .getByTestId(`guild-live-${id}`)
      .querySelector("[data-run-ring]")
      ?.getAttribute("data-run-ring")
  expect([ring("b"), ring("a"), ring("c")]).toEqual(["failed", "waiting", "running"])
})

it("names a conversation and what it waits for, and shows the title's first character", () => {
  draw({ a: ["approval"] }, ["c"])
  const waiting = screen.getByRole("button", { name: "a title, Approve: Bash" })
  expect(waiting).toHaveTextContent(/^A$/)
  expect(screen.getByRole("button", { name: "c title, liveRunning" })).toBeInTheDocument()
})

it.each([
  [400, 4],
  [100, 2],
  [59, 0],
  [0, 0],
])("fills the %spx the destinations leave with %s", (height, count) => {
  jest.mocked(useElementAxisSize).mockReturnValue(height)
  draw({ a: ["approval"], b: ["approval"], c: ["approval"] }, ["d", "e"])
  expect(shown()).toHaveLength(count)
})

it("leaves out the conversation that is open, and what no list shows", () => {
  useChatStore.setState({ activeSessionId: "a" })
  rows.set("sub", session("sub", 1, { kind: "subagent" }))
  draw({ a: ["approval"], sub: ["approval"] }, ["c"])
  expect(shown()).toEqual(["guild-live-c"])
})

it("opens a conversation in place, and from another page goes to it", () => {
  const { unmount } = draw({ a: ["approval"] })
  fireEvent.click(screen.getByTestId("guild-live-a"))
  expect(focusSession).toHaveBeenCalledWith(rows.get("a"), "a", expect.any(Function))
  expect(push).not.toHaveBeenCalled()
  unmount()
  // On another page the last open conversation is not on screen either.
  pathname = "/inbox"
  useChatStore.setState({ activeSessionId: "a" })
  draw({ a: ["approval"] })
  fireEvent.click(screen.getByTestId("guild-live-a"))
  expect(push).toHaveBeenCalledWith("/")
})

it("stays where it is when the conversation's workspace cannot be opened", () => {
  pathname = "/inbox"
  focusSession.mockReturnValueOnce(false)
  draw({ a: ["approval"] })
  fireEvent.click(screen.getByTestId("guild-live-a"))
  expect(push).not.toHaveBeenCalled()
})
