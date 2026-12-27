import { CAPTURE_DESKTOP_REGION_COMMAND_ID } from "@/lib/chat/desktop-region-delivery"
import type { SelectionContentType } from "@/lib/selection/classify-selection"

import {
  CAPTURE_REGION_ACTION,
  CAPTURE_REGION_ACTION_ID,
  findAction,
  findActionByShortcutId,
  initialTargetLocale,
  isActionSuppressed,
  pluginActionDestination,
  resolveAvailableActions,
  SELECTION_ACTIONS,
  slotPriority,
  TARGET_LOCALES,
  type SelectionActionId,
} from "./selection-toolbar-actions"

const STABLE_SIX: SelectionActionId[] = ["copy", "explain", "translate", "ask", "remember", "speak"]

function available(
  types: SelectionContentType[],
  candidate: { origin?: string; sourceSubrole?: string } = {},
  contextualEnabled = true
) {
  return resolveAvailableActions({ types, candidate, contextualEnabled }).map((a) => a.id)
}

describe("SELECTION_ACTIONS", () => {
  it("keeps ids and shortcut ids unique", () => {
    const ids = new Set(SELECTION_ACTIONS.map((action) => action.id))
    expect(ids.size).toBe(SELECTION_ACTIONS.length)
    const shortcutIds = SELECTION_ACTIONS.map((a) => a.shortcutId).filter(Boolean)
    expect(new Set(shortcutIds).size).toBe(shortcutIds.length)
  })

  it("gives a chord to exactly the six stable actions and to nothing else", () => {
    // Contextual actions must not own chords: a shortcut that only works when
    // the selection happens to be a URL cannot become a habit, and it would
    // have to be taken from a stable action to exist.
    const withChord = SELECTION_ACTIONS.filter((a) => a.shortcutId).map((a) => a.id)
    expect(withChord).toEqual(STABLE_SIX)
    for (const action of SELECTION_ACTIONS) {
      if (action.requires !== undefined) expect(action.shortcutId).toBeUndefined()
    }
  })

  it("namespaces every shortcut id so the Rust dispatch prefix match reaches it", () => {
    // `shortcuts/registry.rs` routes on `id.starts_with("selection.")`.
    for (const action of SELECTION_ACTIONS) {
      if (action.shortcutId) expect(action.shortcutId.startsWith("selection.")).toBe(true)
    }
  })

  it("splits the actions into the four feedback modes the toolbar renders", () => {
    const byMode = (mode: string) =>
      SELECTION_ACTIONS.filter((action) => action.mode === mode).map((action) => action.id)
    expect(byMode("local")).toEqual(["copy"])
    expect(byMode("handoff")).toEqual(["explain", "translate", "ask", "convertUnit"])
    expect(byMode("await")).toEqual(["remember", "speak"])
    // `launch` hands off outside Cognia: neither we nor the main window come
    // forward, so it is the first mode where "stays open" is not simply the
    // inverse of "focuses main".
    expect(byMode("launch")).toEqual(["openLink", "composeEmail", "searchWeb"])
  })

  it("gives the locale picker to translate alone", () => {
    const withPicker = SELECTION_ACTIONS.filter((action) => action.hasLocalePicker)
    expect(withPicker.map((action) => action.id)).toEqual(["translate"])
  })

  it("looks actions up by id and by shortcut id", () => {
    expect(findAction("speak")?.shortcutId).toBe("selection.speak")
    expect(findActionByShortcutId("selection.remember")?.id).toBe("remember")
    expect(findActionByShortcutId("tray.show")).toBeUndefined()
  })

  // The region picker's entry ignores the selected text, so it is no text
  // action: it joins the toolbar only where the picker is supported.
  it("keeps capture region out of the text actions but finds it by id", () => {
    expect(SELECTION_ACTIONS.map((action) => action.id)).not.toContain(CAPTURE_REGION_ACTION_ID)
    expect(findAction(CAPTURE_REGION_ACTION_ID)).toBe(CAPTURE_REGION_ACTION)
    expect(CAPTURE_REGION_ACTION).toMatchObject({ mode: "handoff", labelKey: "captureRegion" })
    // One binding for the app-wide command and the toolbar's button.
    expect(CAPTURE_REGION_ACTION.shortcutId).toBe(CAPTURE_DESKTOP_REGION_COMMAND_ID)
    expect(findActionByShortcutId(CAPTURE_REGION_ACTION.shortcutId)).toBeUndefined()
    expect(available(["url", "email"])).not.toContain(CAPTURE_REGION_ACTION_ID)
  })

  it("never resolves a missing shortcut id to a contextual action", () => {
    // Without the guard this would match the first row whose shortcutId is
    // also undefined — i.e. `openLink`.
    expect(findActionByShortcutId(undefined)).toBeUndefined()
    expect(findActionByShortcutId("")).toBeUndefined()
  })
})

