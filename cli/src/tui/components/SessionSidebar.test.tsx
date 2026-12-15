import React from "react"
import { act, render } from "@testing-library/react"
import type { Key } from "ink"
import { CliI18nProvider, type CliLocale } from "../i18n"
import type { SidebarSession } from "../runtime/sidebar-catalog"
import { SessionSidebar, type SidebarControls } from "./SessionSidebar"

const sessions: SidebarSession[] = [
  {
    sessionId: "a",
    title: "Alpha",
    workspace: "/one",
    status: "working",
    branch: "dev",
    updatedAt: 4,
  },
  { sessionId: "b", title: "Bravo", workspace: "/one", status: "needsYou", updatedAt: 3 },
  { sessionId: "c", title: "Charlie", workspace: "/two", status: "ready", updatedAt: 2 },
  {
    sessionId: "d",
    title: "Delta",
    workspace: "/two",
    status: "inactive",
    archived: true,
    updatedAt: 1,
  },
]

function mount(locale: CliLocale = "en", rows = 22) {
  const controls = React.createRef<SidebarControls>()
  const events = {
    onEdit: jest.fn(),
    onNew: jest.fn(),
    onBack: jest.fn(),
    onCopyId: jest.fn(),
    onSelect: jest.fn(),
    onClose: jest.fn(),
    onFocus: jest.fn(),
  }
  function Panel({ items }: { items: SidebarSession[] }) {
    const [recent, onRecent] = React.useState(false)
    const [compact, onCompact] = React.useState(false)
    const [folded, onFold] = React.useState(new Set<string>())
    return (
      <CliI18nProvider locale={locale}>
        <SessionSidebar
          recent={recent}
          onRecent={onRecent}
          compact={compact}
          onCompact={onCompact}
          folded={folded}
          onFold={onFold}
          {...events}
          controls={controls}
          sessions={items}
          activeId="a"
          focused
          shortcut="ctrl+x ctrl+e"
          rows={rows}
          width={32}
        />
      </CliI18nProvider>
    )
  }
  const view = (items: SidebarSession[]) => <Panel items={items} />
  const { container, rerender } = render(view(sessions))
  return {
    ...events,
    text: () => container.textContent,
    update: (items: SidebarSession[]) => rerender(view(items)),
    key: (input: string, flags: Partial<Key> = {}) =>
      act(() => controls.current!.input(input, flags as Key)),
    mouse: (y: number, event: "up" | "down" | "click" = "click", x = 2) =>
      act(() => controls.current!.mouse(x, y, event)),
  }
}

it("groups sessions and toggles projects without changing sessions", () => {
  const { text, key, onSelect, onFocus, onClose, onNew } = mount()
  expect(text()).toContain("Working · dev")
  expect(text()).toContain("Needs you")
  expect(text()).not.toContain("Delta")
  key("", { leftArrow: true })
  expect(text()).not.toContain("Alpha")
  expect(text()).toContain("Charlie")
  key("", { rightArrow: true })
  expect(text()).toContain("Bravo")
  key("", { downArrow: true })
  key("", { return: true })
  expect(onSelect).toHaveBeenCalledWith("a")
  key("n")
  expect(onNew).toHaveBeenCalled()
  key("", { escape: true })
  expect(onFocus).toHaveBeenCalledWith(false)
  key("q")
  expect(onClose).toHaveBeenCalled()
})

it("filters live states and restores archived sessions", () => {
  const { key, text, onEdit } = mount()
  key("", { tab: true })
  expect(text()).toContain("Bravo")
  expect(text()).not.toContain("Alpha")
  key("", { tab: true })
  expect(text()).toContain("Alpha")
  expect(text()).not.toContain("Bravo")
  key("", { tab: true })
  expect(text()).toContain("Delta")
  key("a")
  expect(onEdit).toHaveBeenCalledWith("d", { archived: false })
  key("", { tab: true, shift: true })
  expect(text()).toContain("Alpha")
})

