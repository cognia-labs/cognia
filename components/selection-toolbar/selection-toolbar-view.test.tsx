/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react"

jest.mock("motion/react", () => jest.requireActual("../../__mocks__/motion-react.js"))
jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (namespace: string) => (key: string, vars?: Record<string, unknown>) => {
    const full = `${namespace}.${key}`.replace(/^selectionToolbar\./, "")
    return vars ? `${full}:${Object.values(vars).join(",")}` : full
  },
  useFormatter: () => ({ number: (value: number) => String(value) }),
}))
jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))
jest.mock("@/lib/tauri/os", () => ({ isMacPlatform: () => true }))

type Handler = (event: { payload: unknown }) => void
const listeners = new Map<string, Handler>()
jest.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, handler: Handler) => {
    listeners.set(event, handler)
    return () => listeners.delete(event)
  },
  emitTo: async () => {},
}))

const host = {
  sendSelectionControl: jest.fn(),
  executeSelectionToolbarAction: jest.fn(),
  getCurrentSelectionCandidate: jest.fn(),
  setSelectionToolbarInteractive: jest.fn(),
  setSelectionToolbarKeepAlive: jest.fn(),
  finishSelectionToolbar: jest.fn(),
  selectionActionResult: jest.fn(),
  listShortcutChords: jest.fn(),
  replaceCurrentSelection: jest.fn(),
  undoSelectionReplacement: jest.fn(),
  copySelectionActionResult: jest.fn(),
  getRegionPickerCapabilitiesFromToolbar: jest.fn(),
  startRegionPickerFromToolbar: jest.fn(),
}
jest.mock("@/lib/tauri/selection-toolbar", () => ({
  ...jest.requireActual("@/lib/tauri/selection-toolbar"),
  listenSelectionControl: (event: string, handler: Handler) =>
    jest.requireMock("@tauri-apps/api/event").listen(event, handler),
  ...Object.fromEntries(
    [
      "sendSelectionControl",
      "executeSelectionToolbarAction",
      "getCurrentSelectionCandidate",
      "setSelectionToolbarInteractive",
      "setSelectionToolbarKeepAlive",
      "finishSelectionToolbar",
      "selectionActionResult",
      "listShortcutChords",
      "replaceCurrentSelection",
      "undoSelectionReplacement",
      "copySelectionActionResult",
      "getRegionPickerCapabilitiesFromToolbar",
      "startRegionPickerFromToolbar",
    ].map((name) => [name, (...args: unknown[]) => host[name as keyof typeof host](...args)])
  ),
}))
const prefs = new Map<string, unknown>()
jest.mock("@/lib/tauri/store", () => ({ getPref: async (key: string) => prefs.get(key) ?? null }))

// Measuring has its own suite. Here the window is there as soon as there is
// something to show, unless a test holds it back.
let placement: "above" | "below" = "above"
let shown = true
jest.mock("./use-selection-toolbar-geometry", () => {
  const { useEffect } = jest.requireActual<typeof import("react")>("react")
  return {
    useSelectionToolbarGeometry: (candidateId: string | null, onReveal: () => void) => {
      useEffect(() => {
        if (candidateId && shown) onReveal()
        // eslint-disable-next-line react-hooks/exhaustive-deps -- once per selection, as the real one does
      }, [candidateId])
      return {
        shellRef: { current: null },
        capsuleRef: { current: null },
        panelRef: { current: null },
        ghostRef: { current: null },
        placement,
        shown: shown && candidateId !== null,
        remeasure: jest.fn(),
      }
    },
  }
})

import { ENHANCE_MODES } from "@/lib/chat/completion/enhance"
import type { SelectionHostActionDescriptor } from "@/lib/selection/action-layout"
import { REWRITE_MODES, SelectionToolbarView } from "./selection-toolbar-view"

const LAYOUT_PREF = "selectionToolbar.actionLayout.v1"
const candidate = {
  id: "one",
  // Prose on purpose: a short phrase reads as a search term and earns a button
  // of its own, which would tie every test here to the classifier.
  text: "The selected sentence the toolbar is acting on, long enough not to read as a query.",
  sourceApp: "TextEdit",
  sourceTitle: "Draft",
  origin: "accessibility",
  capturedAt: 1,
  truncated: false,
  editable: true,
  replaceCapability: "paste",
}
const tidy: SelectionHostActionDescriptor = {
  id: "acme:tidy",
  title: "Tidy",
  attribution: "Acme",
  input: "text",
  output: "preview",
}

