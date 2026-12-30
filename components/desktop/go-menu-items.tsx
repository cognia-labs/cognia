"use client"

/**
 * The Go menu's destinations, as menu items.
 *
 * Rendered twice by `TitleBarAppMenu` — into the Menubar and, where that does
 * not fit, into the hamburger's Go submenu — by handing over the matching
 * primitives (`components/shared/menu-kit.tsx`, the kit pattern
 * `components/chat/session-row-menu-items.tsx` uses). Both read the
 * one table in `lib/desktop/go-menu.ts`, which the native menu
 * (`src-tauri/src/menu.rs`) mirrors, so the three Go menus can never offer
 * different destinations or orders.
 *
 * Labels are the rail's (`desktop.guildRail.*`) and so are the icons. No item
 * shows a shortcut: the Go menu has none (⌘1–⌘7 belong to the workbench
 * activities; pinned rail destinations have ⌥1–⌥9).
 */

import { Fragment } from "react"
import { useTranslations } from "next-intl"

import type { MenuKit } from "@/components/shared/menu-kit"
import { GO_MENU_SECTIONS, type GoMenuId } from "@/lib/desktop/go-menu"

export interface GoMenuItemsProps {
  /** `DROPDOWN_MENU_KIT` or `MENUBAR_MENU_KIT` from `components/shared/menu-kit.tsx`. */
  kit: Pick<MenuKit, "Item" | "Separator">
  /** Distinguishes the two renders in test ids (`go-menu-<surface>-<id>`). */
  surface: "menubar" | "dropdown"
  /**
   * The select handler for one destination.
   */
  handlerFor: (id: GoMenuId) => () => void
}

export function GoMenuItems({ kit, surface, handlerFor }: GoMenuItemsProps) {
  // Go-menu labels are full keys: a module's live in its own namespace.
  const tRail = useTranslations()
  const { Item, Separator } = kit
  return (
    <>
      {GO_MENU_SECTIONS.map((section, index) => (
        <Fragment key={section[0]?.id ?? index}>
          {index > 0 ? <Separator /> : null}
          {section.map(({ id, labelKey, Icon }) => (
            <Item key={id} onSelect={handlerFor(id)} data-testid={`go-menu-${surface}-${id}`}>
              <Icon aria-hidden />
              {tRail(labelKey)}
            </Item>
          ))}
        </Fragment>
      ))}
    </>
  )
}
