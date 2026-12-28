// The global mock fixes English; respect each fixture provider to verify both locales.
jest.mock("next-intl", () => {
  const React = jest.requireActual<typeof import("react")>("react")
  const Context = React.createContext<Record<string, unknown>>({})
  return {
    NextIntlClientProvider: ({
      messages,
      children,
    }: {
      messages: Record<string, unknown>
      children: React.ReactNode
    }) => React.createElement(Context.Provider, { value: messages }, children),
    useTranslations: (namespace: string) => {
      const messages = React.useContext(Context)
      return (key: string, values?: Record<string, unknown>) => {
        const result = `${namespace}.${key}`
          .split(".")
          .reduce<unknown>(
            (value, part) =>
              value && typeof value === "object"
                ? (value as Record<string, unknown>)[part]
                : undefined,
            messages
          )
        if (typeof result !== "string") throw new Error(`Missing translation: ${namespace}.${key}`)
        return result.replace(/\{(\w+)\}/g, (_, name: string) =>
          String(values?.[name] ?? `{${name}}`)
        )
      }
    },
  }
})
jest.mock("@/lib/tauri/transport-companion", () => ({
  loadCompanionConfig: jest.fn(),
  getCompanionConfigGeneration: jest.fn(() => 0),
}))
jest.mock("@/lib/runtime/runtime-target-context", () => ({
  getActiveRuntimeTargetContext: jest.fn(),
  subscribeRuntimeTargetContext: jest.fn(() => jest.fn()),
}))
import { loadCompanionConfig } from "@/lib/tauri/transport-companion"
import { getActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
jest.mock("./managed-desktop-cleanup", () => ({
  ManagedDesktopCleanup: () => <div data-testid="managed-desktop-cleanup" />,
}))
const confirmDialog = jest.fn()
jest.mock("@/components/shared/confirm-dialog", () => ({
  useConfirmDialog: () => ({ confirm: confirmDialog, dialog: null }),
}))
jest.mock("./managed-desktop-monitor", () => ({
  ManagedDesktopMonitorPanel: () => <div data-testid="managed-desktop-monitor" />,
}))
jest.mock("./managed-desktop-templates", () => ({
  ManagedDesktopTemplates: ({ revision }: { revision: number }) => (
    <div data-testid="managed-desktop-templates" data-revision={revision} />
  ),
}))
jest.mock("./managed-desktop-config-form", () => ({
  ManagedDesktopConfigForm: ({ config }: { config?: { id: string } }) => (
    <div data-testid="managed-desktop-config-form">{config ? `edit:${config.id}` : "create"}</div>
  ),
}))
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import messages from "@/i18n/messages/en/settings/managedDesktops.json"
import zhMessages from "@/i18n/messages/zh-CN/settings/managedDesktops.json"
import managedAcceptance from "@/i18n/messages/en/managedAcceptance.json"
import multiUserIsolation from "@/i18n/messages/en/multiUserIsolation.json"
jest.mock("@/stores/account/account-store", () => {
  const store = Object.assign(jest.fn(), {
    getState: jest.fn(),
    subscribe: jest.fn(() => jest.fn()),
  })
  store.getState.mockImplementation(() => store((state: unknown) => state))
  return { useAccountStore: store }
})
jest.mock("@/lib/automation/managed-desktop-handoff-client", () => ({
  ...jest.requireActual("@/lib/automation/managed-desktop-handoff-client"),
  managedDesktopHandoffClient: { deliveries: jest.fn(), prepare: jest.fn() },
  managedDesktopHandoffErrorKey: jest.fn(() => "prepareFailed"),
  watchManagedDesktopAcceptance: jest.fn(() => jest.fn()),
}))
jest.mock("@/stores/remote-host/remote-host-store", () => {
  const store = Object.assign(jest.fn(), {
    getState: jest.fn(),
    subscribe: jest.fn(() => jest.fn()),
  })
  store.getState.mockImplementation(() => store((state: unknown) => state))
  return { useRemoteHostStore: store }
})
import { useAccountStore } from "@/stores/account/account-store"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"
import { managedDesktopHandoffClient } from "@/lib/automation/managed-desktop-handoff-client"
jest.mock("@/lib/automation/managed-desktop-client", () => ({
  ...jest.requireActual("@/lib/automation/managed-desktop-client"),
  managedDesktopClient: {
    inventory: jest.fn(),
    list: jest.fn(),
    delete: jest.fn(),
    listConfigs: jest.fn(),
    releaseStatus: jest.fn(),
    quote: jest.fn(),
    authorize: jest.fn(),
    prepareTemplate: jest.fn(),
  },
  watchManagedDesktopQualification: jest.fn(() => jest.fn()),
}))
jest.mock("./managed-desktop-qualification", () => ({
  ManagedDesktopQualification: jest.fn(() => null),
}))
import { ManagedDesktopQualification } from "./managed-desktop-qualification"
jest.mock("./sandbox-desktop-viewer", () => ({ SandboxDesktopViewer: jest.fn(() => null) }))
import { SandboxDesktopViewer } from "./sandbox-desktop-viewer"
jest.mock("@/lib/sandbox/connection-lifecycle", () => ({
  runSandboxConnectionOperation: jest.fn(),
}))
import {
  managedDesktopClient,
  watchManagedDesktopQualification,
} from "@/lib/automation/managed-desktop-client"
import { runSandboxConnectionOperation } from "@/lib/sandbox/connection-lifecycle"
import { ManagedDesktopSettings } from "./managed-desktop-settings"
const api = managedDesktopClient as jest.Mocked<typeof managedDesktopClient>
const config = {
  id: "byo",
  ownerPrincipalId: "owner",
  hostId: "host",
  enabled: true,
  canCreate: false,
  canPrepareTemplate: true,
  qualification: "unqualified" as const,
  isolationTier: "vm" as const,
  egressTier: "off" as const,
  egressEnforcement: "unverified" as const,
  maxConcurrent: 2,
  maxLifetimeSeconds: 3600,
  idleTimeoutSeconds: 600,
  cpuCount: 2,
  memoryMb: 4096,
  revision: 3,
  credentialGeneration: 1,
  credentialPresent: true,
  plan: {
    maxLifetimeSeconds: 3600,
    observedAt: 1,
    expiresAt: 2,
    source: "billing page",
    namespace: "team",
  },
  price: {
    currency: "USD",
    hourlyRateMicros: 165_600,
    observedAt: 1,
    expiresAt: 2,
    source: "pricing page",
  },
  isolationMinimum: "vm" as const,
  enablement: { manualGui: false, agentControl: false, acceptance: false },
  qualificationCategories: (
    ["lifecycle", "control", "authority", "workload", "commit", "bundle"] as const
  ).map((category) => ({ category, current: false, observedAt: null })),
}
const manualGui = { manualGui: true, agentControl: false, acceptance: false }
const currentProof = {
  qualificationEvidenceVersion: 2,
  workloadIsolationRevision: 1,
  egressEnforcement: "provider-and-guest-kernel" as const,
}
function settings(framed?: boolean) {
  return (
    <NextIntlClientProvider
      locale="en"
      messages={{ settings: { managedDesktops: messages }, managedAcceptance, multiUserIsolation }}
    >
      <ManagedDesktopSettings
        target={{ kind: "remote", hostId: "chosen-host" }}
        {...(framed === undefined ? {} : { framed })}
      />
    </NextIntlClientProvider>
  )
}
function renderSettings() {
  return render(settings())
}
beforeEach(() => {
  jest.clearAllMocks()
  ;(useAccountStore as unknown as jest.Mock).mockImplementation((selector) =>
    selector({ locked: false, unlockedAccountId: "owner" })
  )
  ;(useRemoteHostStore as unknown as jest.Mock).mockImplementation((selector) =>
    selector({ hosts: [{ id: "chosen-host", config: { deviceId: "paired", accountId: "owner" } }] })
  )
  api.listConfigs.mockResolvedValue([config])
  api.list.mockResolvedValue([])
  api.inventory.mockImplementation((target) => api.list(target))
  api.releaseStatus.mockResolvedValue({
    state: "installed",
    source: "bundled",
    imageDigest: `sha256:${"c".repeat(64)}`,
    recipeRevision: "7",
    protocol: "computer-server-0.3.46",
    error: null,
  })
  api.quote.mockResolvedValue({
    id: "quote",
    providerConfigId: "byo",
    lifetimeSeconds: 3600,
    expiresAt: Date.now() + 60000,
    currency: "USD",
    hourlyRateMicros: 165600,
    maximumComputeCostMicros: 165600,
    priceObservedAt: Date.now(),
    cpuCount: 2,
    memoryMb: 4096,
    configRevision: 1,
  })
  api.authorize.mockResolvedValue({ id: "auth", expiresAt: Date.now() + 60000 })
})

/**
 * Inside the device console's Sandbox chapter the block is a sub-block: its
 * heading must read below the chapter's 13px title, not above it.
 */
test("steps its heading below the host's chapter title when unframed", async () => {
  const { unmount } = render(settings(false))
  const heading = await screen.findByRole("heading", { name: messages.title })
  expect(heading).toHaveClass("text-xs", "font-semibold")
  expect(heading).not.toHaveClass("text-sm")
  // Every note under it, not just the description, reads at the sheet's 11px.
  for (const key of ["description", "hostConfig", "manual"] as const)
    expect(await screen.findByText(messages[key])).toHaveClass("text-[11px]")
  unmount()
  render(settings())
  expect(await screen.findByRole("heading", { name: messages.title })).toHaveClass(
    "text-sm",
    "font-medium"
  )
})

test("mounts the billing monitor and refreshes templates on every reload", async () => {
  renderSettings()
  await screen.findByText(messages.unqualified)
  expect(screen.getByTestId("managed-desktop-monitor")).toBeInTheDocument()
  const before = Number(screen.getByTestId("managed-desktop-templates").dataset.revision)
  fireEvent.click(screen.getByRole("button", { name: messages.load }))
  await waitFor(() =>
    expect(Number(screen.getByTestId("managed-desktop-templates").dataset.revision)).toBe(
      before + 1
    )
  )
})

test("a private member list drives the panel without loading provider credentials", async () => {
  api.inventory.mockResolvedValue({
    scope: "member",
    desktops: [
      {
        id: "alloc_1",
        generation: 5,
        state: "active",
        deadlineMs: 1_900_000_000_000,
        billingActive: true,
        currency: "USD",
        reservedCents: 56,
        settledCents: null,
        cleanupPending: false,
      },
    ],
  })
  renderSettings()
  expect(await screen.findByText("alloc_1")).toBeInTheDocument()
  expect(screen.getByText("USD 0.56")).toBeInTheDocument()
  expect(
    screen.queryByRole("button", { name: messages.configForm.newConfig })
  ).not.toBeInTheDocument()
  expect(api.listConfigs).not.toHaveBeenCalled()
  expect(api.releaseStatus).not.toHaveBeenCalled()
  expect(watchManagedDesktopQualification).not.toHaveBeenCalled()
  expect(screen.queryByTestId("managed-desktop-monitor")).not.toBeInTheDocument()
  fireEvent.click(
    screen.getByRole("checkbox", { name: multiUserIsolation.desktop.quoteConsentLabel })
  )
  fireEvent.click(screen.getByRole("button", { name: multiUserIsolation.desktop.reclaimDestroy }))
  await waitFor(() =>
    expect(api.delete).toHaveBeenCalledWith(
      { kind: "remote", hostId: "chosen-host" },
      { desktopId: "alloc_1", generation: 5 }
    )
  )
})

test("an unqualified provider never triggers legacy reads or controls", async () => {
  api.inventory.mockRejectedValueOnce(new Error("managed_desktop_member_provider_unqualified"))
  renderSettings()
  expect(await screen.findByRole("alert")).toHaveTextContent(
    messages.errors.memberProviderUnavailable
  )
  expect(api.listConfigs).not.toHaveBeenCalled()
  expect(api.releaseStatus).not.toHaveBeenCalled()
  expect(watchManagedDesktopQualification).not.toHaveBeenCalled()
  expect(screen.queryByTestId("managed-desktop-templates")).not.toBeInTheDocument()
})

test("a member denial clears any previously loaded provider configuration", async () => {
  renderSettings()
  await screen.findByText(messages.unqualified)
  api.listConfigs.mockRejectedValueOnce(new Error("managed_desktop_member_provider_unqualified"))
  fireEvent.click(screen.getByRole("button", { name: messages.load }))
  await screen.findByRole("alert")
  expect(screen.queryByText(messages.unqualified)).not.toBeInTheDocument()
  expect(
    screen.queryByRole("button", { name: messages.configForm.newConfig })
  ).not.toBeInTheDocument()
  expect(screen.queryByTestId("managed-desktop-templates")).not.toBeInTheDocument()
})

test("opens the configuration form for a new or an existing configuration", async () => {
  renderSettings()
  await screen.findByText(messages.unqualified)
  fireEvent.click(screen.getByRole("button", { name: messages.configForm.newConfig }))
  expect(screen.getByTestId("managed-desktop-config-form")).toHaveTextContent("create")
  fireEvent.click(screen.getByRole("button", { name: messages.configForm.edit }))
  expect(screen.getByText(`edit:${config.id}`)).toBeInTheDocument()
})

test("offers no new configuration while the Host has no trusted release", async () => {
  api.releaseStatus.mockResolvedValue({
    state: "absent",
    source: null,
    imageDigest: null,
    recipeRevision: null,
    protocol: null,
    error: null,
  })
  renderSettings()
  expect(await screen.findByText(messages.release.absent)).toBeInTheDocument()
  expect(screen.getByRole("button", { name: messages.configForm.newConfig })).toBeDisabled()
})

test("labels dormancy on the real settings surface and makes no billed call on mount", async () => {
  renderSettings()
  expect(await screen.findByText(messages.unqualified)).toBeInTheDocument()
  expect(api.releaseStatus).toHaveBeenCalledWith({ kind: "remote", hostId: "chosen-host" })
  expect(screen.getByText(messages.release.sourceBundled)).toBeInTheDocument()
  expect(screen.getByText(messages.dormant)).toBeInTheDocument()
  expect(screen.getByRole("button", { name: messages.create })).toBeDisabled()
  expect(api.listConfigs).toHaveBeenCalledWith({ kind: "remote", hostId: "chosen-host" })
  expect(api.quote).not.toHaveBeenCalled()
  expect(api.authorize).not.toHaveBeenCalled()
  expect(runSandboxConnectionOperation).not.toHaveBeenCalled()
  expect(screen.getByRole("region", { name: messages.handoff.title })).toBeVisible()
  expect(screen.getByRole("button", { name: managedAcceptance.start })).toBeDisabled()
  expect(managedDesktopHandoffClient.deliveries).not.toHaveBeenCalled()
  expect(managedDesktopHandoffClient.prepare).not.toHaveBeenCalled()
})

test("the settings entry loads owner-filtered handoff sources only after user action", async () => {
  ;(managedDesktopHandoffClient.deliveries as jest.Mock).mockResolvedValue([])
  renderSettings()
  fireEvent.click(await screen.findByRole("button", { name: messages.handoff.load }))
  expect(await screen.findByText(messages.handoff.empty)).toBeVisible()
  expect(managedDesktopHandoffClient.deliveries).toHaveBeenCalledWith({
    kind: "remote",
    hostId: "chosen-host",
  })
  expect(api.authorize).not.toHaveBeenCalled()
  expect(runSandboxConnectionOperation).not.toHaveBeenCalled()
})

test("shows the selected shape cost before setup and refuses unqualified creation", async () => {
  renderSettings()
  await screen.findByText(messages.unqualified)
  fireEvent.click(screen.getByRole("button", { name: messages.quote }))
  expect(
    await screen.findByText("Estimated selected-spec price: USD 0.1656/hour")
  ).toBeInTheDocument()
  expect(
    screen.getByText("Maximum desktop compute within this deadline: USD 0.1656")
  ).toBeInTheDocument()
  expect(screen.getByText(messages.costs)).toBeInTheDocument()
  expect(screen.getByRole("button", { name: messages.create })).toBeDisabled()
  expect(screen.getByRole("button", { name: messages.prepare })).toBeEnabled()
})

test("rejects lifetime increases without silently clipping", async () => {
  renderSettings()
  await screen.findByText(messages.unqualified)
  fireEvent.change(screen.getByLabelText(messages.lifetime), { target: { value: "61" } })
  expect(screen.getByRole("button", { name: messages.quote })).toBeDisabled()
  expect(api.quote).not.toHaveBeenCalled()
})

test("requires Host consent before creating and consumes its authorization once", async () => {
  api.listConfigs.mockResolvedValue([
    { ...config, ...currentProof, qualification: "qualified", canCreate: true },
  ])
  renderSettings()
  await screen.findByText(messages.qualified)
  fireEvent.click(screen.getByRole("button", { name: messages.quote }))
  await screen.findByText("Estimated selected-spec price: USD 0.1656/hour")
  fireEvent.click(screen.getByRole("button", { name: messages.create }))
  await waitFor(() => expect(runSandboxConnectionOperation).toHaveBeenCalled())
  expect(api.authorize).toHaveBeenCalledWith(
    { kind: "remote", hostId: "chosen-host" },
    "byo",
    "quote",
    "create"
  )
  expect(runSandboxConnectionOperation).toHaveBeenCalledWith(
    expect.objectContaining({ provider: "e2b" }),
    "create",
    {
      managedCreation: expect.objectContaining({
        authorizationId: "auth",
        quoteId: "quote",
        providerConfigId: "byo",
      }),
    }
  )
  expect(screen.getByRole("button", { name: messages.create })).toBeDisabled()
})

test("expired quotes cannot request consent or spend", async () => {
  api.quote.mockResolvedValue({
    ...(await api.quote({ kind: "local" }, "byo", 3600)),
    expiresAt: 1,
  })
  renderSettings()
  await screen.findByText(messages.unqualified)
  fireEvent.click(screen.getByRole("button", { name: messages.quote }))
  await screen.findByText("Estimated selected-spec price: USD 0.1656/hour")
  fireEvent.click(screen.getByRole("button", { name: messages.prepare }))
  expect(await screen.findByRole("alert")).toHaveTextContent(messages.errors.quoteExpired)
  expect(api.authorize).not.toHaveBeenCalled()
  expect(api.prepareTemplate).not.toHaveBeenCalled()
})

test("cleanup remains available when provider is unqualified or disabled", async () => {
  api.listConfigs.mockResolvedValue([{ ...config, enabled: false }])
  api.list.mockResolvedValue([
    {
      id: "desktop",
      providerConfigId: "byo",
      generation: 1,
      state: "destroyRetrying",
      deadlineAt: Date.now(),
      idleTimeoutSeconds: 600,
      createdAt: 1,
      updatedAt: 1,
      cleanupAttempts: 2,
      qualification: "smoke",
    },
  ])
  renderSettings()
  await screen.findByText("Destroy retry pending", { exact: false })
  expect(screen.getByText(messages.smokeResource)).toBeInTheDocument()
  // A declined confirmation destroys nothing.
  confirmDialog.mockResolvedValueOnce(false)
  fireEvent.click(screen.getByRole("button", { name: messages.delete }))
  await waitFor(() =>
    expect(confirmDialog).toHaveBeenCalledWith(
      expect.objectContaining({ destructive: true, title: "Delete desktop desktop?" })
    )
  )
  expect(runSandboxConnectionOperation).not.toHaveBeenCalled()
  confirmDialog.mockResolvedValueOnce(true)
  fireEvent.click(screen.getByRole("button", { name: messages.delete }))
  await waitFor(() =>
    expect(runSandboxConnectionOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "desktop" }),
      "delete"
    )
  )
})

