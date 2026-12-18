/**
 * @jest-environment jsdom
 */
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  // Ignores the namespace arg, so every namespace echoes its keys.
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}))

const pushMock = jest.fn()
let mockSearch = ""
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
  useSearchParams: () => new URLSearchParams(mockSearch),
}))

const toastSuccessMock = jest.fn()
const toastErrorMock = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessMock(...args),
    error: (...args: unknown[]) => toastErrorMock(...args),
  },
}))

const writeClipboardTextMock = jest.fn<Promise<void>, [string]>()
jest.mock("@/lib/tauri/clipboard", () => ({
  writeClipboardText: (text: string) => writeClipboardTextMock(text),
}))

const useCredentialMock = jest.fn()
const useUsageMock = jest.fn()
const refreshMock = jest.fn()
const signOutMock = jest.fn()
jest.mock("@/lib/subscription/anthropic/hooks", () => ({
  useActiveAnthropicCredential: () => useCredentialMock(),
  useAnthropicUsage: () => useUsageMock(),
}))

const useCompanionConfigMock = jest.fn()
jest.mock("@/hooks/companion/use-companion-config", () => ({
  useCompanionConfig: () => useCompanionConfigMock(),
}))

jest.mock("../profile/profile-section", () => ({
  ProfileSection: ({ showEmail }: { showEmail?: boolean }) => (
    <div data-testid="stub-profile-section" data-show-email={String(showEmail)} />
  ),
}))

let mockSyncEnabled = false
jest.mock("@/lib/account-sync/feature-flag", () => ({
  accountSyncEnabled: () => mockSyncEnabled,
}))

// The cloud identity behind the Cognia cloud account block.
const loadSnapshotMock = jest.fn()
jest.mock("@/lib/identity/org-switch", () => ({
  loadOrgSwitchSnapshot: (...args: unknown[]) => loadSnapshotMock(...args),
}))
const bindingGetMock = jest.fn()
jest.mock("@/lib/identity/user-binding", () => ({
  UserBindingRegistry: class {
    get(localAccountId: string) {
      return bindingGetMock(localAccountId)
    }
  },
}))
jest.mock("@/lib/db/identity", () => ({
  getOrg: async () => undefined,
}))
const requestCloudSignInMock = jest.fn()
jest.mock("@/lib/identity/sign-in-request", () => ({
  requestCloudSignIn: (localAccountId: string) => requestCloudSignInMock(localAccountId),
}))

// Capture the quick-switch onValueChange so tests can drive it without the
// Radix Select pointer machinery (awkward in jsdom).
let mockSwitchOnValueChange: ((v: string) => void | Promise<void>) | null = null
jest.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value?: string
    onValueChange: (v: string) => void
    children: React.ReactNode
  }) => {
    mockSwitchOnValueChange = onValueChange
    return (
      <div data-testid="account-switch-select" data-value={value ?? ""}>
        {children}
      </div>
    )
  },
  SelectTrigger: ({ children, ...rest }: React.ComponentProps<"div">) => (
    <div {...rest}>{children}</div>
  ),
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => (
    <div data-testid={`account-switch-item-${value}`} data-value={value}>
      {children}
    </div>
  ),
}))

interface MockAccount {
  protection?: "device" | "password"
  rememberOnDevice?: boolean
  id: string
  displayName: string
}
let mockAccounts: MockAccount[] = []
let mockActiveAccountId: string | null = null
let mockUnlockedAccountId: string | null = null
const lockMock = jest.fn()
const switchAccountMock = jest.fn()
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: (selector: (s: unknown) => unknown) =>
    selector({
      accounts: mockAccounts,
      activeAccountId: mockActiveAccountId,
      unlockedAccountId: mockUnlockedAccountId,
      lock: lockMock,
      switchAccount: switchAccountMock,
    }),
  selectActiveAccount: (s: { accounts: MockAccount[]; activeAccountId: string | null }) =>
    s.accounts.find((a) => a.id === s.activeAccountId) ?? null,
}))

let mockAutoLockMinutes = 0
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({ settings: { accountAutoLockMinutes: mockAutoLockMinutes } }),
}))