const settle = () => act(async () => {})
const pass = (ms: number) => act(async () => jest.advanceTimersByTime(ms))
const emit = (event: string, payload: unknown = null) =>
  act(async () => listeners.get(`selection://${event}`)!({ payload }))
/** Have the host offer `next`, or nothing. */
async function offer(next: object | null) {
  host.getCurrentSelectionCandidate.mockResolvedValue(next)
  await emit(next ? "candidate" : "dismiss")
  await pass(0)
}
const catalog = (...actions: SelectionHostActionDescriptor[]) =>
  emit("action-catalog", { revision: String(actions.length), actions })
async function chord(shortcutId: string, candidateId = "one") {
  await emit("shortcut", { shortcutId, candidateId })
  await pass(0)
}
async function mount(over: object | null = {}) {
  host.getCurrentSelectionCandidate.mockResolvedValue(over && { ...candidate, ...over })
  const view = render(<SelectionToolbarView />)
  await settle()
  await pass(0)
  return view
}
async function click(
  name: string | RegExp,
  role: "button" | "menuitem" | "menuitemradio" = "button"
) {
  fireEvent.click(screen.getByRole(role, { name }))
  await settle()
}
const row = () =>
  within(screen.getByRole("toolbar"))
    .getAllByRole("button")
    .map((button) => button.getAttribute("aria-label"))
const toolbar = () => screen.queryByTestId("selection-toolbar-capsule")
const controls = (event: string) =>
  host.sendSelectionControl.mock.calls
    .filter(([name]) => name === `selection://${event}`)
    .map(([, payload]) => payload)
const lastRequestId = () => controls("action-request").at(-1).requestId as string
/** Run the plugin action and have it answer with `result`. */
async function generate(result: object, over: object = {}) {
  await catalog(tidy)
  await click("more")
  await click(/Tidy/, "menuitem")
  await emit("action-result", {
    requestId: lastRequestId(),
    candidateId: "one",
    actionId: tidy.id,
    ok: true,
    output: "preview",
    attribution: "Acme",
    result,
    ...over,
  })
}

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  listeners.clear()
  prefs.clear()
  placement = "above"
  shown = true
  for (const mock of Object.values(host)) mock.mockResolvedValue(undefined)
  host.listShortcutChords.mockResolvedValue({ "selection.copy": "alt+shift+1" })
  host.getRegionPickerCapabilitiesFromToolbar.mockResolvedValue({ supported: false })
  host.replaceCurrentSelection.mockResolvedValue({ replaced: true, undoExpiresAt: 1 })
  host.undoSelectionReplacement.mockResolvedValue(true)
})
afterEach(() => jest.useRealTimers())

it("offers every rewrite style there is", () => {
  expect(REWRITE_MODES).toEqual(ENHANCE_MODES)
})

describe("what is on offer", () => {
  it("is nothing without a selection", async () => {
    await mount(null)
    expect(toolbar()).not.toBeInTheDocument()
    await offer(candidate)
    expect(toolbar()).toBeInTheDocument()
    await offer(null)
    expect(toolbar()).not.toBeInTheDocument()
  })

  it("names where the selection came from", async () => {
    await mount()
    expect(screen.getByTestId("selection-toolbar")).toHaveAttribute("title", "TextEdit · Draft")
    await offer({ ...candidate, id: "two", sourceTitle: undefined })
    expect(screen.getByTestId("selection-toolbar")).toHaveAttribute("title", "TextEdit")
  })

  it("keeps the capsule in place from one selection to the next, on the edge Rust pinned", async () => {
    placement = "below"
    await mount()
    const before = toolbar()
    expect(screen.getByTestId("selection-toolbar")).toHaveClass("items-start")
    await offer({ ...candidate, id: "two" })
    expect(toolbar()).toBe(before)
  })

  it("is nothing at all for a password field, whoever contributed the action", async () => {
    host.getRegionPickerCapabilitiesFromToolbar.mockResolvedValue({ supported: true })
    await mount({ sourceSubrole: "AXSecureTextField" })
    await catalog(tidy)
    expect(toolbar()).not.toBeInTheDocument()
    await chord("selection.action:acme:tidy")
    expect(host.sendSelectionControl).not.toHaveBeenCalled()
  })

  it("follows the user's order and leaves out what they turned off", async () => {
    prefs.set(LAYOUT_PREF, { ordered: ["speak", "ask"], hidden: ["translate"], pinned: [] })
    await mount()
    expect(row()).toEqual(["copy", "speak", "ask", "explain", "remember", "rewrite.title"])
  })

  it("says which engine a search goes to (ST66)", async () => {
    prefs.set("selectionToolbar.searchEngine", "duckduckgo")
    await mount({ text: "selection toolbar" })
    expect(screen.getByRole("button", { name: "searchWeb" })).toHaveAccessibleDescription(
      "destinations.search:engines.duckduckgo"
    )
  })
})

