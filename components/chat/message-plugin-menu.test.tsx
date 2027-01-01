/**
 * @jest-environment jsdom
 *
 * Tests for the chat-message plugin context-menu items: nothing when empty,
 * zone filtering, CustomEvent dispatch with the message click context,
 * disabled handling, drawn inside a host menu.
 */
import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import { renderHook } from "@testing-library/react"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"

import {
  MessagePluginMenuItems,
  useMessagePluginItems,
  type MessagePluginItemTarget,
} from "./message-plugin-menu"
import {
  __resetContextMenuRegistryForTesting,
  registerContextMenuItem,
} from "@/lib/plugin/context-menu/registry"

import {
  __resetContextKeysForTesting,
  setContextKey,
} from "@/lib/plugin/context-keys/context-key-store"

const messages = {}

/** A host "…" menu with one item of its own and the plugin items after it. */
function HostMenu(target: MessagePluginItemTarget) {
  const items = useMessagePluginItems(target)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger>More</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>Share</DropdownMenuItem>
        <MessagePluginMenuItems items={items} separated />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function wrap(ui: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>
  )
}

afterEach(() => {
  __resetContextMenuRegistryForTesting()
  __resetContextKeysForTesting()
})

describe("message plugin items", () => {
  it("has nothing to draw when no plugin contributed chat:message items", () => {
    const { result } = renderHook(() => useMessagePluginItems({ messageId: "m1" }))
    expect(result.current).toEqual([])
    const { container } = wrap(<MessagePluginMenuItems items={[]} separated />)
    expect(container).toBeEmptyDOMElement()
  })

  it("lists chat:message items in the host menu and dispatches the click context", async () => {
    const user = userEvent.setup()
    const handler = jest.fn()
    window.addEventListener("plugin-context-menu:p:translate", ((e: CustomEvent) =>
      handler(e.detail)) as EventListener)
    registerContextMenuItem({
      id: "p:translate",
      pluginId: "p",
      item: { id: "p:translate", label: "Translate", when: "chat:message", onClick: () => {} },
    })
    registerContextMenuItem({
      id: "p:canvas-only",
      pluginId: "p",
      item: { id: "p:canvas-only", label: "Canvas only", when: "canvas", onClick: () => {} },
    })
    wrap(<HostMenu messageId="m1" sessionId="s1" selection="hello" />)

    await user.click(screen.getByRole("button", { name: "More" }))
    expect(screen.getByRole("menuitem", { name: "Share" })).toBeInTheDocument()
    expect(screen.getByRole("separator")).toBeInTheDocument()
    expect(screen.queryByText("Canvas only")).not.toBeInTheDocument()
    await user.click(await screen.findByText("Translate"))

    expect(handler).toHaveBeenCalledWith({
      target: "chat:message",
      messageId: "m1",
      sessionId: "s1",
      selection: "hello",
    })
  })

  it("renders disabled items as disabled", async () => {
    const user = userEvent.setup()
    registerContextMenuItem({
      id: "p:off",
      pluginId: "p",
      item: {
        id: "p:off",
        label: "Disabled item",
        when: "chat:message",
        disabled: true,
        onClick: () => {},
      },
    })
    wrap(<HostMenu messageId="m1" />)

    await user.click(screen.getByRole("button", { name: "More" }))

    const item = await screen.findByText("Disabled item")
    expect(item.closest("[role='menuitem']")).toHaveAttribute("aria-disabled", "true")
  })

  const registerGated = (item: Partial<Parameters<typeof registerContextMenuItem>[0]["item"]>) =>
    registerContextMenuItem({
      id: "p:gated",
      pluginId: "p",
      item: {
        id: "p:gated",
        label: "Gated",
        when: "chat:message",
        onClick: () => {},
        ...item,
      },
    })

  it("draws a gated item while its condition holds, in a menu that is already open", async () => {
    const user = userEvent.setup()
    registerGated({ whenExpr: "chat.active" })
    wrap(<HostMenu messageId="m1" />)
    await user.click(screen.getByRole("button", { name: "More" }))
    expect(screen.queryByText("Gated")).not.toBeInTheDocument()
    act(() => setContextKey("chat.active", true))
    expect(screen.getByText("Gated")).toBeInTheDocument()
    act(() => setContextKey("chat.active", false))
    expect(screen.queryByText("Gated")).not.toBeInTheDocument()
  })

  it("asks disabled() each time the menu opens, not when the message was drawn", async () => {
    const user = userEvent.setup()
    let busy = false
    registerGated({ disabled: () => busy })
    wrap(<HostMenu messageId="m1" />)
    busy = true
    await user.click(screen.getByRole("button", { name: "More" }))
    expect(screen.getByRole("menuitem", { name: "Gated" })).toHaveAttribute("aria-disabled", "true")
  })

  // The long-press sheet draws the same items as plain rows.
  it("runs nothing for a touch row whose condition ended after it was drawn", () => {
    const handler = jest.fn()
    window.addEventListener("plugin-context-menu:p:gated", handler)
    setContextKey("chat.active", true)
    registerGated({ whenExpr: "chat.active" })
    const { result } = renderHook(() => useMessagePluginItems({ messageId: "m1" }))
    const row = result.current[0]!
    act(() => setContextKey("chat.active", false))
    row.run()
    expect(handler).not.toHaveBeenCalled()
    window.removeEventListener("plugin-context-menu:p:gated", handler)
  })
})
