import {
  configuredActionShortcutId,
  configuredShortcutActionId,
  defaultSelectionChord,
  SELECTION_ACTIVATION_SHORTCUT_IDS,
  SELECTION_SHORTCUT_DEFAULTS,
} from "./shortcuts"

it("gives every built-in selection shortcut its own default chord", () => {
  const chords = SELECTION_SHORTCUT_DEFAULTS.map((entry) => entry.chord)
  expect(new Set(chords).size).toBe(chords.length)
  expect(defaultSelectionChord("selection.copy")).toBe("alt+shift+1")
  expect(defaultSelectionChord("selection.action:plug:one")).toBeUndefined()
  for (const id of SELECTION_ACTIVATION_SHORTCUT_IDS) {
    expect(defaultSelectionChord(id)).toBeDefined()
  }
})

it("round-trips an action id that contains separators", () => {
  const id = configuredActionShortcutId("plug-a:rewrite:short")
  expect(id).toBe("selection.action:plug-a:rewrite:short")
  expect(configuredShortcutActionId(id)).toBe("plug-a:rewrite:short")
  expect(configuredShortcutActionId("selection.copy")).toBeUndefined()
})