test("labels unsupported egress qualification and does not claim provider enforcement", async () => {
  api.listConfigs.mockResolvedValue([
    { ...config, egressTier: "allowlist", reason: "managed_desktop_egress_smoke_unsupported" },
  ])
  renderSettings()
  expect(await screen.findByText(messages.errors.egressSmokeUnsupported)).toBeInTheDocument()
  expect(
    screen.getByText("Isolation: VM · Network: Allowlist · Enforcement: Unverified")
  ).toBeInTheDocument()
  expect(screen.getByRole("button", { name: messages.create })).toBeDisabled()
  expect(api.authorize).not.toHaveBeenCalled()
})

test("lifecycle qualification alone cannot open the managed desktop", async () => {
  api.listConfigs.mockResolvedValue([
    { ...config, ...currentProof, qualification: "qualified", canCreate: true },
  ])
  api.list.mockResolvedValue([
    {
      id: "desktop",
      providerConfigId: "byo",
      generation: 2,
      state: "running",
      deadlineAt: Date.now() + 60000,
      idleTimeoutSeconds: 600,
      createdAt: 1,
      updatedAt: 1,
      cleanupAttempts: 0,
      qualification: "qualified",
    },
  ])
  renderSettings()
  expect(await screen.findByText(messages.guiDormant)).toBeInTheDocument()
  expect(screen.getByRole("button", { name: messages.openDesktop })).toBeDisabled()
  expect(SandboxDesktopViewer).not.toHaveBeenCalled()
})

