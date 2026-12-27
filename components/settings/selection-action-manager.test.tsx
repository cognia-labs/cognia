/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"

import {
  mergeRetainedSelectionActionOrder,
  moveSelectionActionId,
  SelectionActionManager,
} from "./selection-action-manager"

jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, vars?: Record<string, string>) =>
    vars?.title ? `${key}:${vars.title}` : key,
}))

jest.mock("@/lib/i18n/plugin-i18n-registry", () => ({
  lookupPluginMessage: () => "Localized plugin rewrite",
}))

const writePrefMock = jest.fn()
const readPrefMock = jest.fn()
jest.mock("@/lib/tauri/store", () => ({
  readPref: (...args: unknown[]) => readPrefMock(...args),
  writePref: (...args: unknown[]) => writePrefMock(...args),
}))

const toastErrorMock = jest.fn()
jest.mock("sonner", () => ({
  toast: { error: (...args: unknown[]) => toastErrorMock(...args) },
}))

jest.mock("@/lib/plugin/registries/quick-action-registry", () => {
  const entries = [
    {
      id: "rewrite",
      fullId: "plug-a:rewrite",
      pluginId: "plug-a",
      commandId: "_qa:plug-a:rewrite",
      title: "Plugin rewrite",
      labelKey: "surfaces.selectionReplace",
      surfaces: ["selection"],
      selection: { input: "text", output: "replace" },
    },
    {
      id: "preview",
      fullId: "plug-b:preview",
      pluginId: "plug-b",
      commandId: "_qa:plug-b:preview",
      title: "Preview action",
      surfaces: ["selection"],
      selection: { input: "metadata", output: "preview" },
    },
    {
      id: "palette",
      fullId: "plug-c:palette",
      pluginId: "plug-c",
      commandId: "qa:plug-c:palette",
      title: "Palette only",
      surfaces: ["palette"],
    },
  ]
  return {
    subscribeQuickActions: () => jest.fn(),
    getQuickActionSnapshot: () => entries,
  }
})

const regionCapabilitiesMock = jest.fn()
jest.mock("@/hooks/chat/use-region-picker-capabilities", () => ({
  useRegionPickerCapabilities: () => regionCapabilitiesMock(),
}))

const shortcuts = {
  hydrated: true,
  hydrate: jest.fn(),
  bindings: {} as Record<string, string>,
  bind: jest.fn(),
  unbind: jest.fn(),
  conflictFor: jest.fn(),
}
jest.mock("@/lib/shortcuts/registry", () => ({
  useShortcutStore: (selector: (state: typeof shortcuts) => unknown) => selector(shortcuts),
}))

beforeEach(() => {
  jest.clearAllMocks()
  regionCapabilitiesMock.mockReturnValue(null)
  shortcuts.bindings = {}
  shortcuts.bind.mockResolvedValue({ ok: true })
  shortcuts.conflictFor.mockResolvedValue(null)
  writePrefMock.mockResolvedValue(undefined)
  readPrefMock.mockImplementation(async (key: string) =>
    key === "selectionToolbar.actionLayout.v1"
      ? { ordered: ["missing-plugin:retained"], hidden: [], pinned: [] }
      : []
  )
})

async function row(name: string) {
  return within(await screen.findByRole("group", { name }))
}

async function press(init: KeyboardEventInit) {
  await act(async () => {
    fireEvent.keyDown(window, init)
  })
}

it("manages visibility, pinning and direct replacement consent", async () => {
  render(<SelectionActionManager replaceAvailable />)
  const row = await screen.findByRole("group", { name: "Localized plugin rewrite" })

  fireEvent.click(within(row).getByRole("switch", { name: "enabled:Localized plugin rewrite" }))
  await waitFor(() =>
    expect(writePrefMock).toHaveBeenCalledWith(
      "selectionToolbar.actionLayout.v1",
      expect.objectContaining({ hidden: ["plug-a:rewrite"] })
    )
  )
  fireEvent.click(within(row).getByRole("switch", { name: "enabled:Localized plugin rewrite" }))

  fireEvent.click(within(row).getByRole("button", { name: "pinned:Localized plugin rewrite" }))
  fireEvent.click(within(row).getByRole("button", { name: "moveUp:Localized plugin rewrite" }))
  await waitFor(() =>
    expect(writePrefMock).toHaveBeenCalledWith(
      "selectionToolbar.actionLayout.v1",
      expect.objectContaining({ ordered: expect.arrayContaining(["plug-a:rewrite"]) })
    )
  )
  fireEvent.click(within(row).getByRole("button", { name: "pinned:Localized plugin rewrite" }))
  fireEvent.click(
    within(row).getByRole("switch", { name: "directReplace:Localized plugin rewrite" })
  )
  expect(writePrefMock).toHaveBeenCalledWith("selectionToolbar.directReplaceAllowlist.v1", [
    "plug-a:rewrite",
  ])
  fireEvent.click(
    within(row).getByRole("switch", { name: "directReplace:Localized plugin rewrite" })
  )
  await waitFor(() =>
    expect(writePrefMock).toHaveBeenCalledWith("selectionToolbar.directReplaceAllowlist.v1", [])
  )
})