describe("the row stays where it is", () => {
  it("puts an action that turns up later in More, whatever the user pinned (ST36)", async () => {
    prefs.set(LAYOUT_PREF, { ordered: [], hidden: [], pinned: ["acme:tidy"] })
    await mount()
    const before = row()
    await catalog(tidy)
    expect(row()).toEqual(before)
    await click("more")
    expect(screen.getByRole("menuitem", { name: /Tidy/ })).toBeInTheDocument()
    await offer({ ...candidate, id: "two" })
    expect(row()).toContain("Tidy")
  })

  it("is complete the first time when it is known before the window shows", async () => {
    prefs.set(LAYOUT_PREF, { ordered: [], hidden: [], pinned: ["acme:tidy"] })
    shown = false
    await mount()
    await catalog(tidy)
    expect(row()).toContain("Tidy")
  })

  it("offers a plugin action only for text it accepts", async () => {
    await mount()
    await catalog(tidy, { ...tidy, id: "acme:short", title: "Short", maxChars: 5 })
    await click("more")
    expect(screen.getByRole("menuitem", { name: /Tidy/ })).toBeInTheDocument()
    expect(screen.queryByRole("menuitem", { name: /Short/ })).not.toBeInTheDocument()
  })
})

describe("pressing a button", () => {
  it("runs a local action, shows the ✓ and leaves", async () => {
    await mount()
    await click("copy")
    expect(host.executeSelectionToolbarAction).toHaveBeenCalledWith(
      "one",
      { kind: "copy" },
      expect.any(String)
    )
    expect(host.finishSelectionToolbar).not.toHaveBeenCalled()
    await pass(420)
    expect(host.finishSelectionToolbar).toHaveBeenCalledWith("one")
  })

  it("waits for the app when the app has the last word", async () => {
    await mount()
    await click("ask")
    const requestId = host.executeSelectionToolbarAction.mock.calls[0][2]
    await emit("accepted", { candidateId: "one", requestId, phase: "received" })
    await pass(5_000)
    expect(host.finishSelectionToolbar).not.toHaveBeenCalled()
    await emit("result", { candidateId: "one", requestId, ok: true })
    expect(host.finishSelectionToolbar).toHaveBeenCalledWith("one")
  })

  it("leaves as soon as another app has been opened", async () => {
    await mount({ text: "https://example.com/page" })
    await click("openLink")
    expect(host.executeSelectionToolbarAction).toHaveBeenCalledWith(
      "one",
      { kind: "openLink", url: "https://example.com/page" },
      expect.any(String)
    )
    expect(host.finishSelectionToolbar).toHaveBeenCalledWith("one")
  })

  it("translates into the usual language, or into one chosen for this text (ST41)", async () => {
    prefs.set("selectionToolbar.translateLocale", "de")
    prefs.set(LAYOUT_PREF, { ordered: [], hidden: [], pinned: ["translate"] })
    await mount()
    await click("translate")
    expect(host.executeSelectionToolbarAction).toHaveBeenLastCalledWith(
      "one",
      { kind: "translate", targetLocale: "de" },
      expect.any(String)
    )
    await offer({ ...candidate, id: "two" })
    await click("chooseLanguage")
    expect(screen.getByRole("menuitemradio", { name: "languages.de" })).toBeChecked()
    await click("languages.ja", "menuitemradio")
    expect(host.executeSelectionToolbarAction).toHaveBeenLastCalledWith(
      "two",
      { kind: "translate", targetLocale: "ja" },
      expect.any(String)
    )
  })

  it("sends a rewrite style and a plugin action to the app", async () => {
    await mount()
    await catalog(tidy)
    await click("more")
    await click(/rewrite.title/, "menuitem")
    await click("rewrite.modes.concise", "menuitem")
    expect(controls("action-request")).toEqual([
      { requestId: expect.any(String), candidateId: "one", actionId: "cognia:rewrite:concise" },
    ])
  })

  it("tries again what failed, and only that", async () => {
    await mount()
    await click("remember")
    const first = host.executeSelectionToolbarAction.mock.calls[0][2]
    await emit("result", { candidateId: "one", requestId: first, ok: false, reason: "timeout" })
    expect(screen.getByRole("alert")).toHaveTextContent("errors.timeout")
    await click("retry")
    expect(host.executeSelectionToolbarAction).toHaveBeenCalledTimes(2)
    expect(host.executeSelectionToolbarAction.mock.calls[1]).toEqual([
      "one",
      { kind: "remember" },
      expect.not.stringMatching(first),
    ])
  })

  it("opens the memory that was just written (ST63)", async () => {
    await mount()
    await click("remember")
    const requestId = host.executeSelectionToolbarAction.mock.calls[0][2]
    await emit("result", { candidateId: "one", requestId, ok: true, outcome: "added" })
    await click("viewMemory")
    expect(controls("action-request")).toEqual([
      expect.objectContaining({ actionId: "cognia:open-memory" }),
    ])
  })

  it("plays, and stops when asked", async () => {
    prefs.set(LAYOUT_PREF, { ordered: [], hidden: [], pinned: ["speak"] })
    await mount()
    await click("speak")
    const requestId = host.executeSelectionToolbarAction.mock.calls[0][2]
    await emit("speech", { candidateId: "one", requestId, playing: true, progress: 0.3 })
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "30")
    await click("stopSpeaking")
    expect(controls("speech-stop")).toEqual([{ candidateId: "one", requestId }])
    expect(host.finishSelectionToolbar).toHaveBeenCalledWith("one")
  })
})

