import assert from "node:assert/strict"
import test from "node:test"

import { keyChord, keyEventPayload, modifierName } from "./keyboard.mjs"

test("chords are spelled the way Playwright expects them", () => {
  for (const [written, expected] of [
    ["ctrl+a", "Control+a"],
    ["shift+Tab", "Shift+Tab"],
    ["alt+ArrowLeft", "Alt+ArrowLeft"],
    ["Cmd + Shift + z", "Meta+Shift+z"],
    ["ControlOrMeta+a", "ControlOrMeta+a"],
    ["enter", "Enter"],
    ["esc", "Escape"],
    ["pgdn", "PageDown"],
    ["f5", "F5"],
    ["space", "Space"],
    ["shift", "Shift"],
    ["a", "a"],
    ["A", "A"],
    [" ", " "],
    ["+", "+"],
    ["ctrl++", "Control++"],
    ["Nonsense", "Nonsense"],
  ])
    assert.equal(keyChord(written), expected, written)
  assert.equal(modifierName("option"), "Alt")
  assert.equal(modifierName("ControlOrMeta"), "ControlOrMeta")
})

test("canvas keys carry what Chromium edits and submits by", () => {
  const down = (key, code, modifiers = 0, extra = {}) =>
    keyEventPayload({ type: "keyDown", key, code, modifiers, ...extra }, "linux")
  assert.deepEqual(down("Backspace", "Backspace"), {
    type: "rawKeyDown",
    key: "Backspace",
    code: "Backspace",
    modifiers: 0,
    windowsVirtualKeyCode: 8,
  })
  const enter = down("Enter", "Enter")
  assert.equal(enter.type, "keyDown")
  assert.equal(enter.text, "\r")
  assert.equal(down("Enter", "Enter", 2).text, undefined)
  const letter = down("a", "KeyQ", 0, { text: "a" })
  assert.equal(letter.type, "keyDown")
  assert.equal(letter.windowsVirtualKeyCode, 65)
  assert.equal(down("1", "Numpad1", 0, { text: "1" }).windowsVirtualKeyCode, 97)
  assert.deepEqual(keyEventPayload({ type: "keyUp", key: "Tab", code: "Tab" }, "linux"), {
    type: "keyUp",
    key: "Tab",
    code: "Tab",
    windowsVirtualKeyCode: 9,
  })
})

test("text from an input method is passed on as it is", () => {
  const composed = { type: "char", text: "你好" }
  assert.equal(keyEventPayload(composed), composed)
})

test("macOS shortcuts name their command, on macOS only", () => {
  const selectAll = { type: "keyDown", key: "a", code: "KeyA", modifiers: 4 }
  assert.deepEqual(keyEventPayload(selectAll, "darwin").commands, ["selectAll"])
  assert.equal(keyEventPayload(selectAll, "linux").commands, undefined)
  const redo = { type: "keyDown", key: "z", code: "KeyZ", modifiers: 12 }
  assert.deepEqual(keyEventPayload(redo, "darwin").commands, ["redo"])
  const control = { type: "keyDown", key: "a", code: "KeyA", modifiers: 6 }
  assert.equal(keyEventPayload(control, "darwin").commands, undefined)
})