test("GUI qualification mounts the existing viewer only after an explicit open gesture", async () => {
  api.listConfigs.mockResolvedValue([
    {
      ...config,
      ...currentProof,
      qualification: "qualified",
      canCreate: true,
      guiQualified: true,
      enablement: manualGui,
    },
  ])
  api.list.mockResolvedValue([
    {
      id: "desktop",
      providerConfigId: "byo",
      generation: 2,
      state: "running",
      deadlineAt: Date.now() + 60000,
      idleTimeoutSeconds: 600,
      createdAt: 1,
      updatedAt: 1,
      cleanupAttempts: 0,
      qualification: "qualified",
    },
  ])
  renderSettings()
  const open = await screen.findByRole("button", { name: messages.openDesktop })
  expect(open).toBeEnabled()
  expect(SandboxDesktopViewer).not.toHaveBeenCalled()
  fireEvent.click(open)
  await waitFor(() => expect(SandboxDesktopViewer).toHaveBeenCalled())
  expect(runSandboxConnectionOperation).toHaveBeenCalledWith(
    expect.objectContaining({
      config: expect.objectContaining({
        target: { kind: "remote", hostId: "chosen-host" },
        desktopId: "desktop",
        generation: 2,
      }),
    }),
    "connect"
  )
  expect(SandboxDesktopViewer).toHaveBeenCalledWith(
    expect.objectContaining({
      connectionId: "desktop",
      enabled: true,
      openDesktop: expect.any(Function),
      managed: expect.objectContaining({ operationsQualified: false }),
    }),
    undefined
  )
  fireEvent.click(screen.getByRole("button", { name: messages.closeDesktop }))
  expect(screen.getByRole("button", { name: messages.openDesktop })).toBeInTheDocument()
})