it("searches by project and name, including grapheme-aware deletion", () => {
  const { key, text, onSelect } = mount()
  key("", { leftArrow: true })
  key("/")
  key("one BR👩‍🚀")
  expect(text()).not.toContain("Bravo")
  key("", { backspace: true })
  expect(text()).toContain("Bravo")
  expect(text()).not.toContain("Alpha")
  key("", { return: true })
  expect(onSelect).toHaveBeenCalledWith("b")
  expect(text()).not.toContain("Search")
  expect(text()).toContain("Charlie")
})

it("supports mouse header actions and cancels a rename without editing", () => {
  const { mouse, key, text, onEdit, onClose, onNew, onFocus } = mount()
  key("r")
  key("discard")
  key("", { escape: true })
  expect(onEdit).not.toHaveBeenCalled()
  mouse(1)
  expect(onFocus).toHaveBeenCalledWith(true)
  expect(text()).toContain("Bravo")
  expect(text()).not.toContain("Alpha")
  mouse(0, "click", 25)
  expect(onNew).toHaveBeenCalled()
  mouse(0, "click", 28)
  expect(onClose).toHaveBeenCalled()
})

it("retains the highlighted session across reordered catalog updates and edits it by ID (prefilling rename)", () => {
  const { key, onEdit, update } = mount()
  key("", { downArrow: true })
  update([sessions[1], sessions[0]])
  key("p")
  key("r")
  // Rename prefills the existing title ("Bravo") instead of clearing it (P22).
  key(" 测试")
  key("", { return: true })
  key("a")
  expect(onEdit.mock.calls).toEqual([
    ["b", { pinned: true }],
    ["b", { title: "Bravo 测试" }],
    ["b", { archived: true }],
  ])
})

it("maps clicks to both lines of a session and scrolls the keyboard selection", () => {
  const { mouse, key, text, onSelect } = mount()
  mouse(3)
  expect(text()).not.toContain("Alpha")
  mouse(3)
  mouse(5)
  expect(onSelect).toHaveBeenCalledWith("a")
  mouse(6)
  expect(onSelect).toHaveBeenCalledWith("b")
  mouse(6, "up")
  key("", { return: true })
  expect(onSelect).toHaveBeenLastCalledWith("a")
})

it("keeps the focused row visible in a short viewport and strips terminal controls", () => {
  const { text, key, update } = mount("zh-CN", 8)
  expect(text()).toContain("会话")
  expect(text()).toContain("Alpha")
  expect(text()).not.toContain("Charlie")
  key("", { downArrow: true })
  expect(text()).toContain("Bravo")
  update([{ ...sessions[1], title: "\x1b[31m橙子\n项目\x1b[0m" }])
  expect(text()).toContain("橙子 项目")
  expect(text()).not.toContain("\x1b")
})

it("filters unread, pinned and local sessions and searches by session id", () => {
  const { key, text, update, onSelect } = mount()
  update([
    { ...sessions[0], pinned: true },
    { ...sessions[1], remote: true },
    { ...sessions[2], sessionId: "id-77", unread: true },
    sessions[3],
  ])
  key("u")
  expect(text()).toContain("Unread 1")
  expect(text()).toContain("Charlie")
  expect(text()).not.toContain("Bravo")
  key("", { tab: true })
  expect(text()).toContain("Pinned 1")
  expect(text()).toContain("Alpha")
  expect(text()).not.toContain("Charlie")
  key("", { tab: true })
  expect(text()).toContain("Open here 2")
  expect(text()).not.toContain("Bravo")
  key("/")
  key("id-77")
  key("", { return: true })
  expect(onSelect).toHaveBeenCalledWith("id-77")
})

it("opens unread sessions by clicking the counter and scopes fold-all to the current tab", () => {
  const { mouse, text, key, update } = mount("zh-CN")
  update([sessions[0], sessions[1], { ...sessions[2], unread: true }])
  mouse(2, "click", 27)
  expect(text()).toContain("未读 1")
  expect(text()).not.toContain("Alpha")
  key("z")
  key("u")
  expect(text()).toContain("Alpha")
  expect(text()).not.toContain("Charlie")
  key("?")
  expect(text()).toContain("b 返回上一个会话")
  mouse(4)
  expect(text()).toContain("Alpha")
})

