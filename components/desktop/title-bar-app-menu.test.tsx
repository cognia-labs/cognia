/**
 * @jest-environment jsdom
 */
import { act, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}))

// Effective chords come from the shared label hook; pinned here so the hint a
// row prints is deterministic.
jest.mock("@/hooks/shortcuts/use-app-shortcut-label", () => ({
  useAppShortcutLabels: (ids: readonly string[]) =>
    ids.map((id) => ({
      label: id === "app.commandPalette.toggle" ? "Ctrl+K" : "",
      aria: undefined,
    })),
}))

import type { AppMenuController } from "@/hooks/desktop/use-app-menu-controller"
import { APP_MENUS, type AppMenuSpec } from "@/lib/desktop/app-menu"
import { TitleBarAppMenu, TitleBarMenubarRuler } from "./title-bar-app-menu"

function makeController(overrides: Partial<AppMenuController> = {}): AppMenuController {
  return {
    run: jest.fn(),
    state: () => ({}),
    choice: () => ({ value: "system", select: jest.fn() }),
    recentSessions: [],
    openRecentSession: jest.fn(),
    go: jest.fn(),
    ...overrides,
  }
}

/** Radix opens a submenu from the keyboard reliably under jsdom; a click toggles it. */
async function openSubmenu(user: ReturnType<typeof userEvent.setup>, label: string) {
  const trigger = await screen.findByText(label)
  act(() => trigger.focus())
  await user.keyboard("{ArrowRight}")
}

const VIEW: AppMenuSpec[] = [APP_MENUS.find((m) => m.id === "view")!]

test("the Menubar draws one trigger per menu", () => {
  render(<TitleBarAppMenu controller={makeController()} folded={false} />)
  for (const menu of APP_MENUS) {
    expect(screen.getByText(`desktop.menu.${menu.labelKey}`)).toBeInTheDocument()
  }
  expect(screen.queryByTestId("title-bar-hamburger")).toBeNull()
})

// Laid out flat, the eight menus were 77 rows and three screens tall.
test("folded, the hamburger opens one submenu per menu", async () => {
  const controller = makeController()
  const user = userEvent.setup()
  render(<TitleBarAppMenu controller={controller} folded />)
  await user.click(screen.getByTestId("title-bar-hamburger"))
  const content = await screen.findByRole("menu")
  expect(within(content).getAllByRole("menuitem")).toHaveLength(APP_MENUS.length)

  await openSubmenu(user, "desktop.menu.go.label")
  await user.click(await screen.findByTestId("go-menu-dropdown-go-scheduler"))
  expect(controller.go).toHaveBeenCalledWith("go-scheduler")
})

// The kits clip what does not fit. The Go menu is 1070px tall, so on a 600px
// window its last 16 rows could not be reached by wheel or by keyboard.
test("every menu scrolls inside the window instead of being cut off", async () => {
  const go = [APP_MENUS.find((m) => m.id === "go")!]
  const user = userEvent.setup()
  const { unmount } = render(
    <TitleBarAppMenu controller={makeController()} folded={false} menus={go} />
  )
  await user.click(screen.getByText("desktop.menu.go.label"))
  const menubarMenu = await screen.findByRole("menu")
  expect(menubarMenu).toHaveClass(
    "max-h-(--radix-menubar-content-available-height)",
    "overflow-y-auto"
  )
  unmount()

  render(<TitleBarAppMenu controller={makeController()} folded menus={go} />)
  await user.click(screen.getByTestId("title-bar-hamburger"))
  await openSubmenu(user, "desktop.menu.go.label")
  const submenu = (await screen.findByTestId("go-menu-dropdown-go-scheduler")).closest(
    "[role='menu']"
  )
  expect(submenu).toHaveClass(
    "max-h-(--radix-dropdown-menu-content-available-height)",
    "overflow-y-auto"
  )
})

test("the ruler carries every trigger's label where nothing can read or find it", () => {
  render(<TitleBarMenubarRuler ref={null} />)
  const ruler = screen.getByTestId("title-bar-menubar-ruler")
  expect([...ruler.children].map((el) => el.getAttribute("data-label"))).toEqual(
    APP_MENUS.map((menu) => `desktop.menu.${menu.labelKey}`)
  )
  expect(ruler).toHaveTextContent("")
})

test("selecting an item runs its command through the controller", async () => {
  const controller = makeController()
  const user = userEvent.setup()
  render(<TitleBarAppMenu controller={controller} folded={false} menus={VIEW} />)
  await user.click(screen.getByText("desktop.menu.view.label"))
  await user.click(await screen.findByTestId("app-menu-menubar-reload"))
  expect(controller.run).toHaveBeenCalledWith("reload")
})

test("app shortcuts print their effective chord, fixed accelerators their label", async () => {
  const user = userEvent.setup()
  render(<TitleBarAppMenu controller={makeController()} folded={false} menus={VIEW} />)
  await user.click(screen.getByText("desktop.menu.view.label"))
  expect(await screen.findByTestId("app-menu-menubar-command-palette")).toHaveTextContent("Ctrl+K")
  expect(screen.getByTestId("app-menu-menubar-reload")).toHaveTextContent(
    "desktop.menu.shortcut.cmdOrCtrlR"
  )
  // An unbound app chord prints nothing rather than an empty hint.
  expect(screen.getByTestId("app-menu-menubar-zoom-in").textContent).toBe(
    "desktop.menu.view.zoomIn"
  )
})

