/** Key names and key events: what callers write, and what Chromium needs to hear. */

const MODIFIERS = {
  ctrl: "Control",
  control: "Control",
  shift: "Shift",
  alt: "Alt",
  opt: "Alt",
  option: "Alt",
  cmd: "Meta",
  command: "Meta",
  meta: "Meta",
  super: "Meta",
  win: "Meta",
  windows: "Meta",
}

const ALIASES = {
  return: "Enter",
  esc: "Escape",
  del: "Delete",
  spacebar: "Space",
  pgup: "PageUp",
  pgdn: "PageDown",
  up: "ArrowUp",
  uparrow: "ArrowUp",
  down: "ArrowDown",
  downarrow: "ArrowDown",
  left: "ArrowLeft",
  leftarrow: "ArrowLeft",
  right: "ArrowRight",
  rightarrow: "ArrowRight",
}

/** `KeyboardEvent.code` → Windows virtual key code, letters and digits aside. */
const VIRTUAL_KEYS = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  NumpadEnter: 13,
  ShiftLeft: 16,
  ShiftRight: 16,
  ControlLeft: 17,
  ControlRight: 17,
  AltLeft: 18,
  AltRight: 18,
  Pause: 19,
  CapsLock: 20,
  Escape: 27,
  Space: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  MetaLeft: 91,
  MetaRight: 92,
  ContextMenu: 93,
  NumpadMultiply: 106,
  NumpadAdd: 107,
  NumpadSubtract: 109,
  NumpadDecimal: 110,
  NumpadDivide: 111,
  Semicolon: 186,
  Equal: 187,
  Comma: 188,
  Minus: 189,
  Period: 190,
  Slash: 191,
  Backquote: 192,
  BracketLeft: 219,
  Backslash: 220,
  BracketRight: 221,
  Quote: 222,
}
for (let n = 1; n <= 24; n++) VIRTUAL_KEYS[`F${n}`] = 111 + n
for (let n = 0; n <= 9; n++) {
  VIRTUAL_KEYS[`Digit${n}`] = 48 + n
  VIRTUAL_KEYS[`Numpad${n}`] = 96 + n
}
for (let n = 65; n <= 90; n++) VIRTUAL_KEYS[`Key${String.fromCharCode(n)}`] = n

const NAMED_KEYS = new Map(
  Object.keys(VIRTUAL_KEYS)
    .filter((code) => !/^(Key|Digit)/.test(code))
    .map((code) => [code.toLowerCase(), code])
)

/**
 * macOS runs these through the app menu or the system key bindings, which a
 * dispatched event never reaches, so the event names the command itself.
 */
const MAC_COMMANDS = {
  "Meta+KeyA": "selectAll",
  "Meta+KeyC": "copy",
  "Meta+KeyX": "cut",
  "Meta+KeyV": "paste",
  "Meta+KeyZ": "undo",
  "Shift+Meta+KeyZ": "redo",
  "Meta+Backspace": "deleteToBeginningOfLine",
  "Meta+ArrowUp": "moveToBeginningOfDocument",
  "Meta+ArrowDown": "moveToEndOfDocument",
  "Meta+ArrowLeft": "moveToLeftEndOfLine",
  "Meta+ArrowRight": "moveToRightEndOfLine",
  "Shift+Meta+ArrowUp": "moveToBeginningOfDocumentAndModifySelection",
  "Shift+Meta+ArrowDown": "moveToEndOfDocumentAndModifySelection",
  "Shift+Meta+ArrowLeft": "moveToLeftEndOfLineAndModifySelection",
  "Shift+Meta+ArrowRight": "moveToRightEndOfLineAndModifySelection",
}

/** The modifier under Playwright's name; an unknown one is left for Playwright to refuse. */
export function modifierName(raw) {
  return MODIFIERS[String(raw).trim().toLowerCase()] ?? String(raw)
}

/**
 * A chord (`ctrl+a`, `shift+Tab`, `esc`) as Playwright spells it. Its own parser
 * is case-sensitive and knows only the full names.
 */
export function keyChord(raw) {
  const chord = String(raw ?? "")
  // `+` is both the separator and a key.
  const main = chord.endsWith("+") ? "+" : chord.slice(chord.lastIndexOf("+") + 1)
  const held = chord
    .slice(0, chord.length - main.length)
    .split("+")
    .filter(Boolean)
  const name = main.trim().toLowerCase()
  const key =
    main.length === 1
      ? main
      : (ALIASES[name] ?? NAMED_KEYS.get(name) ?? MODIFIERS[name] ?? main.trim())
  return [...held.map(modifierName), key].join("+")
}

/**
 * The CDP payload for a key a person pressed on the canvas. Chromium edits,
 * submits and scrolls by virtual key code and text; key and code alone only
 * reach the page's own listeners.
 */
export function keyEventPayload(payload, platform = process.platform) {
  if (payload?.type !== "keyDown" && payload?.type !== "keyUp") return payload
  const { key = "", code = "", modifiers = 0 } = payload
  // A letter follows the layout, every other key its place on the keyboard.
  const virtualKey = /^[a-z]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : VIRTUAL_KEYS[code]
  const event = { ...payload, ...(virtualKey ? { windowsVirtualKeyCode: virtualKey } : {}) }
  if (event.type === "keyUp") return event
  // Alt, Ctrl and Meta make Enter a shortcut instead of a line break.
  if (key === "Enter" && !(modifiers & 7)) event.text = "\r"
  if (!event.text) event.type = "rawKeyDown"
  if (platform === "darwin") {
    const chord = [modifiers & 8 && "Shift", modifiers & 4 && "Meta", code].filter(Boolean)
    const command = !(modifiers & 3) && MAC_COMMANDS[chord.join("+")]
    if (command) event.commands = [command]
  }
  return event
}