it("uses compact row heights for mouse clicks and preserves folds across searches", () => {
  const { key, mouse, text, onSelect } = mount()
  key("c")
  expect(text()).not.toContain("Working · dev")
  mouse(5)
  expect(onSelect).toHaveBeenLastCalledWith("b")
  key("z")
  expect(text()).not.toContain("Alpha")
  expect(text()).not.toContain("Charlie")
  key("/")
  key("char")
  expect(text()).toContain("Charlie")
  key("", { escape: true })
  expect(text()).not.toContain("Charlie")
  key("z")
  expect(text()).toContain("Alpha")
  expect(text()).toContain("Charlie")
})

it("pages through long lists, jumps to the ends and opens local help without changing selection", () => {
  const { key, text, update, onSelect, onBack } = mount("en", 10)
  update(
    Array.from({ length: 15 }, (_, i) => ({
      ...sessions[0],
      sessionId: String(i),
      title: "Item-" + i,
    }))
  )
  key("", { end: true })
  expect(text()).toContain("Item-14")
  key("", { pageUp: true })
  expect(text()).not.toContain("Item-14")
  key("", { pageDown: true })
  expect(text()).toContain("Item-14")
  key("?")
  expect(text()).toContain("b Previous session")
  key("b")
  expect(onBack).not.toHaveBeenCalled()
  key("", { pageDown: true })
  expect(text()).toContain("Compact")
  key("", { escape: true })
  key("", { return: true })
  expect(onSelect).toHaveBeenCalledWith("14")
  key("", { home: true })
  expect(text()).toContain("Item-0")
  key("b")
  expect(onBack).toHaveBeenCalledTimes(1)
})

it("sorts across folded projects by activity and restores the original groups", () => {
  const { key, mouse, text, update, onSelect } = mount()
  update([{ ...sessions[0], pinned: true }, sessions[1], { ...sessions[2], updatedAt: 9 }])
  key("", { leftArrow: true })
  key("s")
  expect(text()).toContain("Recent")
  expect(text()).toContain("Alpha")
  expect(text()!.indexOf("Charlie")).toBeLessThan(text()!.indexOf("Alpha"))
  expect(text()).toContain("/two")
  mouse(3)
  expect(onSelect).toHaveBeenCalledWith("c")
  key("s")
  expect(text()).not.toContain("Alpha")
  expect(text()).toContain("Charlie")
})

it("inspects live details, copies the inspected id and never redirects to another row", () => {
  const { key, text, update, onSelect, onCopyId } = mount()
  key("", { downArrow: true })
  key("i")
  expect(text()).toContain("Session details")
  update([sessions[0], sessions[2], { ...sessions[1], title: "Changed", branch: "feature/demo" }])
  expect(text()).toContain("Changed")
  expect(text()).toContain("feature/demo")
  key("y")
  expect(onCopyId).toHaveBeenCalledWith("b")
  expect(onSelect).not.toHaveBeenCalled()
  update([sessions[0], sessions[2]])
  key("", { return: true })
  key("y")
  expect(onCopyId).toHaveBeenCalledTimes(1)
  expect(onSelect).not.toHaveBeenCalled()
  key("", { escape: true })
  expect(text()).toContain("Charlie")
})

it("wraps details in a short panel and opens the inspected session with Enter", () => {
  const { key, text, update, onSelect } = mount("zh-CN", 10)
  update([
    {
      ...sessions[0],
      title: "很长的标题".repeat(8),
      workspace: "/project/" + "a".repeat(66) + "/end",
    },
  ])
  key("i")
  expect(text()).toContain("会话详情")
  expect(text()).not.toContain("/end")
  key("", { end: true })
  expect(text()).toContain("/end")
  key("", { return: true })
  expect(onSelect).toHaveBeenCalledWith("a")
})

it("jumps only to another local waiting pane, even when archived and folded", () => {
  const { key, update, onSelect } = mount()
  update([
    { ...sessions[0], status: "needsYou" },
    { ...sessions[1], remote: true },
    { ...sessions[3], status: "needsYou" },
  ])
  key("z")
  key("w")
  expect(onSelect).toHaveBeenCalledWith("d")
  update([sessions[0], { ...sessions[1], remote: true }])
  key("w")
  expect(onSelect).toHaveBeenCalledTimes(1)
})
