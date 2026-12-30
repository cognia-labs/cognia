import { readFileSync } from "fs"
import { join } from "path"

import en from "@/i18n/messages/en.json"
import zhCN from "@/i18n/messages/zh-CN.json"

import { NATIVE_MENU_LABEL_KEYS, NATIVE_MENU_LABELS_EVENT } from "./native-menu-labels"

const menuRs = readFileSync(
  join(__dirname, "..", "..", "src-tauri", "src", "menu.rs"),
  "utf8"
).split("#[cfg(test)]")[0]

function lookup(messages: unknown, key: string): unknown {
  return key
    .split(".")
    .reduce<unknown>(
      (node, part) =>
        node && typeof node === "object" ? (node as Record<string, unknown>)[part] : undefined,
      messages
    )
}

const constants = new Map(
  [...menuRs.matchAll(/const (\w+): &str = "([^"]+)";/g)].map((m) => [m[1], m[2]])
)

/** Every item and submenu `menu.rs` builds with a text of its own: `[id, English]`. */
const nativeTexts: [string, string][] = [
  ...[...menuRs.matchAll(/MenuItemBuilder::new\("([^"]+)"\)\s*\.id\(("?)(\w[\w-]*)\2\)/g)].map(
    (m): [string, string] => [m[2] ? m[3] : constants.get(m[3])!, m[1]]
  ),
  ...[...menuRs.matchAll(/SubmenuBuilder::with_id\(\s*handle,\s*"([^"]+)",\s*"([^"]+)"/g)].map(
    (m): [string, string] => [m[1], m[2]]
  ),
]
/** The predefined items it names for relabelling. */
const predefinedIds = [
  ...menuRs.slice(menuRs.indexOf("let predefined")).matchAll(/\("([a-z-]+)", &\w+\)/g),
].map((m) => m[1])

test("speaks the event menu.rs listens for", () => {
  expect(constants.get("LABELS_EVENT")).toBe(NATIVE_MENU_LABELS_EVENT)
})

test("has the text of every native item, and the English one is what menu.rs builds with", () => {
  expect(nativeTexts.length).toBeGreaterThan(30)
  for (const [id, text] of nativeTexts) {
    expect([id, lookup(en, NATIVE_MENU_LABEL_KEYS[id] ?? "")]).toEqual([id, text])
  }
})

test("has the text of every predefined item", () => {
  expect(predefinedIds).toEqual(expect.arrayContaining(["undo", "copy", "minimize", "about"]))
  for (const id of predefinedIds) {
    expect([id, typeof lookup(en, NATIVE_MENU_LABEL_KEYS[id] ?? "")]).toEqual([id, "string"])
  }
})

test("every label is translated", () => {
  for (const [id, key] of Object.entries(NATIVE_MENU_LABEL_KEYS)) {
    expect([id, typeof lookup(zhCN, key)]).toEqual([id, "string"])
  }
})
