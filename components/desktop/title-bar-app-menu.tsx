"use client"

/**
 * The Windows / Linux in-window application menu.
 *
 * One table (`lib/desktop/app-menu.ts`), two shapes: a Menubar of top-level
 * triggers where they fit, and a single hamburger with one submenu per menu
 * where they do not (`menubarFolds`). Both render the same nodes through the
 * menu kits (`components/shared/menu-kit.tsx`), so the two can not offer
 * different items, separators or key hints. macOS never mounts this — the
 * native menu (`src-tauri/src/menu.rs`) owns it there.
 */

import { useCallback, useMemo, type ReactNode, type Ref } from "react"
import { useTranslations } from "next-intl"
import { MenuIcon } from "lucide-react"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Menubar, MenubarContent, MenubarMenu, MenubarTrigger } from "@/components/ui/menubar"
import { GoMenuItems } from "@/components/desktop/go-menu-items"
import {
  DROPDOWN_MENU_CHOICE_KIT,
  DROPDOWN_MENU_KIT,
  MENU_CONTENT_PERF,
  MENUBAR_MENU_CHOICE_KIT,
  MENUBAR_MENU_KIT,
  type MenuChoiceKit,
  type MenuKit,
} from "@/components/shared/menu-kit"
import type { AppMenuController } from "@/hooks/desktop/use-app-menu-controller"
import { useAppShortcutLabels } from "@/hooks/shortcuts/use-app-shortcut-label"
import {
  APP_MENU_SHORTCUT_IDS,
  APP_MENUS,
  type AppMenuNode,
  type AppMenuShortcut,
  type AppMenuSpec,
} from "@/lib/desktop/app-menu"
import { cn } from "@/lib/utils"

type Surface = "menubar" | "dropdown"

/** What gives a trigger its width; the ruler below lays out the same. */
const TRIGGER_CLASS = "px-2 text-xs"

/**
 * A menu taller than the window scrolls. The shadcn menubar and submenu
 * contents only clip, which left the end of the Go menu out of reach on a
 * window under 1110px, by wheel and by keyboard.
 */
const SCROLLING_CONTENT: Record<Surface, string> = {
  menubar: cn(
    MENU_CONTENT_PERF,
    "max-h-(--radix-menubar-content-available-height) overflow-x-hidden overflow-y-auto"
  ),
  dropdown: cn(
    MENU_CONTENT_PERF,
    "max-h-(--radix-dropdown-menu-content-available-height) overflow-x-hidden overflow-y-auto"
  ),
}

/**
 * Resolves an {@link AppMenuShortcut} to the text a menu row prints: the
 * effective (possibly rebound) chord for an app shortcut, the fixed label
 * otherwise. Shared with the keyboard-shortcuts dialog so the reference and
 * the menus print the same thing.
 */
export function useAppMenuShortcutText(): (shortcut: AppMenuShortcut | undefined) => string {
  const tMenu = useTranslations("desktop.menu")
  const labels = useAppShortcutLabels(APP_MENU_SHORTCUT_IDS)
  const byId = useMemo(
    () => new Map(APP_MENU_SHORTCUT_IDS.map((id, index) => [id, labels[index]?.label ?? ""])),
    [labels]
  )
  return useCallback(
    (shortcut) => {
      if (!shortcut) return ""
      if ("app" in shortcut) return byId.get(shortcut.app) ?? ""
      return tMenu(`shortcut.${shortcut.label}`)
    },
    [byId, tMenu]
  )
}