describe("capturing a region", () => {
  beforeEach(() =>
    host.getRegionPickerCapabilitiesFromToolbar.mockResolvedValue({ supported: true })
  )

  it("starts the picker instead of using the text", async () => {
    await mount()
    await click("more")
    await click(/captureRegion/, "menuitem")
    expect(host.startRegionPickerFromToolbar).toHaveBeenCalledTimes(1)
    expect(host.executeSelectionToolbarAction).not.toHaveBeenCalled()
  })

  it.each([
    [
      { code: "permissionRequired", permission: "screenRecording" },
      "errors.captureRegionPermission",
    ],
    [{ code: "busy" }, "errors.captureRegionBusy"],
    [new Error("?"), "errors.generic"],
  ])("explains a refusal", async (refusal, message) => {
    host.startRegionPickerFromToolbar.mockRejectedValue(refusal)
    await mount()
    await click("more")
    await click(/captureRegion/, "menuitem")
    expect(screen.getByRole("alert")).toHaveTextContent(message)
  })

  it("goes when it is switched off while the toolbar is up", async () => {
    await mount()
    await act(async () =>
      listeners.get("region-picker://capabilities")!({ payload: { supported: false } })
    )
    await click("more")
    expect(screen.queryByRole("menuitem", { name: /captureRegion/ })).not.toBeInTheDocument()
  })
})