test("cleanup receipts stay mounted even when no provider is configured", async () => {
  api.listConfigs.mockResolvedValue([])
  renderSettings()
  await waitFor(() => expect(api.listConfigs).toHaveBeenCalled())
  expect(screen.getByTestId("managed-desktop-cleanup")).toBeInTheDocument()
})

test("locked settings mount no owner data or cleanup panel", () => {
  ;(useAccountStore as unknown as jest.Mock).mockImplementation((selector) =>
    selector({ locked: true, unlockedAccountId: "owner" })
  )
  renderSettings()
  expect(api.listConfigs).not.toHaveBeenCalled()
  expect(api.list).not.toHaveBeenCalled()
  expect(screen.queryByTestId("managed-desktop-cleanup")).not.toBeInTheDocument()
})

test.each(["account", "pairing", "lock"])(
  "settings clear quotes and owner resources immediately on %s change",
  async (change) => {
    const view = renderSettings()
    await screen.findByText(messages.unqualified)
    fireEvent.click(screen.getByRole("button", { name: messages.quote }))
    await screen.findByText("Estimated selected-spec price: USD 0.1656/hour")
    api.listConfigs.mockReturnValue(new Promise(() => {}))
    if (change === "pairing")
      (useRemoteHostStore as unknown as jest.Mock).mockImplementation((selector) =>
        selector({ hosts: [{ id: "chosen-host", config: { deviceId: "repaired" } }] })
      )
    else
      (useAccountStore as unknown as jest.Mock).mockImplementation((selector) =>
        selector({ locked: change === "lock", unlockedAccountId: "other" })
      )
    view.rerender(settings())
    expect(
      screen.queryByText("Estimated selected-spec price: USD 0.1656/hour")
    ).not.toBeInTheDocument()
    expect(screen.queryByText("byo")).not.toBeInTheDocument()
  }
)

