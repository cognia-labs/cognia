import React from "react"
import { act, render, waitFor } from "@testing-library/react"
import type { Key } from "ink"
import { CliI18nProvider, type CliLocale } from "../i18n"
import type { SessionBodySearcher } from "../runtime/session-body-index"
import type { SidebarSession } from "../runtime/sidebar-catalog"
import type { SessionBodyMatch } from "../state/types"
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

function mount(locale: CliLocale = "en", rows = 22, searchBodies?: SessionBodySearcher) {
  const controls = React.createRef<SidebarControls>()
  const events = {
    onEdit: jest.fn(),
    onDelete: jest.fn(),
    onFork: jest.fn(),
    onClosePane: jest.fn(),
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
          searchBodies={searchBodies}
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
    paste: (text: string) => act(() => controls.current!.paste(text)),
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

it("takes a paste only into an open rename field, never as row shortcuts (A01)", () => {
  const { key, paste, onEdit } = mount()
  paste("pa")
  expect(onEdit).not.toHaveBeenCalled()
  key("r")
  paste(" new\ntitle\n")
  key("", { return: true })
  expect(onEdit.mock.calls).toEqual([["a", { title: "Alpha new title" }]])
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

describe("finding a session by what was said (G02)", () => {
  const said: Record<string, string> = {
    a: "make the button blue",
    c: "Error: connect ECONNREFUSED 127.0.0.1:5432",
    d: "archived ECONNREFUSED too",
  }
  // Answers like the real index: the sessions it is given that said the query.
  const searcher = () =>
    jest.fn<ReturnType<SessionBodySearcher>, Parameters<SessionBodySearcher>>(
      async (query, ids) => {
        const matches: SessionBodyMatch[] = ids
          .filter((id) => said[id]?.toLowerCase().includes(query))
          .map((sessionId) => {
            const snippet = said[sessionId]!
            return {
              sessionId,
              count: sessionId === "c" ? 3 : 1,
              at: new Date(2026, 2, 3).getTime(),
              snippet,
              column: snippet.toLowerCase().indexOf(query),
              length: query.length,
              cutBefore: false,
              cutAfter: false,
            }
          })
        return { query, matches, scanned: ids.length, total: ids.length, done: true }
      }
    )

  it("lists only the sessions that said it, previews the match and opens at it", async () => {
    const search = searcher()
    const { key, text, onSelect } = mount("en", 22, search)
    key("/")
    expect(text()).toContain("Tab Messages")
    key("econnrefused")
    expect(text()).toContain("No matching sessions")

    key("", { tab: true })
    expect(text()).toContain("Messages /econnrefused")
    await waitFor(() => expect(text()).toContain("ECONNREFUSED"))
    expect(text()).toContain("Charlie")
    expect(text()).toContain("Mar 3 · 3×")
    expect(text()).not.toContain("Alpha")
    // Archived sessions stay out of the All tab's search.
    expect(search.mock.calls.at(-1)![1]).toEqual(["a", "b", "c"])
    expect(text()).toContain("1 found")

    key("", { return: true })
    expect(onSelect).toHaveBeenCalledWith("c", "econnrefused")
  })

  it("searches the Archived tab's sessions there, and previews even in compact mode", async () => {
    const search = searcher()
    const { key, text, onSelect } = mount("en", 22, search)
    key("c")
    key("", { tab: true })
    key("", { tab: true })
    key("", { tab: true })
    expect(text()).toContain("Archived 1")
    key("/")
    key("econn")
    key("", { tab: true })
    // The preview keeps the match in view: a third of the row before it, at most.
    await waitFor(() => expect(text()).toContain("…rchived ECONNREFUSED too"))
    expect(text()).toContain("Delta")
    expect(search.mock.calls.at(-1)![1]).toEqual(["d"])
    key("", { return: true })
    expect(onSelect).toHaveBeenCalledWith("d", "econn")
  })

  it("maps clicks to both lines of a hit in compact mode", async () => {
    const { key, mouse, text, onSelect } = mount("en", 22, searcher())
    key("c")
    key("/")
    key("on")
    key("", { tab: true })
    await waitFor(() => expect(text()).toContain("Error: connect"))
    expect(text()).toContain("the button blue")
    // Rows: /one, Alpha, its preview, /two, Charlie, its preview.
    mouse(7)
    expect(onSelect).toHaveBeenCalledWith("c", "on")
  })

  it("asks for a longer query, says when nothing matches and goes back to titles", async () => {
    const { key, text, onSelect } = mount("en", 22, searcher())
    key("/")
    key("", { tab: true })
    key("e")
    expect(text()).toContain("Type at least 2 characters")
    expect(text()).toContain("Type 2+ characters")
    key("xit 137")
    await waitFor(() => expect(text()).toContain("No messages match"))

    key("", { tab: true })
    expect(text()).toContain("Search /exit 137")
    for (let i = 0; i < "exit 137".length; i++) key("", { backspace: true })
    key("bravo")
    key("", { return: true })
    expect(onSelect).toHaveBeenCalledWith("b")
  })

  it("keeps Find on titles without a searcher, and lists the shortcut in help when it has one", () => {
    const plain = mount()
    plain.key("/")
    plain.key("", { tab: true })
    expect(plain.text()).toContain("Search /")
    expect(plain.text()).toContain("Enter Apply · Esc Cancel")
    plain.key("", { escape: true })
    plain.key("?")
    expect(plain.text()).not.toContain("Search what was said")

    const searching = mount("en", 30, searcher())
    searching.key("?")
    expect(searching.text()).toContain("/ then Tab Search what was said")
  })
})

it("only copies the Host id and closes its pane when a local session shares that id", () => {
  const panel = mount()
  panel.update([{ ...sessions[0]!, attachedId: "b" }, sessions[1]!])
  panel.key("y")
  expect(panel.onCopyId).toHaveBeenCalledWith("b")
  for (const key of ["p", "a", "d", "d", "f", "x"]) panel.key(key)
  expect(panel.onEdit).not.toHaveBeenCalled()
  expect(panel.onFork).not.toHaveBeenCalled()
  expect(panel.onDelete).not.toHaveBeenCalled()
  expect(panel.onClosePane).toHaveBeenCalledWith("a")
})
