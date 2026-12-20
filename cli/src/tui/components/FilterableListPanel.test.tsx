import React, { useState } from "react"
import { act, render } from "@testing-library/react"
import { Text, __fireInput, __firePaste, __resetInk, type Key } from "ink"

import { RENDER_DEFAULTS } from "../../config/schema"
import { CliI18nProvider } from "../i18n"
import { RenderPrefsProvider } from "../render/context"
import { windowList } from "./list-window"
import {
  DEFAULT_LIST_PANEL_MAX_ROWS,
  FilterableListPanel,
  clampListIndex,
  handleListTypeaheadKey,
  listPanelBorderRows,
  resolveListPanelBorderStyle,
  useListPanelCursor,
  useListPanelInput,
} from "./FilterableListPanel"

function key(input: string, k?: Record<string, boolean>) {
  act(() => __fireInput(input, k))
}

function makeKey(overrides: Partial<Key> = {}): Key {
  return {
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    pageDown: false,
    pageUp: false,
    home: false,
    end: false,
    return: false,
    escape: false,
    ctrl: false,
    shift: false,
    tab: false,
    backspace: false,
    delete: false,
    meta: false,
    super: false,
    hyper: false,
    capsLock: false,
    numLock: false,
    ...overrides,
  }
}

describe("FilterableListPanel helpers", () => {
  it("exports DEFAULT_LIST_PANEL_MAX_ROWS = 10", () => {
    expect(DEFAULT_LIST_PANEL_MAX_ROWS).toBe(10)
  })

  it("clamps list indices safely including empty lists", () => {
    expect(clampListIndex(0, 0)).toBe(0)
    expect(clampListIndex(5, 0)).toBe(0)
    expect(clampListIndex(-2, 4)).toBe(0)
    expect(clampListIndex(2, 4)).toBe(2)
    expect(clampListIndex(9, 4)).toBe(3)
  })

  it("resolves borderStyle and borderRows respecting screen-reader mode unless opted out", () => {
    expect(resolveListPanelBorderStyle("round", false, true)).toBe("round")
    expect(resolveListPanelBorderStyle("single", false, true)).toBe("single")
    expect(resolveListPanelBorderStyle("round", true, true)).toBeUndefined()
    expect(resolveListPanelBorderStyle("single", true, true)).toBeUndefined()
    expect(resolveListPanelBorderStyle("round", true, false)).toBe("round")
    expect(resolveListPanelBorderStyle(undefined, false, true)).toBeUndefined()

    expect(listPanelBorderRows(false)).toBe(1)
    expect(listPanelBorderRows(true)).toBe(0)
    expect(listPanelBorderRows(true, false)).toBe(1)
    expect(listPanelBorderRows(false, true, "single")).toBe(1)
    expect(listPanelBorderRows(true, true, "single")).toBe(0)
  })

  it("handleListTypeaheadKey delegates to handleSingleLineTextKey with grapheme-safe backspace", () => {
    const onChange = jest.fn<void, [string]>()

    expect(handleListTypeaheadKey("a", makeKey(), "hi", onChange)).toBe(true)
    expect(onChange).toHaveBeenLastCalledWith("hia")

    expect(handleListTypeaheadKey("", makeKey({ backspace: true }), "hi", onChange)).toBe(true)
    expect(onChange).toHaveBeenLastCalledWith("h")

    expect(handleListTypeaheadKey("", makeKey({ delete: true }), "hi👨‍👩‍👧‍👦", onChange)).toBe(true)
    expect(onChange).toHaveBeenLastCalledWith("hi")

    expect(handleListTypeaheadKey("u", makeKey({ ctrl: true }), "hi", onChange)).toBe(true)
    expect(onChange).toHaveBeenLastCalledWith("")

    onChange.mockClear()
    expect(handleListTypeaheadKey("\r", makeKey({ return: true }), "hi", onChange)).toBe(false)
    expect(handleListTypeaheadKey("\r", makeKey(), "hi", onChange)).toBe(false)
    expect(handleListTypeaheadKey("\n", makeKey(), "hi", onChange)).toBe(false)
    expect(handleListTypeaheadKey("a\nb", makeKey(), "hi", onChange)).toBe(false)
    expect(handleListTypeaheadKey("c", makeKey({ ctrl: true }), "hi", onChange)).toBe(false)
    expect(handleListTypeaheadKey("x", makeKey({ meta: true }), "hi", onChange)).toBe(false)
    expect(handleListTypeaheadKey("\t", makeKey({ tab: true }), "hi", onChange)).toBe(false)
    expect(handleListTypeaheadKey("\x1b[A", makeKey({ upArrow: true }), "hi", onChange)).toBe(false)
    expect(handleListTypeaheadKey("\x1b[B", makeKey({ downArrow: true }), "hi", onChange)).toBe(
      false
    )
    expect(handleListTypeaheadKey("\x1b[<0;5;4M", makeKey(), "hi", onChange)).toBe(false)
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe("FilterableListPanel component", () => {
  const items = ["alpha", "beta", "gamma", "delta", "epsilon"]

  it("renders header, filter placeholder/query, windowed rows, indicators, aboveFooter, and footers", () => {
    const win = windowList(items.length, 2, 2)
    const { container, rerender } = render(
      <FilterableListPanel
        width={60}
        header={<Text bold>My List</Text>}
        filter={{ query: "", placeholder: "(all)" }}
        totalCount={items.length}
        window={win}
        items={items}
        selectedIndex={2}
        renderItem={(item, idx, isSelected) => (
          <Text key={item}>
            {isSelected ? "❯ " : "  "}
            {idx}:{item}
          </Text>
        )}
        aboveFooter={<Text>Extra detail</Text>}
        footerHints={["Hint row 1", false, "Hint row 2", undefined]}
      />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("My List")
    expect(text).toContain("filter: (all)")
    expect(text).toContain("↑ 1 more")
    expect(text).toContain("❯ 2:gamma")
    expect(text).toContain("↓ 2 more")
    expect(text).toContain("Extra detail")
    expect(text).toContain("Hint row 1")
    expect(text).toContain("Hint row 2")

    // With an active query and custom filter label, query replaces placeholder.
    rerender(
      <FilterableListPanel
        header={<Text bold>My List</Text>}
        filter={{ label: "search: ", query: "gam", placeholder: "(all)" }}
        window={win}
        items={items}
        selectedIndex={2}
        renderItem={(item) => <Text>{item}</Text>}
        footerHints="Single hint"
      />
    )
    const updated = container.textContent ?? ""
    expect(updated).toContain("search: gam")
    expect(updated).not.toContain("(all)")
    expect(updated).toContain("Single hint")
  })

  it("omits the filter row when filter prop is not supplied", () => {
    const { container } = render(
      <FilterableListPanel
        header={<Text bold>Plain List</Text>}
        window={windowList(items.length, 0, 10)}
        items={items}
        selectedIndex={0}
        renderItem={(item) => <Text key={item}>{item}</Text>}
      />
    )
    expect(container.textContent ?? "").not.toContain("filter:")
    expect(container.textContent ?? "").toContain("alpha")
  })

  it("distinguishes empty source (totalCount=0) from zero filter matches", () => {
    const emptyWin = windowList(0, 0, 5)
    const { container, rerender } = render(
      <FilterableListPanel
        header={<Text>Logs</Text>}
        totalCount={0}
        emptyMessage="nothing captured yet"
        noMatchesMessage="zero hits"
        window={emptyWin}
        items={[]}
        selectedIndex={0}
        renderItem={(item: string) => <Text>{item}</Text>}
      />
    )
    expect(container.textContent ?? "").toContain("nothing captured yet")

    rerender(
      <FilterableListPanel
        header={<Text>Logs</Text>}
        totalCount={4}
        emptyMessage="nothing captured yet"
        noMatchesMessage="zero hits"
        window={emptyWin}
        items={[]}
        selectedIndex={0}
        renderItem={(item: string) => <Text>{item}</Text>}
      />
    )
    expect(container.textContent ?? "").toContain("zero hits")
    expect(container.textContent ?? "").not.toContain("nothing captured yet")
  })

  it("localizes default filter label, no-matches text, and scroll indicators", () => {
    const emptyWin = windowList(0, 0, 5)
    const { container, rerender } = render(
      <CliI18nProvider locale="zh-CN">
        <FilterableListPanel
          header={<Text>列表</Text>}
          filter={{ query: "", placeholder: "全部" }}
          window={emptyWin}
          items={[]}
          selectedIndex={0}
          renderItem={(item: string) => <Text>{item}</Text>}
        />
      </CliI18nProvider>
    )
    const emptyText = container.textContent ?? ""
    expect(emptyText).toContain("筛选：")
    expect(emptyText).toContain("没有匹配项")

    const win = windowList(items.length, 2, 2)
    rerender(
      <CliI18nProvider locale="zh-CN">
        <RenderPrefsProvider prefs={RENDER_DEFAULTS} screenReader>
          <FilterableListPanel
            header={<Text>列表</Text>}
            window={win}
            items={items}
            selectedIndex={2}
            renderItem={(item) => <Text key={item}>{item}</Text>}
          />
        </RenderPrefsProvider>
      </CliI18nProvider>
    )
    const fullText = container.textContent ?? ""
    expect(fullText).toContain("↑ 还有 1 项")
    expect(fullText).toContain("↓ 还有 2 项")
  })
})

describe("useListPanelInput", () => {
  beforeEach(() => __resetInk())

  function Harness({
    onCancel,
    onSelect,
    onNavigate,
    onKey,
    handleMouse,
    pageSize,
    enableFilter = true,
    isActive = true,
  }: {
    onCancel: () => void
    onSelect?: () => void
    onNavigate?: (delta: number) => void
    onKey?: (input: string, key: Key) => boolean | void
    handleMouse?: (input: string) => boolean
    pageSize?: number
    enableFilter?: boolean
    isActive?: boolean
  }) {
    const [query, setQuery] = useState("")
    useListPanelInput({
      isActive,
      handleMouse,
      onKey,
      onNavigate,
      pageSize,
      onSelect,
      onCancel,
      filter: enableFilter ? { query, onQueryChange: setQuery } : undefined,
    })
    return <Text>{`q:${query}`}</Text>
  }

  it("pastes into the filter only, never into panel shortcut keys (A01)", () => {
    const onKey = jest.fn()
    const onSelect = jest.fn()
    const { container } = render(<Harness onCancel={jest.fn()} onSelect={onSelect} onKey={onKey} />)
    act(() => __firePaste("de\nploy\r"))
    expect(container.textContent).toContain("q:de ploy")
    expect(onKey).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("handles typeahead, backspace, Esc-clear-then-cancel, navigation, Enter, and custom keys", () => {
    const onCancel = jest.fn()
    const onSelect = jest.fn()
    const onNavigate = jest.fn<void, [number]>()
    const onSpace = jest.fn()
    const handleMouse = jest.fn((raw: string) => raw.startsWith("\x1b[<"))

    const { container } = render(
      <Harness
        onCancel={onCancel}
        onSelect={onSelect}
        onNavigate={onNavigate}
        handleMouse={handleMouse}
        pageSize={5}
        onKey={(input) => {
          if (input === " ") {
            onSpace()
            return true
          }
          return false
        }}
      />
    )

    // Mouse sequence is swallowed before anything else.
    key("\x1b[<64;5;5M")
    expect(handleMouse).toHaveBeenCalled()
    expect(container.textContent).toBe("q:")

    // Custom key claims Space so it does not land in query.
    key(" ")
    expect(onSpace).toHaveBeenCalledTimes(1)
    expect(container.textContent).toBe("q:")

    // Printable input + Backspace edit query.
    key("a")
    key("b")
    expect(container.textContent).toBe("q:ab")
    key("", { backspace: true })
    expect(container.textContent).toBe("q:a")

    // Enter invokes onSelect and does not append \r to query.
    key("\r", { return: true })
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(container.textContent).toBe("q:a")

    // Navigation: ↑/↓ and PgUp/PgDn.
    key("", { upArrow: true })
    key("", { downArrow: true })
    key("", { pageUp: true })
    key("", { pageDown: true })
    expect(onNavigate.mock.calls.map((c) => c[0])).toEqual([-1, 1, -5, 5])

    // First Esc clears query; second Esc calls onCancel.
    key("", { escape: true })
    expect(onCancel).not.toHaveBeenCalled()
    expect(container.textContent).toBe("q:")
    key("", { escape: true })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it("swallows Enter without leaking \\r even when onSelect is omitted", () => {
    const onCancel = jest.fn()
    const { container } = render(<Harness onCancel={onCancel} />)
    key("\r", { return: true })
    expect(container.textContent).toBe("q:")
  })

  it("stays quiet when inactive and cancels immediately without a filter", () => {
    const onCancel = jest.fn()
    const { rerender } = render(
      <Harness onCancel={onCancel} enableFilter={false} isActive={false} />
    )
    key("", { escape: true })
    expect(onCancel).not.toHaveBeenCalled()

    rerender(<Harness onCancel={onCancel} enableFilter={false} isActive />)
    key("z")
    key("", { escape: true })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})

describe("useListPanelCursor", () => {
  beforeEach(() => __resetInk())

  function CursorHarness({ length }: { length: number }) {
    const { index, moveBy } = useListPanelCursor(length)
    useListPanelInput({
      onNavigate: moveBy,
      onCancel: () => undefined,
    })
    return <Text>{`idx:${index}`}</Text>
  }

  it("moves within bounds and re-clamps when the list shrinks", () => {
    const { container, rerender } = render(<CursorHarness length={3} />)
    expect(container.textContent).toBe("idx:0")
    key("", { upArrow: true })
    expect(container.textContent).toBe("idx:0")
    key("", { downArrow: true })
    key("", { downArrow: true })
    key("", { downArrow: true })
    expect(container.textContent).toBe("idx:2")
    rerender(<CursorHarness length={1} />)
    expect(container.textContent).toBe("idx:0")
    rerender(<CursorHarness length={0} />)
    key("", { downArrow: true })
    expect(container.textContent).toBe("idx:0")
  })
})
