/**
 * The native menu's text, in the app's language.
 *
 * `src-tauri/src/menu.rs` builds the menu before any page has loaded, in
 * English. The words belong to the in-window menu's table and the navigation
 * catalog, so instead of a second set in Rust the renderer sends its own once
 * it knows the language, and again whenever that changes
 * (`hooks/desktop/use-native-menu-labels.ts`).
 */

import { APP_MENUS } from "@/lib/desktop/app-menu"
import { GO_MENU_SECTIONS } from "@/lib/desktop/go-menu"

/** `LABELS_EVENT` in `src-tauri/src/menu.rs`; the payload is `{ [item id]: text }`. */
export const NATIVE_MENU_LABELS_EVENT = "native-menu://labels"

const MENU = "desktop.menu"

/** The full i18n key of every native item and submenu, by its id in `menu.rs`. */
export const NATIVE_MENU_LABEL_KEYS: Readonly<Record<string, string>> = (() => {
  const keys: Record<string, string> = {
    // Native-only items: the in-window title bar has a button for the first and
    // nothing for the second.
    "toggle-right-sidebar": "desktop.titleBar.layout.toggleRightSidebar",
    "toggle-devtools": `${MENU}.view.toggleDevtools`,
  }
  for (const menu of APP_MENUS) {
    keys[`menu-${menu.id}`] = `${MENU}.${menu.labelKey}`
    for (const node of menu.items) {
      if (node.kind === "action" || node.kind === "toggle") {
        keys[node.command] = `${MENU}.${node.labelKey}`
      } else if (node.kind === "choice") {
        keys[`menu-${node.setting}`] = `${MENU}.${node.labelKey}`
        for (const option of node.options) {
          keys[`${node.setting}-${option.value.toLowerCase()}`] = `${MENU}.${option.labelKey}`
        }
      }
    }
  }
  for (const item of GO_MENU_SECTIONS.flat()) keys[item.id] = item.labelKey
  return keys
})()