test("active paired Host settings remain available without a remote Host row", async () => {
  ;(getActiveRuntimeTargetContext as jest.Mock).mockReturnValue({
    accountId: "owner",
    targetId: "paired-host",
    routingGeneration: 1,
  })
  ;(loadCompanionConfig as jest.Mock).mockReturnValue({
    targetId: "paired-host",
    accountId: "owner",
    deviceId: "paired",
  })
  render(
    <NextIntlClientProvider
      locale="en"
      messages={{ settings: { managedDesktops: messages }, managedAcceptance }}
    >
      <ManagedDesktopSettings target={{ kind: "remote", hostId: "companion:paired-host" }} />
    </NextIntlClientProvider>
  )
  expect(await screen.findByText(messages.unqualified)).toBeInTheDocument()
  expect(api.listConfigs).toHaveBeenCalledWith({ kind: "remote", hostId: "companion:paired-host" })
})

test.each([undefined, "owner"])(
  "settings refuse retained registered Host with accountId %s for a fresh other owner",
  (accountId) => {
    ;(useAccountStore as unknown as jest.Mock).mockImplementation((selector) =>
      selector({ locked: false, unlockedAccountId: "other" })
    )
    ;(useRemoteHostStore as unknown as jest.Mock).mockImplementation((selector) =>
      selector({ hosts: [{ id: "chosen-host", config: { deviceId: "paired", accountId } }] })
    )
    renderSettings()
    expect(api.listConfigs).not.toHaveBeenCalled()
    expect(api.list).not.toHaveBeenCalled()
    expect(screen.queryByTestId("managed-desktop-cleanup")).not.toBeInTheDocument()
  }
)