describe("chords", () => {
  it("do what the button does", async () => {
    await mount()
    await chord("selection.remember")
    expect(host.executeSelectionToolbarAction).toHaveBeenCalledWith(
      "one",
      { kind: "remember" },
      expect.any(String)
    )
  })

  it("run once when they are what summoned the toolbar", async () => {
    await mount({ activationShortcut: "selection.copy" })
    expect(host.executeSelectionToolbarAction).toHaveBeenCalledTimes(1)
  })

  it("never act on a selection that has gone", async () => {
    await mount()
    await chord("selection.copy", "gone")
    expect(host.executeSelectionToolbarAction).not.toHaveBeenCalled()
  })

  it("do nothing for an action that is turned off, in any of its forms (ST31)", async () => {
    prefs.set(LAYOUT_PREF, {
      ordered: [],
      hidden: ["remember", "cognia:rewrite", "acme:tidy"],
      pinned: [],
    })
    await mount()
    await catalog(tidy)
    await chord("selection.remember")
    await chord("selection.action:cognia:rewrite")
    await chord("selection.action:cognia:rewrite:concise")
    await chord("selection.action:acme:tidy")
    expect(host.executeSelectionToolbarAction).not.toHaveBeenCalled()
    expect(host.sendSelectionControl).not.toHaveBeenCalled()
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })

  it("open the choices of an action that has several (ST39)", async () => {
    await mount()
    await chord("selection.action:cognia:rewrite")
    expect(screen.getByRole("menu", { name: "rewrite.title" })).toBeInTheDocument()
    await click("rewrite.modes.improve", "menuitem")
    expect(controls("action-request")).toHaveLength(1)
  })

  it("wait for the plugin actions, and run as soon as they are known", async () => {
    await mount()
    await chord("selection.action:acme:tidy")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    await catalog(tidy)
    await pass(0)
    expect(controls("action-request")).toEqual([expect.objectContaining({ actionId: "acme:tidy" })])
  })

  it("say so when the app never told what the action is", async () => {
    await mount()
    await chord("selection.action:acme:tidy")
    await pass(8_000)
    expect(screen.getByRole("alert")).toHaveTextContent("errors.undelivered")
  })

  it("say why an action is not there for this text", async () => {
    await mount({ text: "https://example.com", origin: "ocr" })
    await catalog(tidy)
    await chord("selection.action:openLink")
    expect(screen.getByRole("alert")).toHaveTextContent("errors.notForSelection")
    expect(host.executeSelectionToolbarAction).not.toHaveBeenCalled()
    await chord("selection.action:captureRegion")
    expect(screen.getByRole("alert")).toHaveTextContent("errors.captureRegionUnavailable")
  })

  it("wait until it is known whether a region can be captured", async () => {
    let answer!: (value: unknown) => void
    host.getRegionPickerCapabilitiesFromToolbar.mockReturnValue(
      new Promise((resolve) => (answer = resolve))
    )
    await mount({ activationShortcut: "selection.action:captureRegion" })
    expect(host.startRegionPickerFromToolbar).not.toHaveBeenCalled()
    await act(async () => answer({ supported: true }))
    await pass(0)
    expect(host.startRegionPickerFromToolbar).toHaveBeenCalledTimes(1)
  })
})

describe("the keyboard", () => {
  const interactive = () => host.setSelectionToolbarInteractive.mock.calls.at(-1)

  it("stays with the document until the user opens something (ST42)", async () => {
    await mount()
    expect(interactive()).toEqual(["one", false])
    expect(document.body).toHaveFocus()
    await click("more")
    expect(interactive()).toEqual(["one", true])
    await emit("escape")
    expect(interactive()).toEqual(["one", false])
  })

  it.each(["selection.showToolbar", "selection.captureClipboard"])(
    "comes to a toolbar summoned with %s",
    async (activationShortcut) => {
      await mount({ activationShortcut })
      expect(interactive()).toEqual(["one", true])
      expect(screen.getByRole("button", { name: "copy" })).toHaveFocus()
    }
  )

  it("does not come to a window that is not there yet", async () => {
    shown = false
    await mount({ activationShortcut: "selection.showToolbar" })
    expect(interactive()).toEqual(["one", false])
  })

  it("closes one thing per Escape, from the top (ST40)", async () => {
    await mount()
    await generate({ kind: "text", text: "Tidier" })
    const press = async () => {
      fireEvent.keyDown(window, { key: "Escape" })
      // The same key press, as Rust heard it.
      await emit("escape")
      await pass(200)
    }
    await press()
    expect(screen.queryByText("Tidier")).not.toBeInTheDocument()
    await click("more")
    await press()
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    await click("remember")
    await press()
    expect(controls("action-cancel")).toHaveLength(1)
    expect(host.finishSelectionToolbar).not.toHaveBeenCalled()
    await press()
    expect(host.finishSelectionToolbar).toHaveBeenCalledTimes(1)
  })
})

it("does not run out of time while the user is on it or it is busy", async () => {
  await mount()
  const kept = () => host.setSelectionToolbarKeepAlive.mock.calls.at(-1)
  expect(kept()).toEqual(["one", false])
  fireEvent.pointerEnter(toolbar()!)
  await settle()
  expect(kept()).toEqual(["one", true])
  fireEvent.pointerLeave(toolbar()!)
  await settle()
  expect(kept()).toEqual(["one", false])
  await click("remember")
  expect(kept()).toEqual(["one", true])
})

