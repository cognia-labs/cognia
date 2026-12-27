/**
 * @jest-environment jsdom
 */
import { useState } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"

import { createLocalFilesOps, type FilesOps } from "@/lib/files-library/ops"
import type { FilesEntry } from "@/lib/files-library/types"
import { useFilesLibraryStore } from "@/stores/files-library"

import { FILES_ITEM_KEY_ATTR, useFilesKeyboard } from "./use-files-keyboard"
import { useFilesSelection } from "./use-files-selection"

// jsdom ships no CSS.escape; the hook uses it to find the item to focus.
if (typeof globalThis.CSS === "undefined" || typeof globalThis.CSS.escape !== "function") {
  Object.defineProperty(globalThis, "CSS", {
    configurable: true,
    value: {
      ...(globalThis.CSS ?? {}),
      escape: (value: string) => value.replace(/["\\]/g, "\\$&"),
    },
  })
}

const scrollIntoView = jest.fn()
beforeAll(() => {
  Element.prototype.scrollIntoView = scrollIntoView
})

function entry(key: string): FilesEntry {
  const [kind, sourceId] = key.split(":") as [FilesEntry["kind"], string]
  return {
    key,
    kind,
    sourceId,
    title: sourceId,
    sourceTitle: sourceId,
    projectIds: [],
    sessionIds: [],
    originAlive: true,
    createdAt: 1,
    updatedAt: 1,
    ownedByFiles: false,
    hidden: false,
    sharedWithMe: false,
    creator: "user",
    searchText: sourceId,
  }
}

const ENTRIES = ["artifact:a", "canvas:b", "image:c"].map(entry)

const actions = {
  trash: jest.fn(async (_entries: readonly FilesEntry[]) => {}),
  preview: jest.fn((_entry: FilesEntry) => {}),
}

type HeldBackOps = Pick<FilesOps, "capabilities" | "capabilitiesOf">

const onHeldBack = jest.fn()
const OPS: HeldBackOps = { capabilities: createLocalFilesOps().capabilities }

function List({ trash = false, ops = OPS }: { trash?: boolean; ops?: HeldBackOps }) {
  const selection = useFilesSelection(ENTRIES)
  const onKeyDown = useFilesKeyboard({
    entries: ENTRIES,
    selection,
    trash,
    actions,
    ops,
    onHeldBack,
  })
  return (
    <div>
      <div data-testid="list" onKeyDown={onKeyDown}>
        <input aria-label="rename" />
        {ENTRIES.map((e) => (
          <div key={e.key} {...{ [FILES_ITEM_KEY_ATTR]: e.key }} tabIndex={0}>
            <span>{e.title}</span>
          </div>
        ))}
      </div>
      <output data-testid="selected">{[...selection.entries.map((e) => e.key)].join(",")}</output>
    </div>
  )
}

const item = (key: string) =>
  document.querySelector<HTMLElement>(`[${FILES_ITEM_KEY_ATTR}="${key}"]`)!
const selected = () => screen.getByTestId("selected").textContent
const press = (target: Element, init: Parameters<typeof fireEvent.keyDown>[1]) =>
  act(() => {
    fireEvent.keyDown(target, init)
  })

beforeEach(() => {
  jest.clearAllMocks()
  useFilesLibraryStore.setState({
    section: { kind: "all" },
    lens: "suggested",
    selectedKey: null,
    renameTarget: null,
    deleteForeverTarget: null,
  })
})

it("⌘A and Ctrl+A select every item", () => {
  render(<List />)
  press(item("artifact:a"), { key: "a", metaKey: true })
  expect(selected()).toBe("artifact:a,canvas:b,image:c")
  press(item("artifact:a"), { key: "Escape" })
  expect(selected()).toBe("")
  press(item("canvas:b"), { key: "A", ctrlKey: true })
  expect(selected()).toBe("artifact:a,canvas:b,image:c")
})

it("Delete trashes the selection, in view order, and clears it", () => {
  render(<List />)
  press(item("image:c"), { key: "a", metaKey: true })
  press(item("image:c"), { key: "Delete" })
  expect(actions.trash).toHaveBeenCalledTimes(1)
  expect(actions.trash.mock.calls[0]![0].map((e) => e.key)).toEqual([
    "artifact:a",
    "canvas:b",
    "image:c",
  ])
  expect(selected()).toBe("")
  expect(useFilesLibraryStore.getState().deleteForeverTarget).toBeNull()
})

it("Backspace with nothing selected trashes the focused item", () => {
  render(<List />)
  press(item("canvas:b"), { key: "Backspace" })
  expect(actions.trash.mock.calls[0]![0].map((e) => e.key)).toEqual(["canvas:b"])
})

it("Delete in the Trash asks to delete forever instead", () => {
  render(<List trash />)
  press(item("canvas:b"), { key: "Delete" })
  expect(actions.trash).not.toHaveBeenCalled()
  expect(useFilesLibraryStore.getState().deleteForeverTarget).toEqual(["canvas:b"])
})

it("F2 renames the one target, but not in the Trash", () => {
  const { unmount } = render(<List />)
  press(item("image:c"), { key: "F2" })
  expect(useFilesLibraryStore.getState().renameTarget).toBe("image:c")
  // Two selected: nothing to rename.
  useFilesLibraryStore.setState({ renameTarget: null })
  press(item("image:c"), { key: "a", metaKey: true })
  press(item("image:c"), { key: "F2" })
  expect(useFilesLibraryStore.getState().renameTarget).toBeNull()
  unmount()

  render(<List trash />)
  press(item("image:c"), { key: "F2" })
  expect(useFilesLibraryStore.getState().renameTarget).toBeNull()
})

it("ArrowDown / ArrowUp move focus, select and preview", () => {
  render(<List />)
  item("artifact:a").focus()
  press(item("artifact:a"), { key: "ArrowDown" })
  expect(document.activeElement).toBe(item("canvas:b"))
  expect(selected()).toBe("canvas:b")
  expect(actions.preview).toHaveBeenLastCalledWith(expect.objectContaining({ key: "canvas:b" }))
  expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" })

  press(document.activeElement!, { key: "ArrowDown" })
  expect(document.activeElement).toBe(item("image:c"))
  // The end of the list holds.
  press(document.activeElement!, { key: "ArrowDown" })
  expect(document.activeElement).toBe(item("image:c"))
  expect(selected()).toBe("image:c")

  press(document.activeElement!, { key: "ArrowUp" })
  expect(document.activeElement).toBe(item("canvas:b"))
  expect(selected()).toBe("canvas:b")
  expect(actions.preview).toHaveBeenLastCalledWith(expect.objectContaining({ key: "canvas:b" }))
})

it("an arrow from the container itself starts at the first or last item", () => {
  render(<List />)
  const list = screen.getByTestId("list")
  press(list, { key: "ArrowUp" })
  expect(document.activeElement).toBe(item("image:c"))
})

it("Shift+Arrow extends from the anchor without previewing", () => {
  render(<List />)
  press(item("artifact:a"), { key: "ArrowDown" })
  expect(selected()).toBe("canvas:b")
  actions.preview.mockClear()
  press(document.activeElement!, { key: "ArrowDown", shiftKey: true })
  expect(selected()).toBe("canvas:b,image:c")
  expect(document.activeElement).toBe(item("image:c"))
  expect(actions.preview).not.toHaveBeenCalled()
  press(document.activeElement!, { key: "ArrowUp", shiftKey: true })
  press(document.activeElement!, { key: "ArrowUp", shiftKey: true })
  expect(selected()).toBe("artifact:a,canvas:b")
})

it("Esc clears the selection first, then closes the preview", () => {
  render(<List />)
  press(item("artifact:a"), { key: "ArrowDown" })
  useFilesLibraryStore.setState({ selectedKey: "canvas:b" })
  press(document.activeElement!, { key: "Escape" })
  expect(selected()).toBe("")
  expect(useFilesLibraryStore.getState().selectedKey).toBe("canvas:b")
  press(document.activeElement!, { key: "Escape" })
  expect(useFilesLibraryStore.getState().selectedKey).toBeNull()
})

it("ignores keys typed into a field inside the list", () => {
  render(<List />)
  const input = screen.getByRole("textbox", { name: "rename" })
  press(input, { key: "a", metaKey: true })
  press(input, { key: "Delete" })
  press(input, { key: "ArrowDown" })
  press(input, { key: "F2" })
  expect(selected()).toBe("")
  expect(actions.trash).not.toHaveBeenCalled()
  expect(actions.preview).not.toHaveBeenCalled()
  expect(useFilesLibraryStore.getState().renameTarget).toBeNull()
})

it("prevents the default only for a command", () => {
  render(<List />)
  const handled = fireEvent.keyDown(item("canvas:b"), { key: "F2" })
  expect(handled).toBe(false)
  const ignored = fireEvent.keyDown(item("canvas:b"), { key: "x" })
  expect(ignored).toBe(true)
})

it("expands a paged list on ArrowDown/End via ensureRendered, and never selects an unrendered item (F04)", () => {
  function PagedList({ expandable }: { expandable: boolean }) {
    const [shown, setShown] = useState(2)
    const selection = useFilesSelection(ENTRIES)
    const onKeyDown = useFilesKeyboard({
      entries: ENTRIES,
      selection,
      trash: false,
      actions,
      ops: OPS,
      onHeldBack,
      ...(expandable
        ? {
            ensureRendered: (key: string) => {
              const idx = ENTRIES.findIndex((e) => e.key === key)
              if (idx >= shown) setShown(idx + 1)
            },
          }
        : {}),
    })
    return (
      <div>
        <div data-testid="list" onKeyDown={onKeyDown}>
          {ENTRIES.slice(0, shown).map((e) => (
            <div key={e.key} {...{ [FILES_ITEM_KEY_ATTR]: e.key }} tabIndex={0}>
              <span>{e.title}</span>
            </div>
          ))}
        </div>
        <output data-testid="selected">{[...selection.entries.map((e) => e.key)].join(",")}</output>
      </div>
    )
  }

  // Without ensureRendered: selection/preview stay on canvas:b instead of drifting to invisible image:c.
  const { unmount } = render(<PagedList expandable={false} />)
  item("canvas:b").focus()
  press(item("canvas:b"), { key: "ArrowDown" })
  expect(document.activeElement).toBe(item("canvas:b"))
  expect(selected()).toBe("")
  expect(actions.preview).not.toHaveBeenCalled()
  unmount()

  // With ensureRendered: ArrowDown past the slice mounts image:c synchronously and focuses it.
  render(<PagedList expandable />)
  item("canvas:b").focus()
  press(item("canvas:b"), { key: "ArrowDown" })
  expect(item("image:c")).toBeInTheDocument()
  expect(document.activeElement).toBe(item("image:c"))
  expect(selected()).toBe("image:c")
  expect(actions.preview).toHaveBeenLastCalledWith(expect.objectContaining({ key: "image:c" }))
})

describe("what the items do not take (F04)", () => {
  const readAccess = { reason: "team-files-read-access", remedy: "none" as const }
  const folderAccess = { reason: "team-files-folder-access", remedy: "none" as const }
  /** `a` may only be read; the others can change but not move. */
  const ops: HeldBackOps = {
    capabilities: OPS.capabilities,
    capabilitiesOf: (target) => {
      const keys = "entries" in target ? target.entries.map((e) => e.key) : []
      const writable = keys.some((key) => key !== "artifact:a")
      return {
        ...OPS.capabilities,
        write: writable ? true : readAccess,
        relocate: writable ? folderAccess : readAccess,
        deleteForever: readAccess,
      }
    },
  }

  beforeEach(() => jest.clearAllMocks())

  it("says why instead of trashing or renaming", () => {
    render(<List ops={ops} />)
    press(item("artifact:a"), { key: "Delete" })
    expect(onHeldBack).toHaveBeenLastCalledWith(readAccess)
    expect(actions.trash).not.toHaveBeenCalled()
    press(item("canvas:b"), { key: "F2" })
    expect(onHeldBack).toHaveBeenLastCalledWith(folderAccess)
    expect(useFilesLibraryStore.getState().renameTarget).toBeNull()
    press(item("canvas:b"), { key: "Delete" })
    expect(actions.trash).toHaveBeenCalled()
  })

  it("asks nothing about deleting for good what stays", () => {
    render(<List ops={ops} trash />)
    press(item("canvas:b"), { key: "Delete" })
    expect(onHeldBack).toHaveBeenCalledWith(readAccess)
    expect(useFilesLibraryStore.getState().deleteForeverTarget).toBeNull()
  })
})