test.each([undefined, 0, 1, 3])(
  "qualified flags with old or absent evidence %s remain visibly dormant",
  async (version) => {
    api.listConfigs.mockResolvedValue([
      {
        ...config,
        ...currentProof,
        qualification: "qualified",
        canCreate: true,
        guiQualified: true,
        enablement: manualGui,
        qualificationEvidenceVersion: version,
      },
    ])
    api.list.mockResolvedValue([
      {
        id: "desktop",
        providerConfigId: "byo",
        generation: 1,
        state: "running",
        deadlineAt: Date.now() + 60000,
        idleTimeoutSeconds: 600,
        createdAt: 1,
        updatedAt: 1,
        cleanupAttempts: 0,
        qualification: "qualified",
      },
    ])
    renderSettings()
    expect(await screen.findByText(messages.unqualified)).toBeVisible()
    expect(screen.queryByText(messages.qualified)).not.toBeInTheDocument()
    expect(screen.getByText("Isolation: VM · Network: Off · Enforcement: Unverified")).toBeVisible()
    expect(screen.getByText(messages.guiDormant)).toBeVisible()
    expect(screen.getByRole("button", { name: messages.openDesktop })).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: messages.quote }))
    await screen.findByText("Estimated selected-spec price: USD 0.1656/hour")
    expect(screen.getByRole("button", { name: messages.create })).toBeDisabled()
    expect(screen.getByRole("button", { name: messages.delete })).toBeEnabled()
    expect(api.authorize).not.toHaveBeenCalled()
  }
)