it("starts afresh for the next selection", async () => {
  await mount()
  await generate({ kind: "text", text: "Tidier" })
  await offer({ ...candidate, id: "two", truncated: true })
  expect(screen.queryByText("Tidier")).not.toBeInTheDocument()
  expect(toolbar()).toHaveTextContent("truncated")
})

it("asks before a plugin reads the text (ST71)", async () => {
  await mount()
  await catalog(tidy)
  await click("more")
  await click(/Tidy/, "menuitem")
  const actionRequestId = lastRequestId()
  await emit("consent", {
    candidateId: "one",
    actionRequestId,
    promptId: "p1",
    pluginId: "acme",
    pluginName: "Acme",
    actionTitle: "Tidy",
    output: "preview",
  })
  expect(screen.getByRole("alertdialog")).toHaveTextContent(
    `consent.reads.accessibility:${candidate.text.length},TextEdit`
  )
  expect(host.setSelectionToolbarInteractive).toHaveBeenLastCalledWith("one", true)
  await click("consent.allowOnce")
  expect(controls("consent-response")).toEqual([
    { actionRequestId, promptId: "p1", allow: true, persist: false },
  ])
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
})

describe("a generated result", () => {
  const variants = { kind: "variants", variants: ["First", "Second"] }

  it("is shown with who made it, and copied as the variant on screen", async () => {
    await mount()
    await generate(variants)
    expect(screen.getByText("result.attribution:Acme")).toBeInTheDocument()
    await click("result.variant:2")
    expect(screen.getByText("Second")).toBeInTheDocument()
    await click("result.copyResult")
    expect(host.copySelectionActionResult).toHaveBeenCalledWith("one", "Second")
    expect(screen.getByRole("button", { name: "result.copied" })).toBeInTheDocument()
  })

  it("takes the copy chord for itself and holds the others back (ST46)", async () => {
    await mount()
    await generate(variants)
    await chord("selection.remember")
    expect(screen.getByRole("status")).toHaveTextContent("result.shortcutsPaused")
    expect(host.executeSelectionToolbarAction).not.toHaveBeenCalled()
    await chord("selection.copy")
    expect(host.copySelectionActionResult).toHaveBeenCalledWith("one", "First")
    expect(screen.getByText("First")).toBeInTheDocument()
  })

  it("opens in the app as the variant on screen, and stays if that is called off", async () => {
    await mount()
    await generate(variants)
    const resultRequestId = lastRequestId()
    await click("result.variant:2")
    await click("result.openInCognia")
    expect(controls("open-result")).toEqual([
      expect.objectContaining({ candidateId: "one", resultRequestId, variantIndex: 1 }),
    ])
    await click("result.cancel")
    expect(controls("action-cancel")).toHaveLength(1)
    expect(screen.getByText("Second")).toBeInTheDocument()
    await click("result.close")
    expect(screen.queryByText("Second")).not.toBeInTheDocument()
    expect(toolbar()).toBeInTheDocument()
  })

  it("replaces only where the text it came from can be edited", async () => {
    await mount()
    await generate({ kind: "text", text: "Tidier" }, { output: "replace" })
    await click("result.replace")
    expect(host.replaceCurrentSelection).toHaveBeenCalledWith("one", "Tidier")
    await click("result.undo")
    expect(host.undoSelectionReplacement).toHaveBeenCalledWith("one")
    expect(screen.queryByRole("button", { name: "result.undo" })).not.toBeInTheDocument()
  })

  it.each([
    [{ origin: "ocr" }, "ocr"],
    [{ origin: "clipboard" }, "clipboard"],
    [{ editable: false }, "notEditable"],
    [{ replaceCapability: "none" }, "rolloutDisabled"],
  ])("says why it cannot: %j", async (over, reason) => {
    await mount(over)
    await generate({ kind: "text", text: "Tidier" }, { output: "replace" })
    expect(screen.queryByRole("button", { name: "result.replace" })).not.toBeInTheDocument()
    expect(screen.getByText(`result.replaceUnavailable.${reason}`)).toBeInTheDocument()
  })

  it("goes straight in when the user allowed that for the action", async () => {
    await mount()
    await generate(
      { kind: "text", text: "Tidier" },
      { output: "replace", directReplaceAllowed: true }
    )
    expect(host.replaceCurrentSelection).toHaveBeenCalledTimes(1)
  })
})