test("toggles reflect the controller's state and run on change", async () => {
  const controller = makeController({
    state: (command) =>
      command === "toggle-sidebar"
        ? { checked: true }
        : command === "toggle-guild-rail"
          ? { checked: false }
          : {},
  })
  const user = userEvent.setup()
  render(<TitleBarAppMenu controller={controller} folded={false} menus={VIEW} />)
  await user.click(screen.getByText("desktop.menu.view.label"))
  const sidebar = await screen.findByTestId("app-menu-menubar-toggle-sidebar")
  expect(sidebar).toHaveAttribute("aria-checked", "true")
  const rail = screen.getByTestId("app-menu-menubar-toggle-guild-rail")
  expect(rail).toHaveAttribute("aria-checked", "false")
  await user.click(sidebar)
  expect(controller.run).toHaveBeenCalledWith("toggle-sidebar")
})

test("a stateful label replaces the table's label", async () => {
  const windowMenu = [APP_MENUS.find((m) => m.id === "window")!]
  const controller = makeController({
    state: (command) => (command === "toggle-maximize" ? { labelKey: "window.restore" } : {}),
  })
  const user = userEvent.setup()
  render(<TitleBarAppMenu controller={controller} folded={false} menus={windowMenu} />)
  await user.click(screen.getByText("desktop.menu.window.label"))
  expect(await screen.findByTestId("app-menu-menubar-toggle-maximize")).toHaveTextContent(
    "desktop.menu.window.restore"
  )
})

test("disabled commands render disabled", async () => {
  const terminalMenu = [APP_MENUS.find((m) => m.id === "terminal")!]
  const controller = makeController({
    state: (command) => (command === "toggle-ai-shell" ? { disabled: true } : {}),
  })
  const user = userEvent.setup()
  render(<TitleBarAppMenu controller={controller} folded={false} menus={terminalMenu} />)
  await user.click(screen.getByText("desktop.menu.terminal.label"))
  expect(await screen.findByTestId("app-menu-menubar-toggle-ai-shell")).toHaveAttribute(
    "aria-disabled",
    "true"
  )
})

test("the kill switch is drawn as destructive", async () => {
  const tools = [APP_MENUS.find((m) => m.id === "tools")!]
  const user = userEvent.setup()
  render(<TitleBarAppMenu controller={makeController()} folded={false} menus={tools} />)
  await user.click(screen.getByText("desktop.menu.tools.label"))
  expect(await screen.findByTestId("app-menu-menubar-automation-kill-switch")).toHaveAttribute(
    "data-variant",
    "destructive"
  )
})

test("Go destinations dispatch through the controller", async () => {
  const go = [APP_MENUS.find((m) => m.id === "go")!]
  const controller = makeController()
  const user = userEvent.setup()
  render(<TitleBarAppMenu controller={controller} folded={false} menus={go} />)
  await user.click(screen.getByText("desktop.menu.go.label"))
  await user.click(await screen.findByTestId("go-menu-menubar-go-scheduler"))
  expect(controller.go).toHaveBeenCalledWith("go-scheduler")
})

test("theme choices check the current value and select through the controller", async () => {
  const select = jest.fn()
  const controller = makeController({
    choice: (setting) => ({ value: setting === "theme" ? "dark" : "en", select }),
  })
  const user = userEvent.setup()
  render(<TitleBarAppMenu controller={controller} folded={false} menus={VIEW} />)
  await user.click(screen.getByText("desktop.menu.view.label"))
  await openSubmenu(user, "desktop.menu.view.theme")
  const dark = await screen.findByRole("menuitemradio", { name: "desktop.menu.view.themeDark" })
  expect(dark).toHaveAttribute("aria-checked", "true")
  await user.click(screen.getByRole("menuitemradio", { name: "desktop.menu.view.themeLight" }))
  expect(select).toHaveBeenCalledWith("light")
})

test("recent sessions list in File, with an empty-state row", async () => {
  const file = [APP_MENUS.find((m) => m.id === "file")!]
  const controller = makeController({
    recentSessions: [
      { id: "s-1", title: "Refactor the parser" },
      { id: "s-2", title: "", workspace: "Side project" },
    ],
  })
  const user = userEvent.setup()
  const { unmount } = render(
    <TitleBarAppMenu controller={controller} folded={false} menus={file} />
  )
  await user.click(screen.getByText("desktop.menu.file.label"))
  await openSubmenu(user, "desktop.menu.file.recentSessions")
  // One from another workspace says so: picking it switches to that one.
  const untitled = await screen.findByText("desktop.menu.file.recentSessionUntitled")
  expect(untitled.closest("[role='menuitem']")).toHaveTextContent("Side project")
  await user.click(await screen.findByText("Refactor the parser"))
  expect(controller.openRecentSession).toHaveBeenCalledWith("s-1")
  unmount()

  render(<TitleBarAppMenu controller={makeController()} folded={false} menus={file} />)
  await user.click(screen.getByText("desktop.menu.file.label"))
  await openSubmenu(user, "desktop.menu.file.recentSessions")
  expect(await screen.findByText("desktop.menu.file.recentSessionsEmpty")).toBeInTheDocument()
})