test.each([
  ["en", messages],
  ["zh-CN", zhMessages],
] as const)(
  "%s labels qualified enforcement as provider policy plus guest kernel",
  async (locale, translated) => {
    api.listConfigs.mockResolvedValue([
      { ...config, ...currentProof, qualification: "qualified", canCreate: true },
    ])
    render(
      <NextIntlClientProvider
        locale={locale}
        messages={{ settings: { managedDesktops: translated }, managedAcceptance }}
      >
        <ManagedDesktopSettings target={{ kind: "remote", hostId: "chosen-host" }} />
      </NextIntlClientProvider>
    )
    expect(await screen.findByText(translated.qualified)).toBeVisible()
    expect(
      screen.getByText(
        translated.attestation
          .replace("{isolation}", translated.isolation.vm)
          .replace("{egress}", translated.egress.off)
          .replace("{enforcement}", translated.enforcement["provider-and-guest-kernel"])
      )
    ).toBeVisible()
  }
)

test("a GUI receipt alone keeps the viewer off until manual GUI is switched on", async () => {
  api.listConfigs.mockResolvedValue([
    { ...config, ...currentProof, qualification: "qualified", canCreate: true, guiQualified: true },
  ])
  api.list.mockResolvedValue([
    {
      id: "desktop",
      providerConfigId: "byo",
      generation: 2,
      state: "running",
      deadlineAt: Date.now() + 60000,
      idleTimeoutSeconds: 600,
      createdAt: 1,
      updatedAt: 1,
      cleanupAttempts: 0,
      qualification: "qualified",
    },
  ])
  renderSettings()
  expect(await screen.findByText(messages.guiDormant)).toBeInTheDocument()
  expect(screen.getByRole("button", { name: messages.openDesktop })).toBeDisabled()
})