jest.mock("@/components/account/account-manage-dialog", () => ({
  AccountManageDialog: ({
    open,
    onOpenChange,
    initialTab,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
    initialTab?: string
  }) =>
    open ? (
      <div data-testid="stub-manage-dialog" data-initial-tab={initialTab ?? "default"}>
        <button data-testid="stub-manage-close" onClick={() => onOpenChange(false)}>
          close
        </button>
      </div>
    ) : null,
}))

import { saveDeploymentSource } from "@/lib/identity/deployment-source"

import { AccountOverviewSection } from "./account-overview-section"

const OFFICIAL = {
  status: "official",
  deployment: {
    kind: "official",
    issuer: "https://id.cognia.example/oidc",
    audience: "https://api.cognia.example",
    nativeClientId: "native",
    webClientId: "web",
    issuerKind: "oidc",
    social: [],
  },
  reason: "no-host",
} as const

const SELF_HOSTED = {
  status: "ready",
  baseUrl: "https://cloud.acme.example",
  config: {
    oidc: { issuer: "https://auth.acme.example/oidc", audience: "acme", webClientId: "w" },
  },
  social: [],
  collaborationServiceUrl: "https://collab.acme.example",
  registrationPolicy: null,
  webOrigin: null,
} as const

const NO_HOST = { status: "none", reason: "no-host" } as const

function snapshot(state: unknown, discovery: unknown, memberships: unknown = null) {
  return { state, discovery, memberships, membershipsError: null }
}

function activeOn(issuer: string, identity: Record<string, unknown> = {}) {
  return {
    status: "active",
    session: { issuer, resource: "acme", accessToken: "token" },
    identity: { userId: "usr_1", logtoSubject: "sub", displayName: "Ada", ...identity },
  }
}

const SIGNED_IN = {
  credential: {
    email: "max@example.com",
    plan: "pro",
    expiresAtMs: Date.UTC(2027, 0, 1, 0, 0, 0),
  },
  loading: false,
  refresh: refreshMock,
  signOut: signOutMock,
}

const ORIGINAL_NODE_ENV = process.env.NODE_ENV

beforeEach(() => {
  localStorage.clear()
  pushMock.mockReset()
  toastSuccessMock.mockReset()
  toastErrorMock.mockReset()
  writeClipboardTextMock.mockReset()
  writeClipboardTextMock.mockResolvedValue(undefined)
  lockMock.mockReset()
  switchAccountMock.mockReset()
  switchAccountMock.mockResolvedValue(undefined)
  refreshMock.mockReset()
  refreshMock.mockResolvedValue(undefined)
  signOutMock.mockReset()
  signOutMock.mockResolvedValue(undefined)
  loadSnapshotMock.mockReset()
  loadSnapshotMock.mockResolvedValue(snapshot({ status: "signed-out" }, NO_HOST))
  bindingGetMock.mockReset()
  bindingGetMock.mockResolvedValue(null)
  requestCloudSignInMock.mockReset()
  mockSwitchOnValueChange = null
  mockSearch = ""
  mockSyncEnabled = false
  mockAccounts = [{ id: "acct_alpha", displayName: "Alpha" }]
  mockActiveAccountId = "acct_alpha"
  mockUnlockedAccountId = "acct_alpha"
  mockAutoLockMinutes = 0
  useCredentialMock.mockReturnValue({
    credential: null,
    loading: false,
    refresh: refreshMock,
    signOut: signOutMock,
  })
  useUsageMock.mockReturnValue({ latest: null })
  useCompanionConfigMock.mockReturnValue({ paired: false, shortDeviceId: null })
})

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  delete (window as unknown as Record<string, unknown>).Capacitor
  ;(process.env as Record<string, string | undefined>).NODE_ENV = ORIGINAL_NODE_ENV
})

function enterTauriShell(): void {
  ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
}

/** Render and let the post-mount local-profile gate and the cloud read settle. */
async function renderOverview() {
  const view = render(<AccountOverviewSection />)
  await screen.findByTestId("account-local-block")
  await act(async () => {
    await Promise.resolve()
  })
  return view
}