function AppMenuNodes({
  menu,
  kit,
  choiceKit,
  surface,
  controller,
}: {
  menu: AppMenuSpec
  kit: MenuKit
  choiceKit: MenuChoiceKit
  surface: Surface
  controller: AppMenuController
}) {
  const tMenu = useTranslations("desktop.menu")
  const shortcutText = useAppMenuShortcutText()
  const { Item, Separator, Sub, SubTrigger, SubContent, Shortcut } = kit
  const { CheckboxItem, RadioGroup, RadioItem } = choiceKit

  const subContentClass = SCROLLING_CONTENT[surface]

  const hint = (text: string): ReactNode => (text ? <Shortcut>{text}</Shortcut> : null)

  const renderNode = (node: AppMenuNode, index: number): ReactNode => {
    switch (node.kind) {
      case "separator":
        return <Separator key={`sep-${index}`} />
      case "goDestinations":
        return (
          <GoMenuItems
            key="go"
            kit={kit}
            surface={surface}
            handlerFor={(id) => () => controller.go(id)}
          />
        )
      case "recentSessions":
        return (
          <Sub key="recent">
            <SubTrigger>{tMenu(node.labelKey)}</SubTrigger>
            <SubContent className={subContentClass}>
              {controller.recentSessions.length === 0 ? (
                <Item disabled>{tMenu("file.recentSessionsEmpty")}</Item>
              ) : (
                controller.recentSessions.map((s) => (
                  <Item key={s.id} onSelect={() => controller.openRecentSession(s.id)}>
                    <span className="max-w-64 truncate">
                      {s.title || tMenu("file.recentSessionUntitled")}
                    </span>
                    {s.workspace ? (
                      <span className="ml-auto max-w-32 truncate pl-4 text-xs text-muted-foreground">
                        {s.workspace}
                      </span>
                    ) : null}
                  </Item>
                ))
              )}
            </SubContent>
          </Sub>
        )
      case "choice": {
        const { value, select } = controller.choice(node.setting)
        return (
          <Sub key={node.setting}>
            <SubTrigger>{tMenu(node.labelKey)}</SubTrigger>
            <SubContent className={subContentClass}>
              <RadioGroup value={value}>
                {node.options.map((option) => (
                  <RadioItem
                    key={option.value}
                    value={option.value}
                    onSelect={() => select(option.value)}
                  >
                    {tMenu(option.labelKey)}
                  </RadioItem>
                ))}
              </RadioGroup>
            </SubContent>
          </Sub>
        )
      }
      case "toggle": {
        const state = controller.state(node.command)
        return (
          <CheckboxItem
            key={node.command}
            checked={state.checked ?? false}
            disabled={state.disabled}
            onCheckedChange={() => controller.run(node.command)}
            data-testid={`app-menu-${surface}-${node.command}`}
          >
            {tMenu(state.labelKey ?? node.labelKey)}
            {hint(shortcutText(node.shortcut))}
          </CheckboxItem>
        )
      }
      case "action": {
        const state = controller.state(node.command)
        return (
          <Item
            key={node.command}
            disabled={state.disabled}
            variant={node.destructive ? "destructive" : undefined}
            onSelect={() => controller.run(node.command)}
            data-testid={`app-menu-${surface}-${node.command}`}
          >
            {tMenu(state.labelKey ?? node.labelKey)}
            {hint(shortcutText(node.shortcut))}
          </Item>
        )
      }
    }
  }

  return <>{menu.items.map(renderNode)}</>
}

/**
 * How wide the menubar would be, whether or not it is drawn: the trigger
 * labels, laid out out of sight with the triggers' own type and padding. The
 * bar measures it to decide the fold, so it can not measure the menubar itself
 * — that one is gone exactly when the answer is needed to bring it back.
 *
 * The labels are generated content: nothing here is text a reader, a screen
 * reader or a search for the menu could find.
 */
export function TitleBarMenubarRuler({
  ref,
  menus = APP_MENUS,
}: {
  ref: Ref<HTMLDivElement>
  menus?: readonly AppMenuSpec[]
}) {
  const tMenu = useTranslations("desktop.menu")
  return (
    <div className="pointer-events-none invisible absolute inset-x-0 top-0 h-0 overflow-hidden">
      <div ref={ref} data-testid="title-bar-menubar-ruler" className="flex w-max">
        {menus.map((menu) => (
          <span
            key={menu.id}
            data-label={tMenu(menu.labelKey)}
            className={cn(TRIGGER_CLASS, "font-medium before:content-[attr(data-label)]")}
          />
        ))}
      </div>
    </div>
  )
}

export function TitleBarAppMenu({
  controller,
  folded,
  menus = APP_MENUS,
}: {
  controller: AppMenuController
  /** One hamburger dropdown instead of a Menubar. */
  folded: boolean
  menus?: readonly AppMenuSpec[]
}) {
  const t = useTranslations("desktop.titleBar")
  const tMenu = useTranslations("desktop.menu")

  if (folded) {
    const { Sub, SubTrigger, SubContent } = DROPDOWN_MENU_KIT
    return (
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={t("openMenus")}
          data-testid="title-bar-hamburger"
          className="flex h-7 w-7 items-center justify-center rounded-sm hover:bg-accent"
        >
          <MenuIcon className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" sideOffset={4} className={cn("w-48", MENU_CONTENT_PERF)}>
          {menus.map((menu) => (
            <Sub key={menu.id}>
              <SubTrigger data-testid={`app-menu-section-${menu.id}`}>
                {tMenu(menu.labelKey)}
              </SubTrigger>
              <SubContent className={cn("w-64", SCROLLING_CONTENT.dropdown)}>
                <AppMenuNodes
                  menu={menu}
                  kit={DROPDOWN_MENU_KIT}
                  choiceKit={DROPDOWN_MENU_CHOICE_KIT}
                  surface="dropdown"
                  controller={controller}
                />
              </SubContent>
            </Sub>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    )
  }

  return (
    <Menubar className="h-7 gap-0 rounded-none border-0 bg-transparent p-0 shadow-none">
      {menus.map((menu) => (
        <MenubarMenu key={menu.id}>
          <MenubarTrigger className={cn(TRIGGER_CLASS, "py-0.5")}>
            {tMenu(menu.labelKey)}
          </MenubarTrigger>
          <MenubarContent className={SCROLLING_CONTENT.menubar}>
            <AppMenuNodes
              menu={menu}
              kit={MENUBAR_MENU_KIT}
              choiceKit={MENUBAR_MENU_CHOICE_KIT}
              surface="menubar"
              controller={controller}
            />
          </MenubarContent>
        </MenubarMenu>
      ))}
    </Menubar>
  )
}