test("each configuration gets its own runs and a finished run reloads receipts", async () => {
  api.listConfigs.mockResolvedValue([config, { ...config, id: "other" }])
  renderSettings()
  await waitFor(() => expect(ManagedDesktopQualification).toHaveBeenCalled())
  const watch = watchManagedDesktopQualification as jest.Mock
  expect(watch).toHaveBeenCalledWith(
    { kind: "remote", hostId: "chosen-host" },
    expect.any(Function)
  )
  const onRuns = watch.mock.calls[0][1]
  const run = (runId: string, providerConfigId: string, state: string) => ({
    runId,
    providerConfigId,
    state,
  })
  onRuns([run("a", "byo", "awaitingApproval"), run("b", "other", "passed")])
  await waitFor(() => {
    const props = (ManagedDesktopQualification as jest.Mock).mock.calls.at(-1)[0]
    expect(props.config.id).toBe("other")
    expect(props.runs.map((r: { runId: string }) => r.runId)).toEqual(["b"])
  })
  const reads = api.listConfigs.mock.calls.length
  onRuns([run("a", "byo", "awaitingApproval")])
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(api.listConfigs).toHaveBeenCalledTimes(reads)
  onRuns([run("a", "byo", "passed")])
  await waitFor(() => expect(api.listConfigs).toHaveBeenCalledTimes(reads + 1))
})

test.each([false, true])(
  "operations dormancy notice reflects qualification: %s",
  async (operationsQualified) => {
    api.listConfigs.mockResolvedValue([{ ...config, operationsQualified }])
    api.list.mockResolvedValue([
      {
        id: "desktop",
        providerConfigId: "byo",
        generation: 1,
        state: "running",
        deadlineAt: Date.now() + 60000,
        idleTimeoutSeconds: 600,
        createdAt: 1,
        updatedAt: 1,
        cleanupAttempts: 0,
        qualification: "qualified",
      },
    ])
    const { container } = renderSettings()
    await screen.findByRole("button", { name: messages.openDesktop })
    const notice = container.querySelector('[data-dormant="managed-desktop-operations"]')
    if (operationsQualified) expect(notice).toBeNull()
    else {
      expect(notice).toBeVisible()
      expect(notice).toHaveTextContent(messages.operationsDormant)
    }
  }
)