describe("AccountOverviewSection — one block per object", () => {
  it("shows the local profile first, then the app profile, cloud account, devices and subscription", async () => {
    const { container } = await renderOverview()
    const order = [
      "account-local-block",
      "stub-profile-section",
      "account-cloud-block",
      "account-devices-block",
      "account-subscription-block",
    ].map((id) => screen.getByTestId(id))
    for (let index = 1; index < order.length; index += 1) {
      expect(
        order[index - 1].compareDocumentPosition(order[index]) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
    }
    // A flat stack, no card chrome.
    expect(container.querySelector("[data-slot='card']")).toBeNull()
    expect(screen.getByTestId("stub-profile-section")).toHaveAttribute("data-show-email", "false")
  })

  it("names account sync as not in this build (the flag is off under test)", async () => {
    await renderOverview()
    expect(
      within(screen.getByTestId("account-devices-block")).getByTestId("account-sync-not-in-build")
    ).toBeInTheDocument()
  })
})

describe("Cognia cloud account (G1)", () => {
  it("unpaired Web with no host reaches the sign-in choice on the Identity tab, not the subscription page", async () => {
    const user = userEvent.setup()
    await renderOverview()
    expect(await screen.findByText("status.signedOut")).toBeInTheDocument()
    await user.click(screen.getByTestId("account-cloud-sign-in"))
    expect(screen.getByTestId("stub-manage-dialog")).toHaveAttribute("data-initial-tab", "identity")
    expect(pushMock).not.toHaveBeenCalledWith("/settings?section=subscription&subTab=accounts")
    expect(requestCloudSignInMock).not.toHaveBeenCalled()
  })

  it("on a build with the official account, asks the gate for its sign-in screen for the served profile", async () => {
    loadSnapshotMock.mockResolvedValue(snapshot({ status: "signed-out" }, OFFICIAL))
    const user = userEvent.setup()
    await renderOverview()
    await user.click(await screen.findByTestId("account-cloud-sign-in"))
    expect(requestCloudSignInMock).toHaveBeenCalledWith("acct_alpha")
    expect(loadSnapshotMock).toHaveBeenCalledWith("acct_alpha")
  })

  it("subscription only: the cloud account still reads as signed out and can start cloud sign-in", async () => {
    useCredentialMock.mockReturnValue(SIGNED_IN)
    loadSnapshotMock.mockResolvedValue(snapshot({ status: "signed-out" }, OFFICIAL))
    const user = userEvent.setup()
    await renderOverview()
    expect(await screen.findByText("status.signedOut")).toBeInTheDocument()
    const subscription = screen.getByTestId("account-subscription-block")
    expect(within(subscription).getByTestId("account-overview-plan")).toHaveTextContent("PRO")
    expect(within(subscription).getByTestId("account-overview-email")).toHaveTextContent(
      "subscription.emailLabel: max@example.com"
    )
    // The subscription is never presented as the Cognia sign-in.
    expect(
      within(screen.getByTestId("account-cloud-block")).queryByText(/max@example.com/)
    ).toBeNull()
    await user.click(screen.getByTestId("account-cloud-sign-in"))
    expect(requestCloudSignInMock).toHaveBeenCalledWith("acct_alpha")
  })

  it("cloud only: signed in to the cloud with no model subscription", async () => {
    loadSnapshotMock.mockResolvedValue(
      snapshot(activeOn(OFFICIAL.deployment.issuer, { email: "ada@x.dev" }), OFFICIAL)
    )
    await renderOverview()
    expect(await screen.findByText("status.signedIn")).toBeInTheDocument()
    expect(screen.getByTestId("account-cloud-person")).toHaveTextContent("Ada")
    expect(screen.queryByTestId("account-cloud-sign-in")).not.toBeInTheDocument()
    const subscription = screen.getByTestId("account-subscription-block")
    expect(subscription).toHaveAttribute("data-connected", "false")
    expect(within(subscription).getByTestId("account-overview-plan")).toHaveTextContent(
      "subscription.notConnected"
    )
    expect(within(subscription).queryByTestId("account-overview-signout")).toBeNull()
  })

  it("follows a deployment switch from official to self-hosted and back", async () => {
    loadSnapshotMock.mockResolvedValue(snapshot({ status: "signed-out" }, OFFICIAL))
    await renderOverview()
    expect(await screen.findByTestId("account-cloud-deployment")).toHaveTextContent(
      "deployment.official"
    )

    loadSnapshotMock.mockResolvedValue(snapshot({ status: "signed-out" }, SELF_HOSTED))
    act(() => {
      saveDeploymentSource("acct_alpha", { baseUrl: SELF_HOSTED.baseUrl })
    })
    await waitFor(() =>
      expect(screen.getByTestId("account-cloud-deployment")).toHaveTextContent(
        'deployment.selfHosted:{"host":"cloud.acme.example"}'
      )
    )

    loadSnapshotMock.mockResolvedValue(snapshot({ status: "signed-out" }, OFFICIAL))
    act(() => {
      saveDeploymentSource("acct_alpha", { baseUrl: "https://elsewhere.example" })
    })
    await waitFor(() =>
      expect(screen.getByTestId("account-cloud-deployment")).toHaveTextContent(
        "deployment.official"
      )
    )
  })

  it("offline: shows the last known state and that cloud actions are paused", async () => {
    loadSnapshotMock.mockResolvedValue(
      snapshot(
        {
          status: "offline",
          sessionMetadata: {
            issuer: OFFICIAL.deployment.issuer,
            clientId: "c",
            resource: "r",
            scopes: [],
          },
        },
        OFFICIAL
      )
    )
    bindingGetMock.mockResolvedValue({
      localAccountId: "acct_alpha",
      userId: "usr_1",
      logtoSubject: "sub",
      logtoIssuer: OFFICIAL.deployment.issuer,
      displayName: "Ada",
      boundAt: 1,
      updatedAt: 1,
    })
    await renderOverview()
    expect(await screen.findByText("status.offline")).toBeInTheDocument()
    expect(screen.getByTestId("account-cloud-person")).toHaveTextContent("Ada")
    expect(screen.getByTestId("account-cloud-person")).toHaveTextContent("lastKnown")
    expect(screen.queryByTestId("account-cloud-sign-in")).not.toBeInTheDocument()
  })

  it("reauth: offers to sign in again", async () => {
    loadSnapshotMock.mockResolvedValue(
      snapshot(
        {
          status: "reauth-required",
          reason: "expired",
          sessionMetadata: {
            issuer: OFFICIAL.deployment.issuer,
            clientId: "c",
            resource: "r",
            scopes: [],
          },
        },
        OFFICIAL
      )
    )
    const user = userEvent.setup()
    await renderOverview()
    const again = await screen.findByTestId("account-cloud-sign-in")
    expect(again).toHaveTextContent("signInAgain")
    await user.click(again)
    expect(requestCloudSignInMock).toHaveBeenCalledWith("acct_alpha")
  })

  it("a profile switch shows 'checking', never the previous profile's cloud person or organization", async () => {
    mockAccounts = [
      { id: "acct_alpha", displayName: "Alpha" },
      { id: "acct_beta", displayName: "Beta" },
    ]
    loadSnapshotMock.mockResolvedValue(
      snapshot(activeOn(SELF_HOSTED.config.oidc.issuer, { orgId: "org_7" }), SELF_HOSTED, [
        { orgId: "org_7", orgName: "Acme Research" },
      ])
    )
    const view = await renderOverview()
    expect(await screen.findByText("Acme Research")).toBeInTheDocument()

    loadSnapshotMock.mockReturnValue(new Promise(() => {}))
    mockActiveAccountId = "acct_beta"
    mockUnlockedAccountId = "acct_beta"
    view.rerender(<AccountOverviewSection />)
    expect(screen.getByTestId("account-overview-local-name")).toHaveTextContent("Beta")
    expect(screen.queryByText("Acme Research")).not.toBeInTheDocument()
    expect(screen.queryByText("Ada")).not.toBeInTheDocument()
    expect(screen.getByTestId("account-cloud-block")).toHaveAttribute("data-standing", "checking")
    await waitFor(() => expect(loadSnapshotMock).toHaveBeenLastCalledWith("acct_beta"))
  })

  it("opens the cloud account's own page from Manage", async () => {
    const user = userEvent.setup()
    await renderOverview()
    await user.click(screen.getByTestId("account-cloud-manage"))
    expect(screen.getByTestId("stub-manage-dialog")).toHaveAttribute("data-initial-tab", "identity")
  })

  it("on the phone, sends the cloud account to its own route", async () => {
    ;(window as unknown as Record<string, unknown>).Capacitor = { isNativePlatform: () => true }
    const user = userEvent.setup()
    render(<AccountOverviewSection />)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(screen.queryByTestId("account-local-block")).not.toBeInTheDocument()
    await user.click(await screen.findByTestId("account-cloud-manage"))
    expect(pushMock).toHaveBeenCalledWith("/me/cloud-account")
  })
})

describe("Local profile", () => {
  it("labels the local profile name and counts the profiles on this device", async () => {
    mockAccounts = [
      { id: "acct_alpha", displayName: "Alpha" },
      { id: "acct_beta", displayName: "Beta" },
    ]
    await renderOverview()
    expect(screen.getByText("local.nameLabel")).toBeInTheDocument()
    expect(screen.getByText("local.nameHint")).toBeInTheDocument()
    expect(screen.getByTestId("account-overview-local-name")).toHaveTextContent("Alpha")
    expect(screen.getByTestId("account-overview-local-summary")).toHaveTextContent(
      'local.count:{"count":2}'
    )
  })

  it("opens the manage dialog, which also anchors the account-sync finder control", async () => {
    const user = userEvent.setup()
    await renderOverview()
    const manage = screen.getByTestId("account-overview-manage-local")
    expect(manage).toHaveAttribute("data-setting-id", "account-sync")
    expect(screen.queryByTestId("stub-manage-dialog")).not.toBeInTheDocument()
    await user.click(manage)
    expect(screen.getByTestId("stub-manage-dialog")).toHaveAttribute("data-initial-tab", "default")
  })

  it("opens the manage dialog on the Identity tab for a ?focus=account-sync jump", async () => {
    mockSearch = "section=account&focus=account-sync"
    render(<AccountOverviewSection />)
    const dialog = await screen.findByTestId("stub-manage-dialog")
    expect(dialog).toHaveAttribute("data-initial-tab", "identity")
  })

  it("opens on Identity when the jump arrives while the section is showing", async () => {
    const { rerender } = await renderOverview()
    expect(screen.queryByTestId("stub-manage-dialog")).not.toBeInTheDocument()
    mockSearch = "section=account&focus=account-sync"
    rerender(<AccountOverviewSection />)
    expect(screen.getByTestId("stub-manage-dialog")).toHaveAttribute("data-initial-tab", "identity")
  })

  it("opens the plain button on the default tab after a sync jump was closed", async () => {
    mockSearch = "section=account&focus=account-sync"
    const user = userEvent.setup()
    render(<AccountOverviewSection />)
    await user.click(await screen.findByTestId("stub-manage-close"))
    expect(screen.queryByTestId("stub-manage-dialog")).not.toBeInTheDocument()
    await user.click(screen.getByTestId("account-overview-manage-local"))
    expect(screen.getByTestId("stub-manage-dialog")).toHaveAttribute("data-initial-tab", "default")
  })

  it("ignores a focus for another control", async () => {
    mockSearch = "section=account&focus=language"
    await renderOverview()
    expect(screen.queryByTestId("stub-manage-dialog")).not.toBeInTheDocument()
  })

  it("switches to another local profile through the quick-switch dropdown", async () => {
    mockAccounts = [
      { id: "acct_alpha", displayName: "Alpha" },
      { id: "acct_beta", displayName: "Beta" },
    ]
    await renderOverview()
    await act(async () => {
      await mockSwitchOnValueChange?.("acct_beta")
    })
    expect(switchAccountMock).toHaveBeenCalledWith("acct_beta")
    expect(screen.queryByTestId("stub-manage-dialog")).not.toBeInTheDocument()
  })

  it("opens the manage dialog when switching to a locked profile", async () => {
    mockAccounts = [
      { id: "acct_alpha", displayName: "Alpha" },
      { id: "acct_beta", displayName: "Beta" },
    ]
    switchAccountMock.mockRejectedValue(new Error("locked"))
    await renderOverview()
    await act(async () => {
      await mockSwitchOnValueChange?.("acct_beta")
    })
    expect(toastErrorMock).toHaveBeenCalledWith("switchAccountRequiresUnlock")
    expect(screen.getByTestId("stub-manage-dialog")).toBeInTheDocument()
  })

  it("hides the quick-switch dropdown with a single local profile", async () => {
    await renderOverview()
    expect(screen.queryByTestId("account-overview-switch")).not.toBeInTheDocument()
  })

  it("shows a lock-now action only when a profile is unlocked", async () => {
    const user = userEvent.setup()
    await renderOverview()
    await user.click(screen.getByTestId("account-overview-lock-now"))
    expect(lockMock).toHaveBeenCalledTimes(1)
    expect(toastSuccessMock).toHaveBeenCalledWith("lockedNow")
  })

  it("hides the lock-now action when no profile is unlocked", async () => {
    mockUnlockedAccountId = null
    await renderOverview()
    expect(screen.queryByTestId("account-overview-lock-now")).not.toBeInTheDocument()
  })

  it("hides lock-now until a device workspace has a password", async () => {
    const id = "acct_desktop_local_workspace"
    mockAccounts = [{ id, displayName: "Local", protection: "device" }]
    mockActiveAccountId = id
    mockUnlockedAccountId = id
    enterTauriShell()
    await renderOverview()
    expect(screen.queryByTestId("account-overview-lock-now")).not.toBeInTheDocument()
  })
})

describe("Idle lock line (G10)", () => {
  it("describes a countdown only when the idle lock is actually in effect", async () => {
    mockAutoLockMinutes = 15
    const user = userEvent.setup()
    await renderOverview()
    const summary = screen.getByTestId("account-overview-security-summary")
    expect(summary).toHaveTextContent('idleLock.on:{"minutes":15}')
    const manage = screen.getByTestId("account-overview-manage-security")
    expect(manage).toHaveAttribute("data-idle-lock", "on")
    await user.click(manage)
    expect(pushMock).toHaveBeenCalledWith("/settings?section=security")
  })

  it("says the idle lock is off when the setting is Never", async () => {
    await renderOverview()
    expect(screen.getByTestId("account-overview-security-summary")).toHaveTextContent(
      "idleLock.off"
    )
  })

  it("makes no countdown claim for a profile remembered on this device, and says why", async () => {
    mockAutoLockMinutes = 15
    mockAccounts = [{ id: "acct_alpha", displayName: "Alpha", rememberOnDevice: true }]
    enterTauriShell()
    await renderOverview()
    const summary = screen.getByTestId("account-overview-security-summary")
    expect(summary).toHaveTextContent("idleLock.remembered")
    expect(summary).not.toHaveTextContent("idleLock.on")
    expect(screen.getByTestId("account-overview-manage-security")).toHaveAttribute(
      "data-idle-lock",
      "remembered-on-device"
    )
  })

  it("names the device-managed workspace as the reason", async () => {
    const id = "acct_desktop_local_workspace"
    mockAutoLockMinutes = 30
    mockAccounts = [{ id, displayName: "Local", protection: "device" }]
    mockActiveAccountId = id
    mockUnlockedAccountId = id
    enterTauriShell()
    await renderOverview()
    expect(screen.getByTestId("account-overview-security-summary")).toHaveTextContent(
      "idleLock.deviceManaged"
    )
  })

  it("says the idle lock is not in effect in a development build", async () => {
    ;(process.env as Record<string, string | undefined>).NODE_ENV = "development"
    mockAutoLockMinutes = 15
    await renderOverview()
    expect(screen.getByTestId("account-overview-security-summary")).toHaveTextContent(
      "idleLock.development"
    )
  })

  it("still describes the idle lock in a browser, where the Browser Vault really locks", async () => {
    mockAutoLockMinutes = 5
    mockAccounts = [{ id: "acct_alpha", displayName: "Alpha", rememberOnDevice: true }]
    await renderOverview()
    expect(screen.getByTestId("account-overview-security-summary")).toHaveTextContent(
      'idleLock.on:{"minutes":5}'
    )
  })
})

describe("Recovery material (G10)", () => {
  it("describes local, cloud and (when in the build) sync recovery separately", async () => {
    mockSyncEnabled = true
    await renderOverview()
    expect(screen.getByTestId("account-overview-recovery-local")).toHaveTextContent(
      "recovery.local"
    )
    expect(screen.getByTestId("account-overview-recovery-sync")).toHaveTextContent("recovery.sync")
    expect(screen.getByTestId("account-overview-recovery-cloud")).toHaveTextContent(
      "recovery.cloud"
    )
  })

  it("leaves the sync recovery key out of a build without account sync", async () => {
    await renderOverview()
    expect(screen.queryByTestId("account-overview-recovery-sync")).not.toBeInTheDocument()
  })

  it("explains where the device-managed workspace's recovery key lives", async () => {
    const id = "acct_desktop_local_workspace"
    mockAccounts = [{ id, displayName: "Local", protection: "device" }]
    mockActiveAccountId = id
    mockUnlockedAccountId = id
    await renderOverview()
    expect(screen.getByTestId("account-overview-recovery-local")).toHaveTextContent(
      "recovery.localDeviceManaged"
    )
  })
})

describe("Model subscription", () => {
  it("renders the plan, email, expiry, actions and usage when connected", async () => {
    useCredentialMock.mockReturnValue(SIGNED_IN)
    useUsageMock.mockReturnValue({
      latest: {
        fiveHour: { utilization: 0.5, resetAt: Date.now() + 3_600_000 },
        sevenDay: { utilization: 0.2, resetAt: Date.now() + 90_000_000 },
      },
    })
    await renderOverview()
    expect(screen.getByTestId("account-overview-plan")).toHaveTextContent("PRO")
    expect(screen.getByTestId("account-overview-expiry")).toBeInTheDocument()
    expect(screen.getByTestId("account-overview-signout")).toHaveTextContent("account.signOut")
    expect(screen.getByTestId("account-overview-refresh")).toBeInTheDocument()
    expect(screen.getByLabelText("usageFiveHour")).toBeInTheDocument()
    expect(screen.getByLabelText("usageSevenDay")).toBeInTheDocument()
  })

  it("names a connection without a known plan as connected, not as a Free plan", async () => {
    useCredentialMock.mockReturnValue({
      ...SIGNED_IN,
      credential: { ...SIGNED_IN.credential, plan: undefined },
    })
    await renderOverview()
    expect(screen.getByTestId("account-overview-plan")).toHaveTextContent("subscription.connected")
  })

  it("jumps to the subscription's own page", async () => {
    const user = userEvent.setup()
    await renderOverview()
    await user.click(screen.getByTestId("account-overview-manage-subscription"))
    expect(pushMock).toHaveBeenCalledWith("/settings?section=subscription&subTab=accounts")
  })

  it("asks before deactivating, naming the subscription, what changes and what stays", async () => {
    useCredentialMock.mockReturnValue(SIGNED_IN)
    const user = userEvent.setup()
    await renderOverview()
    await user.click(screen.getByTestId("account-overview-signout"))
    const dialog = await screen.findByTestId("account-subscription-deactivate-confirm")
    expect(dialog).toHaveTextContent('subscription.confirmTitle:{"account":"max@example.com"}')
    expect(dialog).toHaveTextContent('subscription.confirmChanges:{"account":"max@example.com"}')
    expect(within(dialog).getByTestId("account-subscription-confirm-keeps")).toHaveTextContent(
      "subscription.confirmKeeps"
    )
    await user.click(screen.getByTestId("account-subscription-deactivate-confirm-confirm"))
    await waitFor(() => expect(signOutMock).toHaveBeenCalledTimes(1))
    expect(toastSuccessMock).toHaveBeenCalledWith("subscription.deactivated")
  })

  it("does nothing on cancel and returns focus to the Deactivate button", async () => {
    useCredentialMock.mockReturnValue(SIGNED_IN)
    const user = userEvent.setup()
    await renderOverview()
    const deactivate = screen.getByTestId("account-overview-signout")
    await user.click(deactivate)
    await user.click(await screen.findByTestId("account-subscription-deactivate-confirm-cancel"))
    await waitFor(() =>
      expect(screen.queryByTestId("account-subscription-deactivate-confirm")).toBeNull()
    )
    expect(signOutMock).not.toHaveBeenCalled()
    await waitFor(() => expect(deactivate).toHaveFocus())
  })

  it("toasts an error when deactivating fails", async () => {
    useCredentialMock.mockReturnValue(SIGNED_IN)
    signOutMock.mockRejectedValue(new Error("boom"))
    const user = userEvent.setup()
    await renderOverview()
    await user.click(screen.getByTestId("account-overview-signout"))
    await user.click(await screen.findByTestId("account-subscription-deactivate-confirm-confirm"))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith("subscription.actionFailed"))
  })

  it("refreshes the subscription token and toasts on success", async () => {
    useCredentialMock.mockReturnValue(SIGNED_IN)
    const user = userEvent.setup()
    await renderOverview()
    await user.click(screen.getByTestId("account-overview-refresh"))
    expect(refreshMock).toHaveBeenCalledTimes(1)
    expect(toastSuccessMock).toHaveBeenCalledWith("subscription.refreshed")
  })

  it("copies the subscription email and toasts on success", async () => {
    useCredentialMock.mockReturnValue(SIGNED_IN)
    const user = userEvent.setup()
    await renderOverview()
    await user.click(screen.getByTestId("account-overview-copy-email"))
    expect(writeClipboardTextMock).toHaveBeenCalledWith("max@example.com")
    expect(toastSuccessMock).toHaveBeenCalledWith("emailCopied")
  })

  it("toasts an error when the clipboard write fails", async () => {
    useCredentialMock.mockReturnValue(SIGNED_IN)
    writeClipboardTextMock.mockRejectedValue(new Error("denied"))
    const user = userEvent.setup()
    await renderOverview()
    await user.click(screen.getByTestId("account-overview-copy-email"))
    expect(toastErrorMock).toHaveBeenCalledWith("emailCopyFailed")
  })

  it("renders a usage row without a reset hint and skips the missing window", async () => {
    useCredentialMock.mockReturnValue(SIGNED_IN)
    useUsageMock.mockReturnValue({
      latest: { fiveHour: { utilization: 0.9 }, sevenDay: null },
    })
    await renderOverview()
    expect(screen.getByLabelText("usageFiveHour")).toBeInTheDocument()
    expect(screen.queryByLabelText("usageSevenDay")).not.toBeInTheDocument()
  })

  it("ignores a reset time already in the past", async () => {
    useCredentialMock.mockReturnValue(SIGNED_IN)
    useUsageMock.mockReturnValue({
      latest: { fiveHour: { utilization: 0.4, resetAt: Date.now() - 1000 }, sevenDay: null },
    })
    await renderOverview()
    expect(screen.getByLabelText("usageFiveHour")).toBeInTheDocument()
  })
})

describe("Devices & connections", () => {
  it("shows a pair CTA when unpaired and routes to /pair", async () => {
    const user = userEvent.setup()
    await renderOverview()
    expect(screen.getByText("deviceUnpaired")).toBeInTheDocument()
    await user.click(screen.getByTestId("account-overview-pair"))
    expect(pushMock).toHaveBeenCalledWith("/pair")
  })

  it("shows the device id and a manage button when paired", async () => {
    useCompanionConfigMock.mockReturnValue({ paired: true, shortDeviceId: "ABCDEFGH" })
    const user = userEvent.setup()
    await renderOverview()
    expect(screen.getByText('devicePaired:{"id":"ABCDEFGH"}')).toBeInTheDocument()
    await user.click(screen.getByTestId("account-overview-manage-devices"))
    expect(pushMock).toHaveBeenCalledWith("/settings?section=companion")
  })
})