it("keeps Copy first and lets nothing move above it", async () => {
  readPrefMock.mockImplementation(async (key: string) =>
    key === "selectionToolbar.actionLayout.v1"
      ? { ordered: ["explain", "copy", "ask"], hidden: [], pinned: [] }
      : []
  )
  render(<SelectionActionManager />)
  const copy = await row("copy")
  expect(
    screen
      .getAllByRole("group")
      .slice(0, 3)
      .map((group) => group.getAttribute("aria-label"))
  ).toEqual(["copy", "explain", "ask"])
  for (const name of ["moveUp:copy", "moveDown:copy"]) {
    expect(copy.getByRole("button", { name })).toBeDisabled()
  }
  expect(copy.getByRole("switch", { name: "enabled:copy" })).toBeDisabled()
  expect(copy.getByRole("button", { name: "pinned:copy" })).toBeDisabled()
  expect((await row("explain")).getByRole("button", { name: "moveUp:explain" })).toBeDisabled()
  expect((await row("ask")).getByRole("button", { name: "moveUp:ask" })).toBeEnabled()
})

it("says where each action leads", async () => {
  render(<SelectionActionManager />)
  expect((await row("explain")).getByText("destinations.draft")).toBeInTheDocument()
  expect((await row("rewrite.title")).getByText("destinations.utilityModel")).toBeInTheDocument()
  expect((await row("Preview action")).getByText("destinations.pluginResult")).toBeInTheDocument()
})

it("says what a plugin's action is given, and nothing of the kind for Cognia's own (ST71)", async () => {
  render(<SelectionActionManager />)
  expect((await row("Localized plugin rewrite")).getByText("reads.text")).toBeInTheDocument()
  expect((await row("Preview action")).getByText("reads.metadata")).toBeInTheDocument()
  expect((await row("explain")).queryByText(/^reads/)).not.toBeInTheDocument()
})

it("says when more is pinned than the toolbar has room for", async () => {
  const pinned = ["explain", "translate", "ask", "remember", "plug-b:preview", "gone:action"]
  readPrefMock.mockImplementation(async (key: string) =>
    key.includes("actionLayout") ? { ordered: [], hidden: [], pinned } : null
  )
  render(<SelectionActionManager />)
  expect(await screen.findByRole("status")).toHaveTextContent("pinnedFull")
  // One fewer fits, whether it is unpinned or turned off.
  fireEvent.click((await row("ask")).getByRole("switch", { name: "enabled:ask" }))
  await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument())
})

describe("shortcuts", () => {
  it("edits the built-in shortcut the Shortcuts page shows", async () => {
    shortcuts.bindings = { "selection.explain": "ctrl+alt+e" }
    render(<SelectionActionManager />)
    const explain = await row("explain")
    expect(explain.getByText("Ctrl+Alt+E")).toBeInTheDocument()
    // A default is shown even while the toolbar is off and nothing is bound.
    expect((await row("copy")).getByText("Alt+Shift+1")).toBeInTheDocument()

    fireEvent.click(explain.getByRole("button", { name: "record: explain" }))
    await press({ key: "k", code: "KeyK", ctrlKey: true, altKey: true })
    fireEvent.click(explain.getByRole("button", { name: "save" }))
    await waitFor(() =>
      expect(shortcuts.bind).toHaveBeenCalledWith(
        expect.objectContaining({ id: "selection.explain", scope: "global" })
      )
    )
    fireEvent.click(await explain.findByRole("button", { name: "resetItem: explain" }))
    await waitFor(() =>
      expect(shortcuts.bind).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: "selection.explain", chord: "alt+shift+2" })
      )
    )
  })

  it("clears the shortcut of an action that has no default", async () => {
    shortcuts.bindings = { "selection.action:plug-b:preview": "alt+shift+r" }
    render(<SelectionActionManager />)
    const preview = await row("Preview action")
    fireEvent.click(preview.getByRole("button", { name: "clear: Preview action" }))
    expect(shortcuts.unbind).toHaveBeenCalledWith("selection.action:plug-b:preview")
  })

  it("names the action that already owns a chord and refuses to save it", async () => {
    render(<SelectionActionManager />)
    const preview = await row("Preview action")
    fireEvent.click(preview.getByRole("button", { name: "record: Preview action" }))
    await press({ key: "¡", code: "Digit1", altKey: true, shiftKey: true })
    expect(preview.getByRole("alert")).toHaveTextContent("conflictWith copy")
    expect(preview.getByRole("button", { name: "save" })).toBeDisabled()
  })
})