describe("resolveAvailableActions", () => {
  it("offers exactly the stable six when nothing matches", () => {
    expect(available([])).toEqual(STABLE_SIX)
  })

  it("adds matched contextual actions at the tail without dropping an everyday one", () => {
    expect(available(["url", "measurement"])).toEqual([...STABLE_SIX, "openLink", "convertUnit"])
  })

  it("leaves contextual actions out when they are switched off", () => {
    expect(available(["url", "measurement"], {}, false)).toEqual(STABLE_SIX)
  })

  it("offers nothing at all for a password field", () => {
    expect(available(["term"], { sourceSubrole: "AXSecureTextField" })).toEqual([])
  })

  it("withholds link and email actions from OCR text but keeps search", () => {
    // An OCR'd domain is the string most likely to be misread, and opening it
    // acts on the mistake. Searching for it cannot hurt.
    expect(available(["url"], { origin: "ocr" })).toEqual(STABLE_SIX)
    expect(available(["email"], { origin: "ocr" })).toEqual(STABLE_SIX)
    expect(available(["term"], { origin: "ocr" })).toContain("searchWeb")
  })
})

describe("slotPriority", () => {
  const translate = SELECTION_ACTIONS.find((a) => a.id === "translate")!
  const explain = SELECTION_ACTIONS.find((a) => a.id === "explain")!

  it("puts translating ahead of explaining for foreign text only", () => {
    expect(slotPriority(translate, ["foreignLanguage"])).toBeLessThan(
      slotPriority(explain, ["foreignLanguage"])
    )
    expect(slotPriority(translate, ["term"])).toBeGreaterThan(slotPriority(explain, ["term"]))
  })
})

describe("destinations", () => {
  it("tells a draft, a model run and a plugin run apart", () => {
    const byDestination = (destination: string) =>
      SELECTION_ACTIONS.filter((a) => a.destination === destination).map((a) => a.id)
    expect(byDestination("draft")).toEqual(["explain", "translate", "ask", "convertUnit"])
    expect(byDestination("memory")).toEqual(["remember"])
    expect(pluginActionDestination("copy")).toBe("pluginClipboard")
    expect(pluginActionDestination("preview")).toBe("pluginResult")
    expect(pluginActionDestination("replace")).toBe("pluginResult")
    expect(pluginActionDestination("status")).toBe("pluginBackground")
  })
})

describe("isActionSuppressed", () => {
  const openLink = SELECTION_ACTIONS.find((a) => a.id === "openLink")!
  const searchWeb = SELECTION_ACTIONS.find((a) => a.id === "searchWeb")!
  const copy = SELECTION_ACTIONS.find((a) => a.id === "copy")!

  it("suppresses everything for a secure text field", () => {
    for (const action of [openLink, searchWeb, copy]) {
      expect(isActionSuppressed(action, { sourceSubrole: "AXSecureTextField" })).toBe(true)
    }
  })

  it("suppresses only the acting-on-it actions for OCR text", () => {
    expect(isActionSuppressed(openLink, { origin: "ocr" })).toBe(true)
    expect(isActionSuppressed(searchWeb, { origin: "ocr" })).toBe(false)
    expect(isActionSuppressed(copy, { origin: "ocr" })).toBe(false)
  })

  it("suppresses nothing for an ordinary accessibility selection", () => {
    expect(isActionSuppressed(openLink, { origin: "accessibility" })).toBe(false)
  })
})

describe("initialTargetLocale", () => {
  it("maps any Chinese tag to Simplified Chinese", () => {
    expect(initialTargetLocale("zh-CN")).toBe("zh-CN")
    expect(initialTargetLocale("zh-TW")).toBe("zh-CN")
    expect(initialTargetLocale("ZH")).toBe("zh-CN")
  })

  it("keeps a supported base language", () => {
    expect(initialTargetLocale("ja-JP")).toBe("ja")
    expect(initialTargetLocale("de")).toBe("de")
  })

  it("falls back to English for anything unsupported", () => {
    expect(initialTargetLocale("pt-BR")).toBe("en")
    expect(initialTargetLocale("")).toBe("en")
  })

  it("only ever returns a locale the picker offers", () => {
    for (const input of ["zh-TW", "ja-JP", "pt-BR", "fr-CA", ""]) {
      expect(TARGET_LOCALES).toContain(initialTargetLocale(input))
    }
  })
})

it("keeps every built-in descriptor host-local while allowing runtime ids", () => {
  for (const action of SELECTION_ACTIONS) {
    expect(action.labelKey).toBe(action.id)
    expect(action.attribution).toBeUndefined()
    expect(action.isMore).toBeUndefined()
  }
})
