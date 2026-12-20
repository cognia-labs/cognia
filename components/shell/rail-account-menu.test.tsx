/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { TooltipProvider } from "@/components/ui/tooltip"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join(",")}` : key,
}))

const routerPush = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPush, replace: jest.fn(), back: jest.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}))

const toastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...a: unknown[]) => toastError(...a) } }))

let theme = "system"
const setTheme = jest.fn((next: string) => {
  theme = next
})
jest.mock("next-themes", () => ({
  useTheme: () => ({ theme, setTheme }),
}))

const save = jest.fn(async () => {})
jest.mock("@/stores/settings", () => ({
  useSettingsStore: <T,>(selector: (s: { save: typeof save }) => T): T => selector({ save }),
}))

const lock = jest.fn(async () => {})
let activeAccount: {
  id: string
  displayName: string
  avatarDataUrl?: string
  protection?: "device" | "password"
  rememberOnDevice?: boolean
} | null = {
  id: "a-1",
  displayName: "Irma Salazar",
}
jest.mock("@/stores/account/account-store", () => ({
  selectActiveAccount: (s: unknown) => (s as { activeAccount: unknown }).activeAccount,
  useAccountStore: <T,>(selector: (s: Record<string, unknown>) => T): T =>
    selector({ activeAccount, lock }),
}))

let identity = {
  displayName: null as string | null,
  email: null as string | null,
  standing: "local" as "local" | "cloud" | "org",
  needsReauth: false,
  usagePercent: null as number | null,
}
const useSidebarIdentity = jest.fn((_active: boolean) => identity)
jest.mock("@/hooks/shell/use-sidebar-identity", () => ({
  useSidebarIdentity: (active: boolean) => useSidebarIdentity(active),
}))

const requestCloudSignInMock = jest.fn()
jest.mock("@/lib/identity/sign-in-request", () => ({
  requestCloudSignIn: (localAccountId: string) => requestCloudSignInMock(localAccountId),
}))
jest.mock("@/components/account/account-manage-dialog", () => ({
  AccountManageDialog: ({ open, initialTab }: { open: boolean; initialTab?: string }) =>
    open ? <div data-testid="manage-dialog" data-initial-tab={initialTab ?? "default"} /> : null,
}))
jest.mock("@/components/account/runtime-target-menu-section", () => ({
  RuntimeTargetMenuSection: () => <div data-testid="runtime-targets" />,
}))
jest.mock("@/components/shell/sidebar-org-section", () => ({
  SidebarOrgSection: ({ localAccountId, open }: { localAccountId: string; open: boolean }) => (
    <div data-testid="org-section" data-account={localAccountId} data-open={String(open)} />
  ),
}))

import { RailAccountMenu } from "./rail-account-menu"
import { OverlaySideContext } from "./rail-overlay-side"
import { SidebarRow } from "./sidebar-row"
import { SidebarRowsScope } from "./sidebar-row-roving"

function renderMenu() {
  return render(
    <TooltipProvider>
      <RailAccountMenu />
    </TooltipProvider>
  )
}

function open() {
  renderMenu()
  fireEvent.click(screen.getByTestId("rail-account"))
  return screen.findByTestId("rail-account-menu")
}

beforeEach(() => {
  routerPush.mockReset()
  toastError.mockReset()
  lock.mockClear()
  setTheme.mockClear()
  save.mockClear()
  theme = "system"
  activeAccount = { id: "a-1", displayName: "Irma Salazar" }
  identity = {
    displayName: null,
    email: null,
    standing: "local",
    needsReauth: false,
    usagePercent: null,
  }
})

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
})

describe("RailAccountMenu — the avatar", () => {
  it("names the local profile and says where it stands", () => {
    renderMenu()
    const avatar = screen.getByTestId("rail-account")
    expect(avatar).toHaveAccessibleName("menuAria:Irma Salazar")
    expect(avatar).toHaveAccessibleDescription("standingLocal")
    expect(avatar).toHaveAttribute("data-standing", "local")
    expect(screen.getByTestId("rail-account-avatar")).toHaveTextContent("I")
  })

  it("a bound profile is named by the cloud identity, not the local one", () => {
    identity = { ...identity, displayName: "Ada Lovelace", email: "ada@x.dev", standing: "cloud" }
    renderMenu()
    const avatar = screen.getByTestId("rail-account")
    expect(avatar).toHaveAccessibleName("menuAria:Ada Lovelace")
    expect(avatar).toHaveAccessibleDescription("ada@x.dev")
  })

  it("an organization membership is its own standing", () => {
    identity = { ...identity, displayName: "Ada", standing: "org" }
    renderMenu()
    expect(screen.getByTestId("rail-account")).toHaveAccessibleDescription("standingOrg")
  })

  it("marks a lapsed cloud binding on the avatar, and only then", () => {
    const { unmount } = renderMenu()
    expect(screen.queryByTestId("rail-account-reauth")).toBeNull()
    unmount()
    identity = { ...identity, standing: "cloud", needsReauth: true }
    renderMenu()
    expect(screen.getByTestId("rail-account-reauth")).toBeInTheDocument()
  })

  it("shows the profile picture when there is one", () => {
    activeAccount = { id: "a-1", displayName: "Irma", avatarDataUrl: "data:image/png;base64,AA" }
    renderMenu()
    expect(screen.getByTestId("rail-account-avatar").querySelector("img")).toHaveAttribute(
      "src",
      "data:image/png;base64,AA"
    )
  })

  it("falls back to a named empty state when there is no profile at all", () => {
    activeAccount = null
    renderMenu()
    expect(screen.getByTestId("rail-account")).toHaveAccessibleName("menuAria:noProfile")
  })

  it("joins the rail's roving focus as one of its buttons", () => {
    render(
      <TooltipProvider>
        <SidebarRowsScope>
          <SidebarRow active onClick={() => {}} icon={<span />} label="Here" testId="here" />
          <RailAccountMenu />
        </SidebarRowsScope>
      </TooltipProvider>
    )
    // In a scope, a button that is not the active destination is reached
    // with the arrows rather than its own tab stop…
    const avatar = screen.getByTestId("rail-account")
    expect(avatar).toHaveAttribute("tabindex", "-1")
    // …and the arrows do reach it.
    const here = screen.getByTestId("here")
    here.focus()
    fireEvent.keyDown(here, { key: "ArrowDown" })
    expect(avatar).toHaveFocus()
  })

  it("opens its menu inward from a right-docked rail", async () => {
    render(
      <TooltipProvider>
        <OverlaySideContext.Provider value="left">
          <RailAccountMenu />
        </OverlaySideContext.Provider>
      </TooltipProvider>
    )
    fireEvent.click(screen.getByTestId("rail-account"))
    expect(await screen.findByTestId("rail-account-menu")).toHaveAttribute("data-side", "left")
  })
})

describe("RailAccountMenu — the menu", () => {
  it("reads the usage only while the menu is open", async () => {
    useSidebarIdentity.mockClear()
    renderMenu()
    expect(useSidebarIdentity).toHaveBeenLastCalledWith(false)
    fireEvent.click(screen.getByTestId("rail-account"))
    await screen.findByTestId("rail-account-menu")
    expect(useSidebarIdentity).toHaveBeenLastCalledWith(true)
  })

  it("heads the menu with the same picture the avatar shows", async () => {
    activeAccount = { id: "a-1", displayName: "Irma", avatarDataUrl: "data:image/png;base64,AA" }
    await open()
    expect(screen.getByTestId("rail-account-menu-avatar").querySelector("img")).toHaveAttribute(
      "src",
      "data:image/png;base64,AA"
    )
  })

  it("says the name in the menu is the local profile's while no cloud name is known", async () => {
    identity = { ...identity, standing: "cloud", needsReauth: true }
    await open()
    const name = screen.getByTestId("rail-account-menu-name")
    expect(name).toHaveAttribute("data-name-source", "local-profile")
    expect(name).toHaveAttribute("title", "nameSourceLocal")
    expect(name).toHaveTextContent("Irma Salazar")
  })

  it("says the name in the menu is the cloud account's when the session names one", async () => {
    identity = { ...identity, displayName: "Ada Lovelace", standing: "cloud" }
    await open()
    const name = screen.getByTestId("rail-account-menu-name")
    expect(name).toHaveAttribute("data-name-source", "cloud")
    expect(name).toHaveAttribute("title", "nameSourceCloud")
  })

  it("offers the organization block only to a profile bound to an org", async () => {
    await open()
    expect(screen.queryByTestId("org-section")).toBeNull()
  })

  it("hands the organization block the active profile while the menu is open", async () => {
    identity = { ...identity, displayName: "Ada", standing: "org" }
    await open()
    const section = screen.getByTestId("org-section")
    expect(section).toHaveAttribute("data-account", "a-1")
    expect(section).toHaveAttribute("data-open", "true")
  })

  it("shows what is left rather than what is spent, and lands on the usage section", async () => {
    identity = { ...identity, usagePercent: 45 }
    await open()
    const usage = screen.getByTestId("rail-account-usage")
    expect(usage).toHaveTextContent("usageLeft:55")
    fireEvent.click(usage)
    expect(routerPush).toHaveBeenCalledWith("/settings?section=subscription")
  })

  it("drops the usage row entirely when nothing on the install is measured", async () => {
    await open()
    expect(screen.queryByTestId("rail-account-usage")).toBeNull()
  })

  it("launches the unified cloud sign-in card directly while the profile is local", async () => {
    requestCloudSignInMock.mockClear()
    await open()
    fireEvent.click(screen.getByTestId("rail-account-sign-in"))
    expect(requestCloudSignInMock).toHaveBeenCalledWith("a-1")
    expect(screen.queryByTestId("manage-dialog")).toBeNull()
    expect(routerPush).not.toHaveBeenCalled()
  })

  it("offers sign-in again once a cloud binding has lapsed", async () => {
    identity = { ...identity, standing: "cloud", needsReauth: true }
    await open()
    expect(screen.getByTestId("rail-account-sign-in")).toBeInTheDocument()
  })

  it("drops the sign-in row once the profile is bound", async () => {
    identity = { ...identity, displayName: "Ada", standing: "cloud" }
    await open()
    expect(screen.queryByTestId("rail-account-sign-in")).toBeNull()
  })

  it("opens the profile manager in place rather than routing away", async () => {
    await open()
    fireEvent.click(screen.getByTestId("rail-account-manage"))
    expect(await screen.findByTestId("manage-dialog")).toHaveAttribute(
      "data-initial-tab",
      "default"
    )
    expect(routerPush).not.toHaveBeenCalled()
  })

  it("carries the Host section", async () => {
    await open()
    expect(screen.getByTestId("runtime-targets")).toBeInTheDocument()
  })

  // ADR-0270 §2: the gear beside the avatar and ⌘, are the two settings doors;
  // the pet has its own doors (⌘K, quick actions, Settings → Pet).
  it("repeats neither Settings nor the desktop pet", async () => {
    await open()
    const menu = screen.getByTestId("rail-account-menu")
    expect(menu).not.toHaveTextContent("settings")
    expect(menu).not.toHaveTextContent("showPet")
  })

  it("shows the current theme as the checked choice and switches it", async () => {
    theme = "dark"
    await open()
    expect(screen.getByRole("radiogroup", { name: "themeAria" })).toBeInTheDocument()
    expect(screen.getByTestId("rail-account-theme-dark")).toHaveAttribute("aria-checked", "true")
    expect(screen.getByTestId("rail-account-theme-light")).toHaveAttribute("aria-checked", "false")
    fireEvent.click(screen.getByTestId("rail-account-theme-light"))
    expect(setTheme).toHaveBeenCalledWith("light")
    // The write is what survives the settings sync re-applying the theme.
    expect(save).toHaveBeenCalledWith({ theme: "light" })
  })

  it("reads an unknown theme value as System", async () => {
    theme = "sepia"
    await open()
    expect(screen.getByTestId("rail-account-theme-system")).toHaveAttribute("aria-checked", "true")
  })

  it("locks the vault, which is what signing out means here", async () => {
    await open()
    fireEvent.click(screen.getByTestId("rail-account-lock"))
    await waitFor(() => expect(lock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByTestId("rail-account-menu")).toBeNull())
  })

  it("surfaces a refused lock instead of closing over it", async () => {
    lock.mockRejectedValueOnce(new Error("vault busy"))
    await open()
    fireEvent.click(screen.getByTestId("rail-account-lock"))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("vault busy"))
    expect(screen.getByTestId("rail-account-menu")).toBeInTheDocument()
  })

  it("does not offer lock for a device-managed workspace", async () => {
    activeAccount = {
      id: "acct_desktop_local_workspace",
      displayName: "Local",
      protection: "device",
    }
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    await open()
    expect(screen.queryByTestId("rail-account-lock")).toBeNull()
  })

  it("does not offer lock for a profile that unlocks automatically on this device", async () => {
    activeAccount = { id: "acct_remembered", displayName: "Max", rememberOnDevice: true }
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    await open()
    expect(screen.queryByTestId("rail-account-lock")).toBeNull()
  })
})