it("puts a change back when it could not be saved", async () => {
  writePrefMock.mockRejectedValueOnce(new Error("disk full"))
  render(<SelectionActionManager />)
  const toggle = (await row("explain")).getByRole("switch", { name: "enabled:explain" })
  fireEvent.click(toggle)
  await waitFor(() =>
    expect(toastErrorMock).toHaveBeenCalledWith("saveFailed", { description: "disk full" })
  )
  expect(toggle).toBeChecked()
})

it("offers a retry instead of an empty layout when the settings cannot be read", async () => {
  readPrefMock.mockRejectedValueOnce(new Error("locked"))
  render(<SelectionActionManager />)
  expect(await screen.findByRole("alert")).toHaveTextContent("loadFailed")
  expect(screen.queryByRole("group")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "retry" }))
  expect(await screen.findByRole("group", { name: "copy" })).toBeInTheDocument()
})

it("shows which control does what: one switch, a pin, and a named switch for replacing", async () => {
  render(<SelectionActionManager replaceAvailable />)
  const ask = within(await screen.findByRole("group", { name: "ask" }))
  expect(ask.getAllByRole("switch")).toEqual([ask.getByTitle("enabled:ask")])
  const pin = ask.getByRole("button", { name: "pinned:ask" })
  expect(pin).toHaveAttribute("title", "pinned:ask")
  expect(pin).toHaveAttribute("aria-pressed", "false")
  fireEvent.click(pin)
  await waitFor(() => expect(pin).toHaveAttribute("aria-pressed", "true"))
  const rewrite = within(screen.getByRole("group", { name: "Localized plugin rewrite" }))
  expect(rewrite.getByText("directReplaceLabel")).toBeInTheDocument()
  expect(rewrite.queryByText("directReplaceUnavailableHint")).toBeNull()
})

it("renders the direct-replace switch inert when the build cannot replace", async () => {
  // No build sets COGNIA_SELECTION_REPLACE, so `replaceAvailable` is false and
  // the switch must say so rather than accept a preference nothing can honour.
  render(<SelectionActionManager replaceAvailable={false} />)
  const row = await screen.findByRole("group", { name: "Localized plugin rewrite" })
  const toggle = within(row).getByRole("switch", {
    name: "directReplaceUnavailable:Localized plugin rewrite",
  })
  expect(toggle).toBeDisabled()
  expect(toggle).not.toBeChecked()
  expect(within(row).getByText("directReplaceUnavailableHint")).toBeInTheDocument()
  fireEvent.click(toggle)
  expect(writePrefMock).not.toHaveBeenCalledWith(
    "selectionToolbar.directReplaceAllowlist.v1",
    expect.arrayContaining(["plug-a:rewrite"])
  )
})

it("keeps ordering stable when a move would leave the list", () => {
  expect(moveSelectionActionId(["copy", "ask"], "copy", -1)).toEqual(["copy", "ask"])
  expect(moveSelectionActionId(["copy", "ask"], "missing", 1)).toEqual(["copy", "ask"])
  expect(moveSelectionActionId(["copy", "ask"], "copy", 1)).toEqual(["ask", "copy"])
})

it("keeps inactive plugin ids in place while reordering visible actions", () => {
  expect(
    mergeRetainedSelectionActionOrder(
      ["copy", "missing-plugin:retained", "ask"],
      ["ask", "copy", "translate"]
    )
  ).toEqual(["ask", "missing-plugin:retained", "copy", "translate"])
})

it("lists Capture region only where the desktop region picker exists", async () => {
  const { unmount } = render(<SelectionActionManager replaceAvailable />)
  await screen.findByRole("group", { name: "Localized plugin rewrite" })
  expect(screen.queryByRole("group", { name: "captureRegion" })).toBeNull()
  unmount()

  regionCapabilitiesMock.mockReturnValue({
    supported: true,
    platform: "windows",
    screenRecording: "notRequired",
    accessibility: "notRequired",
    elementSnap: true,
  })
  render(<SelectionActionManager replaceAvailable />)
  expect(await screen.findByRole("group", { name: "captureRegion" })).toBeInTheDocument()
})
