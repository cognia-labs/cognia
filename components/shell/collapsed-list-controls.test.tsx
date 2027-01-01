/** @jest-environment jsdom */
import type { ReactNode } from "react"
import { fireEvent, render, screen } from "@testing-library/react"

import { PanePositionContext, type PanePosition } from "@/components/chat/pane-position"
import { useConversationAttention } from "@/hooks/chat/use-conversation-attention"
import { usePlatform } from "@/hooks/use-platform"
import { NO_CONVERSATION_ATTENTION } from "@/lib/chat/conversation-attention"
import { useChatStore } from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { useUIStore } from "@/stores/ui/ui-store"
import { CollapsedListControls } from "./collapsed-list-controls"
import { TitleBarProjectionScope } from "./title-bar-outlets"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join(",")}` : key,
}))
jest.mock("@/hooks/use-platform", () => ({ usePlatform: jest.fn(() => "web") }))
jest.mock("@/hooks/chat/use-conversation-attention", () => ({
  useConversationAttention: jest.fn(),
}))
// Its own tests cover the menu; here only what it is asked for.
const needsYouProps = jest.fn()
jest.mock("@/components/chat/needs-you-elsewhere", () => ({
  NeedsYouElsewhere: (props: { needsYou: Map<string, unknown>; label: (n: number) => string }) => {
    needsYouProps(props)
    return <span data-testid="needs-you">{props.label(props.needsYou.size)}</span>
  },
}))
const newChatAction = jest.fn()
jest.mock("@/lib/desktop/menu-actions", () => ({ newChatAction: () => newChatAction() }))
const focusSession = jest.fn()
jest.mock("@/lib/chat/focus-session", () => ({
  focusSession: (...args: unknown[]) => focusSession(...args),
}))

const draw = (
  ui: ReactNode = <CollapsedListControls />,
  { scope = true, position = "only" }: { scope?: boolean; position?: PanePosition } = {}
) =>
  render(
    <TitleBarProjectionScope enabled={scope}>
      <PanePositionContext value={position}>{ui}</PanePositionContext>
    </TitleBarProjectionScope>
  )
const controls = () => screen.queryByTestId("collapsed-list-controls")

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(usePlatform).mockReturnValue("web")
  jest.mocked(useConversationAttention).mockReturnValue(NO_CONVERSATION_ATTENTION)
  useSettingsStore.setState({ settings: undefined as never })
  useUIStore.setState({
    sidebarCollapsed: true,
    sidebarAutoCollapsed: false,
    guildRailCollapsed: false,
    focusMode: null,
    webTitleBarEnabled: false,
  })
})

it("stands in for the list only while it is folded, and only in the chat workspace", () => {
  useUIStore.setState({ sidebarCollapsed: false })
  const { unmount } = draw()
  expect(controls()).toBeNull()
  unmount()
  useUIStore.setState({ sidebarCollapsed: true })
  draw(undefined, { scope: false })
  expect(controls()).toBeNull()
})

it("opens the list, and starts a conversation", () => {
  draw()
  fireEvent.click(screen.getByTestId("chat-header-new-conversation"))
  expect(newChatAction).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByTestId("chat-sidebar-toggle"))
  expect(useUIStore.getState().sidebarCollapsed).toBe(false)
})

it("leaves the toggle to a title bar that has its own", () => {
  jest.mocked(usePlatform).mockReturnValue("tauri")
  draw()
  expect(screen.queryByTestId("chat-sidebar-toggle")).toBeNull()
  expect(screen.getByTestId("chat-header-new-conversation")).toBeInTheDocument()
})

it("leaves out a new conversation where it floats: that is the welcome", () => {
  draw(<CollapsedListControls floating />)
  expect(screen.getByTestId("chat-sidebar-toggle")).toBeInTheDocument()
  expect(screen.queryByTestId("chat-header-new-conversation")).toBeNull()
  expect(controls()).toHaveClass("absolute")
})

it.each([
  ["left", "first", true],
  ["left", "last", false],
  ["right", "first", false],
  ["right", "last", true],
] as const)(
  "with the list on the %s, the %s pane of a split draws them: %s",
  (side, position, shown) => {
    useSettingsStore.setState({ settings: { sidebarSide: side } as never })
    draw(undefined, { position })
    expect(controls() !== null).toBe(shown)
  }
)

it("counts what waits only while the rail, which says it otherwise, is hidden", () => {
  jest
    .mocked(useConversationAttention)
    .mockReturnValue({ ...NO_CONVERSATION_ATTENTION, needsYou: new Map([["a", ["approval"]]]) })
  useChatStore.setState({ activeSessionId: "open" })
  const { unmount } = draw()
  expect(screen.queryByTestId("needs-you")).toBeNull()
  unmount()
  useUIStore.setState({ focusMode: { sidebarCollapsed: false, sidebarAutoCollapsed: false } })
  draw()
  expect(screen.getByTestId("needs-you")).toHaveTextContent("needsYouCount:1")
  const props = needsYouProps.mock.lastCall[0]
  expect(props.shownIds).toEqual(["open"])
  props.onOpen({ id: "a" })
  expect(focusSession).toHaveBeenCalledWith({ id: "a" }, "a", expect.any(Function))
})
