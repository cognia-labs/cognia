/**
 * @jest-environment jsdom
 */

import { act, render, waitFor } from "@testing-library/react"

import { toast } from "sonner"
import { openOnPushHost } from "@/lib/companion/push-host"

import { CompanionBootProvider } from "./companion-boot-provider"
import { buildLocalHostFeatureManifest } from "@/lib/platform/host-feature-manifest"
import { updateRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import { restartMobileHostBindings } from "@/lib/companion/mobile-host-binding-lifecycle"
import {
  __resetMobileBootForTesting,
  getMobileBootSnapshot,
  setMobileBootOverlayVisible,
} from "@/lib/boot/mobile-boot-stages"

// ── Navigation mocks ─────────────────────────────────────────────────────────
const replaceMock = jest.fn()
const pushMock = jest.fn()
const pathnameMock = jest.fn(() => "/")
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: replaceMock, push: pushMock, back: jest.fn() }),
  usePathname: () => pathnameMock(),
}))

// ── Module mocks ────────────────────────────────────────────────────────────
const hydrateMock = jest.fn()
const loadCompanionConfigMock = jest.fn((): { deviceId?: string } | null => null)
jest.mock("@/lib/tauri/transport-companion", () => ({
  hydrateCompanionConfig: () => hydrateMock(),
  loadCompanionConfig: () => loadCompanionConfigMock(),
}))
const remoteStepServerOptionsMock = jest.fn()
jest.mock("@/lib/companion/remote-step-server", () => ({
  installRemoteStepServer: (options: unknown) => {
    remoteStepServerOptionsMock(options)
    return () => {}
  },
}))

jest.mock("@/lib/accounts/active-account-id", () => ({ DEFAULT_LOCAL_ACCOUNT_ID: "local_acct_a" }))
const adoptHostsMock = jest.fn(async (): Promise<void> => undefined)
jest.mock("@/lib/companion/mobile-host-adoption", () => ({
  adoptMobileCompanionHosts: () => adoptHostsMock(),
}))
let accountProfileMock: {
  accounts: { id: string }[]
  activeAccountId: string | null
  unlockedAccountId: string | null
} = {
  accounts: [],
  activeAccountId: null,
  unlockedAccountId: null,
}
const accountListeners = new Set<() => void>()
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: {
    getState: () => accountProfileMock,
    subscribe: (listener: () => void) => {
      accountListeners.add(listener)
      return () => accountListeners.delete(listener)
    },
  },
}))

let activeAccountNamespaceMock: string | null = "local_acct_a"
const getActiveHostMock = jest.fn(async (..._args: unknown[]): Promise<unknown> => null)
jest.mock("@/lib/companion/credential-book", () => ({
  activeAccountNamespace: () => activeAccountNamespaceMock,
  companionCredentialBook: () => ({
    getActive: (...args: unknown[]) => getActiveHostMock(...args),
    list: (...args: unknown[]) => listHostsMock(...args),
  }),
}))
const listHostsMock = jest.fn(async (..._args: unknown[]): Promise<unknown[]> => [])
const switchHostMock = jest.fn(async (..._args: unknown[]): Promise<unknown> => undefined)
jest.mock("@/lib/companion/host-orchestration", () => ({
  switchCompanionHost: (...args: unknown[]) => switchHostMock(...args),
}))
const activateAccountDatabaseMock = jest.fn()
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({ settings: { get: () => getSettingsMock() } }),
  withDbReadRetry: (read: () => Promise<unknown>) => read(),
  LEGACY_COGNIA_DB_NAME: "legacy",
  activateAccountDatabase: (...args: unknown[]) => activateAccountDatabaseMock(...args),
  captureDatabaseScope: () => {
    const revision = activateAccountDatabaseMock.mock.calls.length
    return {
      databaseName: accountProfileMock.accounts.length === 0 ? "legacy" : "selected",
      isActive: () => revision === activateAccountDatabaseMock.mock.calls.length,
    }
  },
}))
const setActiveRuntimeTargetContextMock = jest.fn()
jest.mock("@/lib/runtime/runtime-target-context", () => ({
  ...jest.requireActual("@/lib/runtime/runtime-target-context"),
  setActiveRuntimeTargetContext: (...args: unknown[]) => setActiveRuntimeTargetContextMock(...args),
}))
const releasePreviousRuntimeTargetMock = jest.fn(async (..._args: unknown[]) => {})
const registerCompanionRuntimeTargetMock = jest.fn().mockResolvedValue({ id: "host-a" })
jest.mock("@/lib/runtime/account-runtime-target", () => ({
  releasePreviousRuntimeTarget: (...args: unknown[]) => releasePreviousRuntimeTargetMock(...args),
  registerCompanionRuntimeTarget: (...args: unknown[]) =>
    registerCompanionRuntimeTargetMock(...args),
}))
const hostSnapshotMock = jest.fn(() => ({
  compatible: true,
  operations: ["agent_send"],
  grants: ["claude.chat"],
}))
const setRuntimeSnapshotMock = jest.fn()
jest.mock("@/lib/runtime/runtime-snapshot-store", () => ({
  runtimeHostSnapshotFromManifest: () => hostSnapshotMock(),
  setRuntimeSnapshot: (...args: unknown[]) => setRuntimeSnapshotMock(...args),
  updateRuntimeSnapshot: jest.fn(),
}))
jest.mock("@/lib/runtime/runtime-target-lifecycle", () => ({
  ...jest.requireActual("@/lib/runtime/runtime-target-lifecycle"),
  registerRuntimeTargetSubscriptionStopper: () => jest.fn(),
}))
const classifyWsHostMock = jest.fn((_url: string): string => "ws-lan")
jest.mock("@/lib/connectivity/lan-classify", () => ({
  classifyWsHost: (url: string) => classifyWsHostMock(url),
}))
const transportCallMock = jest.fn().mockResolvedValue({ schemaVersion: 2 })
// Optional members are attached per test (see the capability-reporter case);
// they must be absent by default so the reporter branch stays off.
const mockTransport: Record<string, unknown> = {
  call: (...args: unknown[]) => transportCallMock(...args),
  subscribe: jest.fn().mockReturnValue(() => {}),
}
const updateSnapshotMock = jest.mocked(updateRuntimeSnapshot)

/** Give the transport observable planes, both ready; returns how to move them. */
function observePlanes(): (patch: { rpc?: string; events?: string }) => void {
  let health: { rpc: string; events: string } = { rpc: "ready", events: "ready" }
  const listeners = new Set<(health: { rpc: string; events: string }) => void>()
  mockTransport.getPlaneHealth = () => health
  mockTransport.onPlaneHealthChange = (listener: (next: typeof health) => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  return (patch) => {
    health = { ...health, ...patch }
    for (const listener of [...listeners]) listener(health)
  }
}
jest.mock("@/lib/tauri/transport-instance", () => ({
  // Getter, not a value: the factory is hoisted above `mockTransport`'s
  // initialisation, so a direct reference would hit the TDZ.
  get transport() {
    return mockTransport
  },
}))
const createCapabilityReportMock = jest.fn((..._args: unknown[]) => jest.fn())
jest.mock("@/lib/companion/capability-reporter", () => ({
  createCapabilityReport: (...args: unknown[]) => createCapabilityReportMock(...args),
}))

const closeReceiverMock = jest.fn()
const openReceiverMock = jest.fn((..._args: unknown[]) => closeReceiverMock)
jest.mock("@/lib/thread-handoff/receiver", () => ({
  openThreadHandoffReceiver: (...args: unknown[]) => openReceiverMock(...args),
}))

const hostStateStopMock = jest.fn()
const hostStateResyncMock = jest.fn().mockResolvedValue(undefined)
const installHostStateSyncMock = jest.fn().mockResolvedValue({
  status: { migrationStage: "host-authoritative" },
  stop: hostStateStopMock,
  resync: hostStateResyncMock,
})
jest.mock("@/lib/sync/host-state-service", () => ({
  hostStateStatusAllowsWrites: () => true,
  installHostStateSyncForTarget: (...args: unknown[]) => installHostStateSyncMock(...args),
}))

const getSettingsMock = jest.fn(async () => ({}) as Record<string, unknown>)
const saveSettingsMock = jest.fn(async (_patch: Record<string, unknown>, _options?: unknown) => {})
jest.mock("@/lib/db/settings", () => ({
  saveSettings: (patch: Record<string, unknown>, options?: unknown) =>
    saveSettingsMock(patch, options),
}))

const runSyncDownMock = jest.fn()
const behindRetryTeardown = jest.fn()
const installBehindTableRetryMock = jest.fn((_opts: unknown) => behindRetryTeardown)
const installForegroundSyncMock = jest.fn()
const installEventDrivenSyncMock = jest.fn()
const installWorkflowRunStatusSyncMock = jest.fn()
const installNetworkSyncMock = jest.fn(async () => () => {})
const installResumeSyncMock = jest.fn(async () => () => {})
jest.mock("@/lib/sync/companion-sync", () => ({
  runSyncDown: (...args: unknown[]) => runSyncDownMock(...args),
  // The provider awaits `critical` only. Standing it on the same mock keeps
  // every "how many pulls did the boot do" assertion meaningful, and mirrors
  // the real contract: `critical` rejects on a broken pipeline, `whenComplete`
  // never does.
  runStagedSyncDown: (...args: unknown[]) => {
    const critical = Promise.resolve().then(() => runSyncDownMock(...args))
    return { critical, whenComplete: critical.catch(() => []) }
  },
  recoverMirror: async (opts: unknown) => {
    await runSyncDownMock(opts)
  },
  assertMirrorAnswered: (outcomes: Array<{ ok: boolean }> | undefined) => {
    if (outcomes?.length && !outcomes.some((outcome) => outcome.ok)) {
      throw new Error("No mirrored table could be read")
    }
  },
  installBehindTableRetry: (opts: unknown) => installBehindTableRetryMock(opts),
  installForegroundSync: (...args: []) => installForegroundSyncMock(...args),
  installEventDrivenSync: (...args: []) => installEventDrivenSyncMock(...args),
  installWorkflowRunStatusSync: (...args: []) => installWorkflowRunStatusSyncMock(...args),
  installNetworkSync: (...args: []) => installNetworkSyncMock(...args),
  installResumeSync: (...args: []) => installResumeSyncMock(...args),
}))

const registerPushMock = jest.fn()
const reportPushTokenMock = jest.fn()
/** The app language each report carried, oldest first. */
const mockReportedLocales: Array<string | undefined> = []
let pushTokenChangeHandler:
  ((registration: { token: string; platform: "android"; provider: "hms" }) => void) | null = null
const pushTokenChangeUnsubMock = jest.fn(async () => {})
const subscribePushTokenChangesMock = jest.fn(async (handler: typeof pushTokenChangeHandler) => {
  pushTokenChangeHandler = handler
  return pushTokenChangeUnsubMock
})
jest.mock("@/lib/push/push-notifications", () => ({
  registerPushNotifications: (options?: unknown) => registerPushMock(options),
  reportPushTokenToDesktop: (
    token: string,
    platform: string,
    _transport?: unknown,
    provider?: string,
    locale?: string
  ) => {
    mockReportedLocales.push(locale)
    return provider
      ? reportPushTokenMock(token, platform, provider)
      : reportPushTokenMock(token, platform)
  },
  subscribeToPushTokenChanges: (handler: typeof pushTokenChangeHandler) =>
    subscribePushTokenChangesMock(handler),
}))

const uninstallPushBridgeMock = jest.fn(async () => {})
const installPushBridgeMock = jest.fn()
jest.mock("@/lib/notifications/inbound-push", () => ({
  installPushNotificationBridge: (observer: (delivery: unknown) => void, topicOf: unknown) =>
    installPushBridgeMock(observer, topicOf),
}))

const toastFn = jest.fn()
jest.mock("sonner", () => ({
  toast: Object.assign((...args: unknown[]) => toastFn(...args), {
    error: jest.fn(),
    info: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
  }),
}))

const shellInfoMock = jest.fn(async () => ({ kind: "unsupported" as const }))
jest.mock("@/lib/capacitor/device", () => {
  const actual = jest.requireActual("@/lib/capacitor/device")
  return {
    ...actual,
    getDeviceInfo: () => shellInfoMock(),
  }
})

const logInfo = jest.fn()
const logWarn = jest.fn()
jest.mock("@cognia/logging", () => {
  const actual = jest.requireActual("@cognia/logging")
  return {
    ...actual,
    loggers: {
      ...actual.loggers,
      shell: {
        info: (...args: unknown[]) => logInfo(...args),
        warn: (...args: unknown[]) => logWarn(...args),
        error: jest.fn(),
      },
    },
  }
})

// Wave 1.4–1.7 native wrappers — stubbed so the dynamic import never tries
// to resolve the real Capacitor proxies (which throw on .then() in jsdom).
const deeplinkUnsubMock = jest.fn<void, []>()
const deeplinkSubscribeMock = jest.fn(async (_handler: unknown) => deeplinkUnsubMock)
const getLaunchRouteMock = jest.fn(async (): Promise<unknown> => null)
jest.mock("@/lib/capacitor/deeplink", () => ({
  subscribe: (handler: unknown) => deeplinkSubscribeMock(handler),
  getLaunchRoute: () => getLaunchRouteMock(),
}))
const nextPendingFileShareMock = jest.fn(
  async (_isFinished: unknown): Promise<string | null> => null
)
const listPendingSharesMock = jest.fn()
jest.mock("@/lib/capacitor/share-intake", () => ({
  listPendingShares: () => listPendingSharesMock(),
  nextPendingFileShare: (isFinished: unknown) => nextPendingFileShareMock(isFinished),
}))
const registerNativePluginsMock = jest.fn(
  async (): Promise<{
    kind: "registered" | "unavailable" | "skipped"
    registered: string[]
    available: string[]
  }> => ({
    kind: "registered",
    registered: [],
    available: [],
  })
)
jest.mock("@/lib/capacitor/register-plugins", () => ({
  registerNativePlugins: () => registerNativePluginsMock(),
}))
jest.mock("@/lib/capacitor/splash-screen", () => ({
  hide: jest.fn(async () => ({ kind: "ok" })),
}))
const syncStatusBarMock = jest.fn(async () => ({ kind: "ok" }))
jest.mock("@/lib/capacitor/status-bar", () => ({
  syncWithTheme: (...args: unknown[]) => syncStatusBarMock(...(args as [])),
}))
const syncNavBarMock = jest.fn(async () => ({ kind: "ok" }))
jest.mock("@/lib/capacitor/navigation-bar", () => ({
  syncWithTheme: (...args: unknown[]) => syncNavBarMock(...(args as [])),
}))
const localNotifActionUnsubMock = jest.fn()
const onLocalNotifActionMock = jest.fn(async (_handler: unknown) => localNotifActionUnsubMock)
const notificationPermissionUnsubMock = jest.fn()
let notificationPermissionHandler: (() => void) | null = null
const subscribeNotificationPermissionMock = jest.fn((handler: () => void) => {
  notificationPermissionHandler = handler
  return notificationPermissionUnsubMock
})
const checkPermissionMock = jest.fn()
const rearmReminderMock = jest.fn()
jest.mock("@/lib/data/backup-reminder", () => ({
  rearmBackupReminder: () => rearmReminderMock(),
}))
jest.mock("@/lib/capacitor/local-notifications", () => ({
  checkPermission: () => checkPermissionMock(),
  DEFAULT_CHANNEL_ID: "cognia-default",
  SILENT_CHANNEL_ID: "cognia-silent",
  ensureChannel: jest.fn(async () => ({ kind: "ok" })),
  onAction: (handler: unknown) => onLocalNotifActionMock(handler),
  subscribeNotificationPermissionGranted: (handler: () => void) =>
    subscribeNotificationPermissionMock(handler),
}))
const backButtonUnsubMock = jest.fn()
const subscribeBackButtonMock = jest.fn(
  async (_handler: (e: { canGoBack: boolean }) => void) => backButtonUnsubMock
)
const minimizeAppMock = jest.fn(async () => ({ kind: "ok" as const, value: undefined }))
const appStateMock = jest.fn(async (_handler: (event: { isActive: boolean }) => void) => () => {})
jest.mock("@/lib/capacitor/app", () => ({
  subscribeAppStateChange: (handler: (event: { isActive: boolean }) => void) =>
    appStateMock(handler),
  subscribeBackButton: (handler: (e: { canGoBack: boolean }) => void) =>
    subscribeBackButtonMock(handler),
  minimizeApp: () => minimizeAppMock(),
}))
jest.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "light", theme: "light", setTheme: jest.fn() }),
}))

beforeEach(() => {
  replaceMock.mockReset()
  pushMock.mockReset()
  pathnameMock.mockReset().mockReturnValue("/")
  hydrateMock.mockReset()
  getSettingsMock.mockReset().mockResolvedValue({})
  saveSettingsMock.mockReset().mockResolvedValue(undefined)
  runSyncDownMock.mockReset().mockResolvedValue([])
  installForegroundSyncMock.mockReset().mockReturnValue(() => {})
  installEventDrivenSyncMock.mockReset().mockReturnValue(() => {})
  installWorkflowRunStatusSyncMock.mockReset().mockReturnValue(() => {})
  registerPushMock.mockReset().mockResolvedValue({ kind: "permission_denied" })
  reportPushTokenMock.mockReset().mockResolvedValue({ ok: true })
  mockReportedLocales.length = 0
  pushTokenChangeHandler = null
  pushTokenChangeUnsubMock.mockClear()
  subscribePushTokenChangesMock.mockClear()
  uninstallPushBridgeMock.mockClear()
  installPushBridgeMock.mockReset().mockResolvedValue(uninstallPushBridgeMock)
  toastFn.mockReset()
  logInfo.mockReset()
  logWarn.mockReset()
  deeplinkUnsubMock.mockReset()
  deeplinkSubscribeMock.mockClear()
  getLaunchRouteMock.mockReset().mockResolvedValue(null)
  nextPendingFileShareMock.mockReset().mockResolvedValue(null)
  listPendingSharesMock.mockReset().mockResolvedValue([])
  checkPermissionMock.mockReset().mockResolvedValue({ kind: "ok", value: "denied" })
  rearmReminderMock.mockReset().mockResolvedValue("rearmed")
  appStateMock.mockClear()
  jest.mocked(toast.error).mockClear()
  subscribeBackButtonMock.mockClear()
  backButtonUnsubMock.mockClear()
  onLocalNotifActionMock.mockClear()
  localNotifActionUnsubMock.mockClear()
  notificationPermissionHandler = null
  subscribeNotificationPermissionMock.mockClear()
  notificationPermissionUnsubMock.mockClear()
  minimizeAppMock.mockClear()
  registerNativePluginsMock.mockClear()
  syncStatusBarMock.mockClear()
  syncNavBarMock.mockClear()
  transportCallMock.mockReset().mockResolvedValue({ schemaVersion: 2 })
  releasePreviousRuntimeTargetMock.mockReset().mockResolvedValue(undefined)
  registerCompanionRuntimeTargetMock.mockReset().mockResolvedValue({ id: "host-a" })
  installHostStateSyncMock.mockClear()
  hostStateStopMock.mockClear()
  hostStateResyncMock.mockClear()
  hostSnapshotMock.mockReset().mockReturnValue({
    compatible: true,
    operations: ["agent_send"],
    grants: ["claude.chat"],
  })
  getActiveHostMock.mockReset().mockResolvedValue(null)
  listHostsMock.mockReset().mockResolvedValue([])
  switchHostMock.mockReset().mockResolvedValue(undefined)
  accountListeners.clear()
  adoptHostsMock.mockReset().mockResolvedValue(undefined)
  classifyWsHostMock.mockReset().mockReturnValue("ws-lan")
  remoteStepServerOptionsMock.mockClear()
  loadCompanionConfigMock.mockReset().mockReturnValue(null)
  accountProfileMock = { accounts: [], activeAccountId: null, unlockedAccountId: null }
  activeAccountNamespaceMock = "local_acct_a"
  activateAccountDatabaseMock.mockClear()
  setActiveRuntimeTargetContextMock.mockClear()
  setRuntimeSnapshotMock.mockClear()
  createCapabilityReportMock.mockClear()
  openReceiverMock.mockClear()
  closeReceiverMock.mockClear()
  delete mockTransport.getConnectionState
  delete mockTransport.onConnectionStateChange
  delete mockTransport.getPlaneHealth
  delete mockTransport.onPlaneHealthChange
  __resetMobileBootForTesting()
  delete (window as { Capacitor?: unknown }).Capacitor
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

function setMobile() {
  ;(window as { Capacitor?: { isNativePlatform: () => boolean } }).Capacitor = {
    isNativePlatform: () => true,
  }
}

const pairedConfig = {
  baseUrl: "http://test:7890",
  devicePrivateKeyJwk: { kty: "EC", crv: "P-256", d: "private" },
  deviceKeyThumbprint: "thumbprint",
  deviceId: "abc",
  serverVersion: "1.0",
}

describe("<CompanionBootProvider /> — platform gates", () => {
  it("does nothing on web", async () => {
    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await new Promise((r) => setTimeout(r, 0))
    expect(hydrateMock).not.toHaveBeenCalled()
    expect(replaceMock).not.toHaveBeenCalled()
    expect(runSyncDownMock).not.toHaveBeenCalled()
    expect(registerNativePluginsMock).not.toHaveBeenCalled()
  })

  it("does nothing on Tauri", async () => {
    ;(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {}
    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await new Promise((r) => setTimeout(r, 0))
    expect(hydrateMock).not.toHaveBeenCalled()
  })
})

describe("<CompanionBootProvider /> — theme sync vs plugin registration", () => {
  it("defers the first status/nav bar sync until native plugins are registered", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null)
    getSettingsMock.mockResolvedValueOnce({ mobileRuntimeMode: "standalone" })

    let resolveRegistration: (() => void) | undefined
    registerNativePluginsMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRegistration = () => resolve({ kind: "registered", registered: [], available: [] })
        }) as ReturnType<typeof registerNativePluginsMock>
    )

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    // Registration still pending → the theme effect must NOT have fired yet
    // (before the fix its first run raced ahead and no-opped as unsupported).
    await new Promise((r) => setTimeout(r, 0))
    expect(syncStatusBarMock).not.toHaveBeenCalled()
    expect(syncNavBarMock).not.toHaveBeenCalled()

    resolveRegistration?.()
    await waitFor(() => expect(syncStatusBarMock).toHaveBeenCalled())
    expect(syncNavBarMock).toHaveBeenCalled()
  })
})

describe("<CompanionBootProvider /> — Android hardware back", () => {
  it("registers the backButton policy even in standalone mode", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null)
    getSettingsMock.mockResolvedValueOnce({ mobileRuntimeMode: "standalone" })

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() => expect(subscribeBackButtonMock).toHaveBeenCalledTimes(1))
    const handler = subscribeBackButtonMock.mock.calls[0][0]

    const historyBack = jest.spyOn(window.history, "back").mockImplementation(() => {})
    try {
      handler({ canGoBack: true })
      expect(historyBack).toHaveBeenCalledTimes(1)
      expect(minimizeAppMock).not.toHaveBeenCalled()

      handler({ canGoBack: false })
      expect(minimizeAppMock).toHaveBeenCalledTimes(1)
      expect(historyBack).toHaveBeenCalledTimes(1) // unchanged
    } finally {
      historyBack.mockRestore()
    }
  })

  it("closes an open overlay before navigating or backgrounding the app", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null)
    getSettingsMock.mockResolvedValueOnce({ mobileRuntimeMode: "standalone" })

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() => expect(subscribeBackButtonMock).toHaveBeenCalledTimes(1))
    const handler = subscribeBackButtonMock.mock.calls[0][0]

    // Stand-in for an open Radix sheet: it answers Escape and claims the key.
    const sheet = document.createElement("div")
    sheet.setAttribute("role", "dialog")
    sheet.setAttribute("data-state", "open")
    document.body.appendChild(sheet)
    const onEscape = jest.fn((event: KeyboardEvent) => {
      if (event.key === "Escape") event.preventDefault()
    })
    document.addEventListener("keydown", onEscape, { capture: true })
    const historyBack = jest.spyOn(window.history, "back").mockImplementation(() => {})
    try {
      handler({ canGoBack: false })
      expect(onEscape).toHaveBeenCalledTimes(1)
      expect(minimizeAppMock).not.toHaveBeenCalled()

      handler({ canGoBack: true })
      expect(onEscape).toHaveBeenCalledTimes(2)
      expect(historyBack).not.toHaveBeenCalled()
    } finally {
      historyBack.mockRestore()
      document.removeEventListener("keydown", onEscape, { capture: true })
      sheet.remove()
    }
  })
})

describe("<CompanionBootProvider /> — local-notification taps", () => {
  it("routes a tapped notification via its extra.route payload", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null)
    getSettingsMock.mockResolvedValueOnce({ mobileRuntimeMode: "standalone" })

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() => expect(onLocalNotifActionMock).toHaveBeenCalledTimes(1))
    const handler = onLocalNotifActionMock.mock.calls[0][0] as (a: {
      actionId: string
      notification: { id: number; extra?: Record<string, unknown> }
    }) => void

    handler({ actionId: "tap", notification: { id: 9101, extra: { route: "/me/backup" } } })
    expect(pushMock).toHaveBeenCalledWith("/me/backup")

    // Non-path / missing routes are ignored.
    handler({ actionId: "tap", notification: { id: 9102, extra: { route: "https://evil" } } })
    handler({ actionId: "tap", notification: { id: 9103 } })
    expect(pushMock).toHaveBeenCalledTimes(1)
  })
})

describe("<CompanionBootProvider /> — cold-start deeplink replay", () => {
  const shareRoute = {
    kind: "share_target" as const,
    text: "hello",
    raw: "cognia://share?text=hello",
  }

  it.each(["launch", "live"])(
    "lets a %s pairing link reach the form before an unpaired redirect can replace it",
    async (source) => {
      setMobile()
      hydrateMock.mockResolvedValue(null)
      getSettingsMock.mockResolvedValue({ mobileRuntimeMode: "paired" })
      const link = { kind: "pair_qr", payload: "fixture", raw: "cognia://pair?payload=fixture" }
      getLaunchRouteMock.mockImplementationOnce(async () => {
        if (source === "launch") return link
        const receive = deeplinkSubscribeMock.mock.calls[0]![0] as (route: unknown) => void
        receive(link)
        return null
      })

      render(
        <CompanionBootProvider>
          <div>child</div>
        </CompanionBootProvider>
      )

      await waitFor(() => expect(getMobileBootSnapshot().settled).toBe(true))
      expect(pushMock).toHaveBeenCalledTimes(1)
      expect(pushMock).toHaveBeenCalledWith("/pair?payload=fixture")
      expect(replaceMock).not.toHaveBeenCalled()

      const { restartMobileHostBindings } =
        await import("@/lib/companion/mobile-host-binding-lifecycle")
      await act(async () => restartMobileHostBindings())
      expect(replaceMock).toHaveBeenCalledWith("/pair")
    }
  )

  it("replays the launch deeplink when the app was cold-started by a URL", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null)
    getSettingsMock.mockResolvedValueOnce({ mobileRuntimeMode: "standalone" })
    getLaunchRouteMock.mockResolvedValueOnce(shareRoute)

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/share-target?text=hello"))
    expect(pushMock).toHaveBeenCalledTimes(1)
  })

  it("does not double-dispatch when the live listener already handled the same URL", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null)
    getSettingsMock.mockResolvedValueOnce({ mobileRuntimeMode: "standalone" })

    // Hold the launch-route promise open until the live listener has fired.
    let resolveLaunch: ((route: unknown) => void) | undefined
    getLaunchRouteMock.mockImplementationOnce(
      () => new Promise<unknown>((resolve) => (resolveLaunch = resolve))
    )

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() => expect(deeplinkSubscribeMock).toHaveBeenCalled())
    const handler = deeplinkSubscribeMock.mock.calls[0]?.[0] as (route: unknown) => void
    handler(shareRoute)
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/share-target?text=hello"))

    resolveLaunch?.(shareRoute)
    await new Promise((r) => setTimeout(r, 0))
    expect(pushMock).toHaveBeenCalledTimes(1)
  })
})

describe("<CompanionBootProvider /> — replayed share and orphaned sign-in", () => {
  const SHARE_ID = "3f2b1c9e-7a44-4d0b-9b8f-2c1d5e6f7a80"
  afterEach(() => localStorage.clear())

  it("does not reopen a share the person already finished when a recreated Activity replays it", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null)
    getSettingsMock.mockResolvedValueOnce({ mobileRuntimeMode: "standalone" })
    localStorage.setItem(
      "cognia.share-intent.finished",
      JSON.stringify([{ id: SHARE_ID, at: Date.now() }])
    )
    getLaunchRouteMock.mockResolvedValueOnce({
      kind: "share_target",
      text: "hello",
      shareId: SHARE_ID,
      raw: `cognia://share?text=hello&shareId=${SHARE_ID}`,
    })

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() => expect(getLaunchRouteMock).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 0))
    expect(pushMock).not.toHaveBeenCalled()
  })

  it("still opens an unfinished share carrying an id", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null)
    getSettingsMock.mockResolvedValueOnce({ mobileRuntimeMode: "standalone" })
    getLaunchRouteMock.mockResolvedValueOnce({
      kind: "share_target",
      text: "hello",
      shareId: SHARE_ID,
      raw: `cognia://share?text=hello&shareId=${SHARE_ID}`,
    })

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() =>
      expect(pushMock).toHaveBeenCalledWith(`/share-target?text=hello&shareId=${SHARE_ID}`)
    )
  })
})

describe("<CompanionBootProvider /> — abandoned file shares (F6)", () => {
  const SHARE_ID = "3f2b1c9e-7a44-4d0b-9b8f-2c1d5e6f7a80"

  it("opens the share screen again for copied files nobody put in a draft", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null)
    getSettingsMock.mockResolvedValueOnce({ mobileRuntimeMode: "standalone" })
    nextPendingFileShareMock.mockResolvedValueOnce(SHARE_ID)

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() =>
      expect(pushMock).toHaveBeenCalledWith(`/share-target?shareId=${SHARE_ID}&files=1`)
    )
    // Asks with the ledger of finished shares, so it never reopens one of those.
    const isFinished = nextPendingFileShareMock.mock.calls[0]?.[0] as (id: string) => boolean
    localStorage.setItem(
      "cognia.share-intent.finished",
      JSON.stringify([{ id: SHARE_ID, at: Date.now() }])
    )
    expect(isFinished(SHARE_ID)).toBe(true)
    localStorage.clear()
  })

  it("keeps the explicit cold start session instead of opening an abandoned share", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null)
    getSettingsMock.mockResolvedValueOnce({ mobileRuntimeMode: "standalone" })
    nextPendingFileShareMock.mockResolvedValueOnce(SHARE_ID)
    getLaunchRouteMock.mockResolvedValueOnce({
      kind: "open_session",
      sessionId: "wanted",
      raw: "cognia://session/wanted",
    })
    render(
      <CompanionBootProvider>
        <div />
      </CompanionBootProvider>
    )
    await waitFor(() => expect(subscribeBackButtonMock).toHaveBeenCalled())
    expect(pushMock.mock.calls).toEqual([["/?session=wanted"]])
  })

  it("honors a newer deep link while looking up unfinished files", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null)
    getSettingsMock.mockResolvedValueOnce({ mobileRuntimeMode: "standalone" })
    let finish!: (value: string) => void
    nextPendingFileShareMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    render(
      <CompanionBootProvider>
        <div />
      </CompanionBootProvider>
    )
    await waitFor(() => expect(nextPendingFileShareMock).toHaveBeenCalled())
    const open = deeplinkSubscribeMock.mock.calls[0][0] as (route: unknown) => void
    open({ kind: "open_session", sessionId: "wanted", raw: "cognia://session/wanted" })
    await act(async () => finish(SHARE_ID))
    expect(pushMock.mock.calls).toEqual([["/?session=wanted"]])
  })

  it("picks up fresh extension shares and restored notification permission on resume outside Settings", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null)
    getSettingsMock.mockResolvedValueOnce({ mobileRuntimeMode: "standalone" })
    render(
      <CompanionBootProvider>
        <div />
      </CompanionBootProvider>
    )
    await waitFor(() => expect(appStateMock).toHaveBeenCalled())
    const state = appStateMock.mock.calls[0][0]
    state({ isActive: false })
    listPendingSharesMock.mockResolvedValueOnce([{ shareId: SHARE_ID, createdAt: Date.now() }])
    checkPermissionMock.mockResolvedValue({ kind: "ok", value: "granted" })
    await act(async () => state({ isActive: true }))
    expect(pushMock).toHaveBeenCalledWith(`/share-target?shareId=${SHARE_ID}&files=1`)
    expect(rearmReminderMock).toHaveBeenCalledTimes(1)
    state({ isActive: false })
    listPendingSharesMock.mockResolvedValueOnce([{ shareId: SHARE_ID, createdAt: 1 }])
    await act(async () => state({ isActive: true }))
    expect(pushMock).toHaveBeenCalledTimes(1)
    expect(rearmReminderMock).toHaveBeenCalledTimes(1)
  })

  it("does not look for one when the launch itself was a share", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null)
    getSettingsMock.mockResolvedValueOnce({ mobileRuntimeMode: "standalone" })
    getLaunchRouteMock.mockResolvedValueOnce({
      kind: "share_target",
      shareId: SHARE_ID,
      files: true,
      raw: `cognia://share?shareId=${SHARE_ID}&files=1`,
    })

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() =>
      expect(pushMock).toHaveBeenCalledWith(`/share-target?shareId=${SHARE_ID}&files=1`)
    )
    expect(nextPendingFileShareMock).not.toHaveBeenCalled()
  })
})

describe("<CompanionBootProvider /> — unpaired", () => {
  it("redirects to the first-run flow when unpaired and no mode chosen", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null)
    getSettingsMock.mockResolvedValueOnce({}) // no mobileRuntimeMode yet

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    // The standalone/paired fork moved into the first-run flow (ADR-0122);
    // an unset mode means that fork was never answered.
    await waitFor(() => expect(replaceMock).toHaveBeenCalledWith("/onboarding"))
    // Native plugin proxies are registered on every mobile boot, even unpaired.
    expect(registerNativePluginsMock).toHaveBeenCalled()
    // Sync + push should NOT run when there's no pairing.
    expect(runSyncDownMock).not.toHaveBeenCalled()
    expect(registerPushMock).not.toHaveBeenCalled()
  })

  it("redirects to /pair when the user chose pairing but isn't paired yet", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null)
    getSettingsMock.mockResolvedValueOnce({ mobileRuntimeMode: "paired" })

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() => expect(replaceMock).toHaveBeenCalledWith("/pair"))
  })

  it("registers and reports push as soon as an unpaired session finishes pairing", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null).mockResolvedValueOnce(pairedConfig)
    getSettingsMock.mockResolvedValue({ mobileRuntimeMode: "paired" })
    registerPushMock.mockResolvedValueOnce({
      kind: "registered",
      token: "tok-after-pair",
      platform: "android",
    })

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() => expect(notificationPermissionHandler).not.toBeNull())
    await waitFor(() => expect(hydrateMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(replaceMock).toHaveBeenCalledWith("/pair"))
    await act(async () => {
      notificationPermissionHandler?.()
    })
    expect(registerPushMock).not.toHaveBeenCalled()
    expect(reportPushTokenMock).not.toHaveBeenCalled()

    await act(async () => restartMobileHostBindings())
    await waitFor(() =>
      expect(reportPushTokenMock).toHaveBeenCalledWith("tok-after-pair", "android")
    )
    expect(registerPushMock).toHaveBeenCalledTimes(1)
    expect(reportPushTokenMock).toHaveBeenCalledTimes(1)
    expect(registerPushMock).toHaveBeenCalledWith({ requestPermission: false })
  })

  it("skips companion sync/push entirely in standalone (BYOK) mode", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(null)
    getSettingsMock.mockResolvedValueOnce({ mobileRuntimeMode: "standalone" })

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() => expect(getSettingsMock).toHaveBeenCalled())
    expect(replaceMock).not.toHaveBeenCalled()
    expect(runSyncDownMock).not.toHaveBeenCalled()
    expect(registerPushMock).not.toHaveBeenCalled()
  })

  describe("a phone that runs on its own and keeps a pairing (H01)", () => {
    const mountStandalone = () => {
      setMobile()
      getSettingsMock.mockResolvedValue({ mobileRuntimeMode: "standalone" })
      return render(
        <CompanionBootProvider>
          <div>child</div>
        </CompanionBootProvider>
      )
    }

    it("receives handoffs without becoming a client of the Host", async () => {
      hydrateMock.mockResolvedValue(pairedConfig)
      const view = mountStandalone()
      await waitFor(() => expect(openReceiverMock).toHaveBeenCalledTimes(1))
      expect(openReceiverMock).toHaveBeenCalledWith(
        expect.objectContaining({ transport: mockTransport, deviceId: pairedConfig.deviceId })
      )
      expect(runSyncDownMock).not.toHaveBeenCalled()
      expect(installHostStateSyncMock).not.toHaveBeenCalled()
      expect(notificationPermissionHandler).not.toBeNull()
      await act(async () => {
        notificationPermissionHandler?.()
      })
      expect(registerPushMock).not.toHaveBeenCalled()
      expect(reportPushTokenMock).not.toHaveBeenCalled()
      expect(updateSnapshotMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ connectionState: "online" })
      )
      view.unmount()
      await waitFor(() => expect(closeReceiverMock).toHaveBeenCalledTimes(1))
    })

    it("starts receiving when it is paired while running, and stops when it is not", async () => {
      hydrateMock.mockResolvedValue(null)
      mountStandalone()
      await waitFor(() => expect(hydrateMock).toHaveBeenCalled())
      expect(openReceiverMock).not.toHaveBeenCalled()
      hydrateMock.mockResolvedValue(pairedConfig)
      act(() => {
        window.dispatchEvent(new Event("cognia:companion-config-changed"))
      })
      await waitFor(() => expect(openReceiverMock).toHaveBeenCalledTimes(1))
      // It becomes a client of the Host: the Host owns its conversations now.
      getSettingsMock.mockResolvedValue({ mobileRuntimeMode: "paired" })
      const { restartMobileHostBindings } =
        await import("@/lib/companion/mobile-host-binding-lifecycle")
      await act(async () => restartMobileHostBindings())
      expect(closeReceiverMock).toHaveBeenCalledTimes(1)
      expect(openReceiverMock).toHaveBeenCalledTimes(1)
    })

    it("still boots when the pairing cannot be read", async () => {
      hydrateMock.mockRejectedValue(new Error("vault"))
      mountStandalone()
      await waitFor(() => expect(getMobileBootSnapshot().settled).toBe(true))
      expect(openReceiverMock).not.toHaveBeenCalled()
    })
  })

  it("does not redirect when already on an onboarding route (/onboarding)", async () => {
    setMobile()
    pathnameMock.mockReturnValue("/onboarding")
    hydrateMock.mockResolvedValueOnce(null)

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() => expect(hydrateMock).toHaveBeenCalled())
    expect(replaceMock).not.toHaveBeenCalled()
  })
})

describe("<CompanionBootProvider /> — paired", () => {
  it("installs HostState sync for the registered runtime target and stops it on unmount", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(pairedConfig)
    transportCallMock.mockResolvedValueOnce(
      buildLocalHostFeatureManifest({ platform: "tauri", hostId: "host-a" })
    )

    const view = render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() =>
      expect(installHostStateSyncMock).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: "local_acct_a", runtimeTargetId: "host-a" })
      )
    )
    view.unmount()
    expect(hostStateStopMock).toHaveBeenCalledTimes(1)
  })

  it("addresses host-state in the Host's namespace when the manifest declares one", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(pairedConfig)
    // `host-a` is the id this phone filed the pairing under; the desktop Host
    // stores its host-state channels under its own local runtime.
    transportCallMock.mockResolvedValueOnce(
      buildLocalHostFeatureManifest({
        platform: "tauri",
        hostId: "host-a",
        hostStateScope: { accountId: "local_acct_a", runtimeTargetId: "local-host" },
      })
    )

    const view = render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() =>
      expect(installHostStateSyncMock).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: "local_acct_a", runtimeTargetId: "local-host" })
      )
    )
    expect(installHostStateSyncMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ runtimeTargetId: "host-a" })
    )
    view.unmount()
  })

  it("does not install host bindings when target registration fails", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(pairedConfig)
    registerCompanionRuntimeTargetMock.mockResolvedValueOnce(null)

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() => expect(registerCompanionRuntimeTargetMock).toHaveBeenCalled())
    expect(transportCallMock).not.toHaveBeenCalledWith("host_feature_manifest", {})
    expect(installHostStateSyncMock).not.toHaveBeenCalled()
  })

  it("aborts the Host sync lifetime when its bindings unmount", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(pairedConfig)
    const view = render(
      <CompanionBootProvider>
        <div />
      </CompanionBootProvider>
    )
    await waitFor(() => expect(runSyncDownMock).toHaveBeenCalled())
    const signal = runSyncDownMock.mock.calls[0][0].signal as AbortSignal
    expect(signal.aborted).toBe(false)
    view.unmount()
    expect(signal.aborted).toBe(true)
  })

  it("triggers sync + installs listeners + registers push when paired", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(pairedConfig)
    registerPushMock.mockResolvedValueOnce({
      kind: "registered",
      token: "tok-123",
      platform: "ios",
    })

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() => expect(runSyncDownMock).toHaveBeenCalled())
    expect(installForegroundSyncMock).toHaveBeenCalled()
    expect(installEventDrivenSyncMock).toHaveBeenCalled()
    expect(installWorkflowRunStatusSyncMock).toHaveBeenCalled()
    expect(registerPushMock).toHaveBeenCalledWith({ requestPermission: false })
    await waitFor(() => expect(reportPushTokenMock).toHaveBeenCalledWith("tok-123", "ios"))
    expect(installPushBridgeMock).toHaveBeenCalledTimes(1)
    expect(registerNativePluginsMock.mock.invocationCallOrder[0]).toBeLessThan(
      installPushBridgeMock.mock.invocationCallOrder[0]
    )
    expect(replaceMock).not.toHaveBeenCalled()
  })

  it("boots the Host and navigation even when a push listener rejects", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(pairedConfig)
    installPushBridgeMock.mockRejectedValueOnce(new Error("plugin unavailable"))
    render(
      <CompanionBootProvider>
        <div />
      </CompanionBootProvider>
    )
    await waitFor(() => expect(installForegroundSyncMock).toHaveBeenCalledTimes(1))
    expect(deeplinkSubscribeMock).toHaveBeenCalledTimes(1)
    expect(subscribeBackButtonMock).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalled()
  })

  it("does not call reportPushToken when registration is denied", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(pairedConfig)
    registerPushMock.mockResolvedValueOnce({ kind: "permission_denied" })

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() => expect(registerPushMock).toHaveBeenCalled())
    expect(reportPushTokenMock).not.toHaveBeenCalled()
    // The inbound bridge still installs even when token registration is denied.
    await waitFor(() => expect(installPushBridgeMock).toHaveBeenCalledTimes(1))
  })

  it("does not call itself online over a first sync that read nothing, and tries again", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(pairedConfig)
    runSyncDownMock.mockRejectedValueOnce(new Error("network unreachable"))

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() => expect(logWarn).toHaveBeenCalled())
    expect(updateSnapshotMock).not.toHaveBeenCalledWith({ connectionState: "online" })
    // Already listening, so nothing said meanwhile is missed.
    expect(installEventDrivenSyncMock).toHaveBeenCalled()
    await waitFor(() => expect(installForegroundSyncMock).toHaveBeenCalled())
    expect(updateSnapshotMock).toHaveBeenLastCalledWith({ connectionState: "online" })
  })

  it("logs a warning when reportPushToken fails (server doesn't ship the rpc)", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(pairedConfig)
    registerPushMock.mockResolvedValueOnce({
      kind: "registered",
      token: "tok",
      platform: "android",
    })
    reportPushTokenMock.mockResolvedValueOnce({ ok: false, reason: "unknown_command" })

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )

    await waitFor(() =>
      expect(logWarn).toHaveBeenCalledWith(
        "companion: failed to report push token",
        expect.objectContaining({ reason: "unknown_command" })
      )
    )
  })

  it("tears down the unified push bridge on unmount", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(pairedConfig)
    registerPushMock.mockResolvedValueOnce({ kind: "permission_denied" })

    const { unmount } = render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )
    await waitFor(() => expect(installPushBridgeMock).toHaveBeenCalledTimes(1))

    unmount()
    await waitFor(() => expect(uninstallPushBridgeMock).toHaveBeenCalledTimes(1))
    expect(notificationPermissionUnsubMock).toHaveBeenCalledTimes(1)
  })

  it("does not continue into registration when a late bridge install resolves after unmount", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(pairedConfig)
    let resolveInstall: ((cleanup: () => Promise<void>) => void) | undefined
    installPushBridgeMock.mockReturnValueOnce(
      new Promise<() => Promise<void>>((resolve) => {
        resolveInstall = resolve
      })
    )

    const { unmount } = render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )
    await waitFor(() => expect(installPushBridgeMock).toHaveBeenCalledTimes(1))

    unmount()
    resolveInstall?.(uninstallPushBridgeMock)

    await waitFor(() => expect(uninstallPushBridgeMock).toHaveBeenCalledTimes(1))
    expect(registerPushMock).not.toHaveBeenCalled()
  })

  it("a tap-from-background push deep-links to the session", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(pairedConfig)
    registerPushMock.mockResolvedValueOnce({ kind: "permission_denied" })

    let pushObserver: ((d: unknown) => void) | null = null
    installPushBridgeMock.mockImplementationOnce((observer: (d: unknown) => void) => {
      pushObserver = observer
      return Promise.resolve(uninstallPushBridgeMock)
    })

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )
    await waitFor(() => expect(pushObserver).not.toBeNull())

    pushObserver!({
      data: { sessionId: "s-123" },
      foreground: false,
    })

    expect(pushMock).toHaveBeenCalledTimes(1)
    expect(pushMock).toHaveBeenCalledWith("/?session=s-123")

    // A new message's push lands on that message (E11).
    pushObserver!({
      data: {
        sessionId: "s-123",
        href: "/inbox/c?key=lark%3Aa%3Ac&sessionId=s-123&messageId=m-7",
      },
      foreground: false,
    })
    expect(pushMock).toHaveBeenLastCalledWith("/?session=s-123&message=m-7")
  })

  it("a tap-from-background generic push navigates to a safe internal data.href (F18)", async () => {
    setMobile()
    hydrateMock.mockResolvedValueOnce(pairedConfig)
    registerPushMock.mockResolvedValueOnce({ kind: "permission_denied" })

    let pushObserver: ((d: unknown) => void) | null = null
    installPushBridgeMock.mockImplementationOnce((observer: (d: unknown) => void) => {
      pushObserver = observer
      return Promise.resolve(uninstallPushBridgeMock)
    })

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )
    await waitFor(() => expect(pushObserver).not.toBeNull())

    pushObserver!({ data: { href: "//evil.example" }, foreground: false })
    expect(pushMock).not.toHaveBeenCalled()

    pushObserver!({ data: { href: "/scheduler" }, foreground: true })
    expect(pushMock).not.toHaveBeenCalled()

    pushObserver!({ data: { href: "/scheduler" }, foreground: false })
    expect(pushMock).toHaveBeenCalledTimes(1)
    expect(pushMock).toHaveBeenCalledWith("/scheduler")
  })

  it("keeps boot listeners installed across in-app navigations", async () => {
    // Regression: `pathname` in the boot effect's dep array made the FIRST
    // navigation run the cleanup (tearing down backButton / deeplink / push /
    // sync) while the ranRef guard blocked re-setup — native lifecycle dead
    // for the rest of the session.
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)

    const { rerender } = render(
      <CompanionBootProvider>
        <div>a</div>
      </CompanionBootProvider>
    )
    await waitFor(() => expect(subscribeBackButtonMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(installPushBridgeMock).toHaveBeenCalledTimes(1))

    pathnameMock.mockReturnValue("/me")
    rerender(
      <CompanionBootProvider>
        <div>b</div>
      </CompanionBootProvider>
    )
    await new Promise((r) => setTimeout(r, 0))

    expect(backButtonUnsubMock).not.toHaveBeenCalled()
    expect(deeplinkUnsubMock).not.toHaveBeenCalled()
    expect(uninstallPushBridgeMock).not.toHaveBeenCalled()
    expect(subscribeBackButtonMock).toHaveBeenCalledTimes(1) // no duplicate re-install either
  })

  it("restarts Host bindings without reinstalling one-time native listeners", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)

    render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )
    await waitFor(() => expect(runSyncDownMock).toHaveBeenCalledTimes(1))

    window.dispatchEvent(new Event("cognia:companion-config-changed"))

    await waitFor(() => expect(runSyncDownMock).toHaveBeenCalledTimes(2))
    expect(registerNativePluginsMock).toHaveBeenCalledTimes(1)
    expect(installPushBridgeMock).toHaveBeenCalledTimes(1)
    expect(subscribeBackButtonMock).toHaveBeenCalledTimes(1)
  })

  it("hydrates only once across re-renders", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)

    const { rerender } = render(
      <CompanionBootProvider>
        <div>a</div>
      </CompanionBootProvider>
    )
    await waitFor(() => expect(hydrateMock).toHaveBeenCalledTimes(1))
    rerender(
      <CompanionBootProvider>
        <div>b</div>
      </CompanionBootProvider>
    )
    expect(hydrateMock).toHaveBeenCalledTimes(1)
  })
})

describe("<CompanionBootProvider /> — boot timeline (lib/boot/mobile-boot-stages)", () => {
  const stages = () => {
    const snap = getMobileBootSnapshot()
    return {
      settled: snap.settled,
      bridge: `${snap.stages.bridge.status}:${snap.stages.bridge.detail}`,
      companion: `${snap.stages.companion.status}:${snap.stages.companion.detail}`,
      host: `${snap.stages.host.status}:${snap.stages.host.detail}`,
      sync: `${snap.stages.sync.status}:${snap.stages.sync.detail}`,
    }
  }

  function mount() {
    return render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )
  }

  it("records the whole happy path: bridge → paired → linked → synced, settled before the sync", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    let releaseSync: (() => void) | undefined
    runSyncDownMock.mockImplementationOnce(
      () =>
        new Promise<unknown[]>((resolve) => {
          releaseSync = () => resolve([])
        })
    )
    mount()

    await waitFor(() => expect(stages().sync).toBe("active:null"))
    expect(stages()).toMatchObject({
      settled: true,
      bridge: "done:registered",
      companion: "done:paired",
      host: "done:linked",
    })
    expect(getMobileBootSnapshot().active).toBe("sync")

    releaseSync?.()
    await waitFor(() => expect(stages().sync).toBe("done:synced"))
    expect(getMobileBootSnapshot().active).toBeNull()
  })

  it("records fulfilled table failures and retries only failed tables on request", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    runSyncDownMock.mockResolvedValueOnce([
      { ok: true, result: { table: "settings" } },
      { ok: false, failure: { table: "sessions", reason: "transport", message: "offline" } },
    ])
    mount()
    await waitFor(() => expect(stages().sync).toBe("failed:syncFailed"))
    expect(stages().host).toBe("done:linked")
    const action = jest.mocked(toast.error).mock.calls[0]?.[1]?.action
    if (!action || typeof action !== "object" || !("onClick" in action)) {
      throw new Error("Missing retry action")
    }
    const retry = render(<button onClick={action.onClick}>{action.label}</button>)
    runSyncDownMock.mockResolvedValueOnce([{ ok: true, result: { table: "sessions" } }])
    await act(async () => retry.getByRole("button").click())
    expect(runSyncDownMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ only: ["sessions"] })
    )
    expect(stages().sync).toBe("done:synced")
  })

  it("marks the sync failed but keeps the boot settled when the first sync-down throws", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    runSyncDownMock.mockRejectedValueOnce(new Error("boom"))
    mount()
    await waitFor(() => expect(stages().sync).toBe("failed:syncFailed"))
    expect(stages().settled).toBe(true)
    expect(stages().host).toBe("done:linked")
  })

  it("standalone: pairing resolves standalone, host and sync are not needed, settled", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(null)
    getSettingsMock.mockResolvedValue({ mobileRuntimeMode: "standalone" })
    mount()
    await waitFor(() => expect(stages().settled).toBe(true))
    expect(stages()).toEqual({
      settled: true,
      bridge: "done:registered",
      companion: "done:standalone",
      host: "skipped:notNeeded",
      sync: "skipped:notNeeded",
    })
    expect(registerCompanionRuntimeTargetMock).not.toHaveBeenCalled()
  })

  it("unpaired: pairing resolves unpaired, later stages not needed, settled", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(null)
    getSettingsMock.mockResolvedValue({ mobileRuntimeMode: "paired" })
    mount()
    await waitFor(() => expect(stages().settled).toBe(true))
    expect(stages().companion).toBe("done:unpaired")
    expect(stages().host).toBe("skipped:notNeeded")
    expect(stages().sync).toBe("skipped:notNeeded")
  })

  it("host offline: no runtime target → host failed, sync not needed, settled", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    registerCompanionRuntimeTargetMock.mockResolvedValue(null)
    mount()
    await waitFor(() => expect(stages().settled).toBe(true))
    expect(stages().companion).toBe("done:paired")
    expect(stages().host).toBe("failed:offline")
    expect(stages().sync).toBe("skipped:notNeeded")
    expect(runSyncDownMock).not.toHaveBeenCalled()
  })

  it("host offline: manifest call throws → host failed, settled", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    transportCallMock.mockRejectedValue(new Error("unreachable"))
    mount()
    await waitFor(() => expect(stages().settled).toBe(true))
    expect(stages().host).toBe("failed:offline")
    expect(stages().sync).toBe("skipped:notNeeded")
  })

  it("host incompatible: manifest negotiated but rejected → host failed:incompatible, settled", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    hostSnapshotMock.mockReturnValue({ compatible: false, operations: [], grants: [] })
    mount()
    await waitFor(() => expect(stages().settled).toBe(true))
    expect(stages().host).toBe("failed:incompatible")
    expect(stages().sync).toBe("skipped:notNeeded")
    expect(runSyncDownMock).not.toHaveBeenCalled()
  })

  it("a native bridge that exposes no plugins is recorded as unavailable", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(null)
    getSettingsMock.mockResolvedValue({ mobileRuntimeMode: "standalone" })
    registerNativePluginsMock.mockResolvedValueOnce({
      kind: "unavailable",
      registered: [],
      available: [],
    })
    mount()
    await waitFor(() => expect(stages().bridge).toBe("failed:unavailable"))
  })

  it("stands aside from status/nav bar theme sync while the splash overlay is up, then repaints", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(null)
    getSettingsMock.mockResolvedValue({ mobileRuntimeMode: "standalone" })
    setMobileBootOverlayVisible(true)
    mount()
    await waitFor(() => expect(stages().settled).toBe(true))
    // Plugins are registered, but the overlay owns the chrome for now.
    expect(syncStatusBarMock).not.toHaveBeenCalled()
    expect(syncNavBarMock).not.toHaveBeenCalled()

    setMobileBootOverlayVisible(false)
    await waitFor(() => expect(syncStatusBarMock).toHaveBeenCalled())
    expect(syncNavBarMock).toHaveBeenCalled()
  })
})

describe("<CompanionBootProvider /> — host bindings detail", () => {
  function mount() {
    return render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )
  }

  describe("plugin ownership when a paired phone switches runtime mode", () => {
    const accountId = "acct_mobile_selected"
    const hostId = "host-a"
    const route = jest.requireActual<typeof import("@/lib/runtime/runtime-target-context")>(
      "@/lib/runtime/runtime-target-context"
    )
    const phone = route.UNNAMED_PHONE_TARGET_ID
    const records = new Map<string, Record<string, unknown>>()
    let database: string

    beforeEach(() => {
      setMobile()
      accountProfileMock = {
        accounts: [{ id: accountId }],
        activeAccountId: accountId,
        unlockedAccountId: accountId,
      }
      activeAccountNamespaceMock = accountId
      database = hostId
      route.setActiveRuntimeTargetContext(accountId, hostId)
      records.set(hostId, { mobileRuntimeMode: "standalone", title: "Host" })
      records.set(phone, { mobileRuntimeMode: "paired", title: "Phone" })
      setActiveRuntimeTargetContextMock.mockImplementation(route.setActiveRuntimeTargetContext)
      activateAccountDatabaseMock.mockImplementation((_account: string, target?: string) => {
        database = target ?? phone
      })
      getSettingsMock.mockImplementation(async () => ({ ...records.get(database) }))
      saveSettingsMock.mockImplementation(async (patch) => {
        records.set(database, { ...records.get(database), ...patch })
      })
      getActiveHostMock.mockResolvedValue({ hostId, endpoints: { baseUrl: "http://host.invalid" } })
      hydrateMock.mockResolvedValue({ ...pairedConfig, accountId, targetId: hostId })
    })

    afterEach(() => {
      activateAccountDatabaseMock.mockReset()
      setActiveRuntimeTargetContextMock.mockReset()
      route.clearActiveRuntimeTargetContext()
      records.clear()
    })

    it("restores the phone database and local plugin authority before receiving a handoff", async () => {
      expect(isMirroredPluginClient()).toBe(true)
      mount()
      await waitFor(() => expect(openReceiverMock).toHaveBeenCalledTimes(1))
      expect(activateAccountDatabaseMock).toHaveBeenCalledWith(accountId)
      expect(route.getActiveRuntimeTargetContext()).toMatchObject({ accountId, targetId: phone })
      expect(database).toBe(phone)
      expect(isMirroredPluginClient()).toBe(false)
      expect(records.get(phone)).toEqual({ mobileRuntimeMode: "standalone", title: "Phone" })
      expect(records.get(hostId)).toEqual({ mobileRuntimeMode: "standalone", title: "Host" })
      expect(saveSettingsMock).toHaveBeenCalledTimes(1)
      expect(saveSettingsMock).toHaveBeenCalledWith(
        { mobileRuntimeMode: "standalone" },
        { mirrorToHost: false }
      )
      expect(setRuntimeSnapshotMock.mock.invocationCallOrder[0]).toBeGreaterThan(
        setActiveRuntimeTargetContextMock.mock.invocationCallOrder[0]
      )
      expect(registerCompanionRuntimeTargetMock).not.toHaveBeenCalled()
      expect(runSyncDownMock).not.toHaveBeenCalled()
      await act(async () => restartMobileHostBindings())
      expect(releasePreviousRuntimeTargetMock).toHaveBeenCalledTimes(1)
      expect(activateAccountDatabaseMock).toHaveBeenCalledTimes(1)
      expect(saveSettingsMock).toHaveBeenCalledTimes(1)
    })

    it("leaves a provisional Host database before publishing a phone with no prior route", async () => {
      route.clearActiveRuntimeTargetContext()
      mount()
      await waitFor(() => expect(openReceiverMock).toHaveBeenCalledTimes(1))
      expect(database).toBe(phone)
      expect(route.getActiveRuntimeTargetContext()?.targetId).toBe(phone)
      expect(records.get(phone)).toEqual({ mobileRuntimeMode: "standalone", title: "Phone" })
    })

    it("retains phone authority when a legacy standalone choice is first read from Host settings", async () => {
      database = phone
      records.set(phone, { title: "Phone" })
      route.setActiveRuntimeTargetContext(accountId, phone)
      mount()
      await waitFor(() => expect(openReceiverMock).toHaveBeenCalledTimes(1))
      expect(database).toBe(phone)
      expect(route.getActiveRuntimeTargetContext()?.targetId).toBe(phone)
      expect(isMirroredPluginClient()).toBe(false)
      expect(records.get(phone)).toEqual({ mobileRuntimeMode: "standalone", title: "Phone" })
      expect(setRuntimeSnapshotMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ target: expect.objectContaining({ kind: "companion" }) })
      )
      expect(registerCompanionRuntimeTargetMock).not.toHaveBeenCalled()
    })

    it("keeps only the current phone mode when switching back to a paired Host", async () => {
      database = phone
      route.setActiveRuntimeTargetContext(accountId, phone)
      mount()
      await waitFor(() => expect(runSyncDownMock).toHaveBeenCalled())
      expect(route.getActiveRuntimeTargetContext()?.targetId).toBe(hostId)
      expect(database).toBe(hostId)
      expect(isMirroredPluginClient()).toBe(true)
      expect(records.get(hostId)).toEqual({ mobileRuntimeMode: "paired", title: "Host" })
      expect(records.get(phone)).toEqual({ mobileRuntimeMode: "paired", title: "Phone" })
      await act(async () => restartMobileHostBindings())
      expect(isMirroredPluginClient()).toBe(true)
      expect(releasePreviousRuntimeTargetMock).toHaveBeenCalledTimes(1)
    })

    it("retains the latest choice if it was saved while a different database was opening", async () => {
      database = phone
      route.setActiveRuntimeTargetContext(accountId, phone)
      records.set(hostId, { mobileRuntimeMode: "paired", title: "Host" })
      const lookup = Promise.withResolvers<{ hostId: string; endpoints: { baseUrl: string } }>()
      getActiveHostMock.mockReturnValueOnce(lookup.promise)
      mount()
      await waitFor(() => expect(getActiveHostMock).toHaveBeenCalled())
      records.set(phone, { mobileRuntimeMode: "standalone", title: "Phone" })
      const newer = restartMobileHostBindings({ accountId, mode: "standalone" })
      lookup.resolve({ hostId, endpoints: { baseUrl: "http://host.invalid" } })
      await act(async () => newer)
      expect(route.getActiveRuntimeTargetContext()?.targetId).toBe(phone)
      expect(database).toBe(phone)
      expect(records.get(phone)).toEqual({ mobileRuntimeMode: "standalone", title: "Phone" })
      expect(records.get(hostId)).toEqual({ mobileRuntimeMode: "standalone", title: "Host" })
      expect(isMirroredPluginClient()).toBe(false)
    })

    it("restores the original database and allows retry if the destination rejects the mode write", async () => {
      records.set(hostId, { mobileRuntimeMode: "paired", title: "Host" })
      mount()
      await waitFor(() => expect(runSyncDownMock).toHaveBeenCalled())
      records.set(hostId, { mobileRuntimeMode: "standalone", title: "Host" })
      saveSettingsMock.mockRejectedValueOnce(new Error("Mode write failed"))
      await act(async () => {
        await expect(restartMobileHostBindings()).rejects.toThrow("Mode write failed")
      })
      expect(database).toBe(hostId)
      expect(route.getActiveRuntimeTargetContext()?.targetId).toBe(hostId)
      expect(isMirroredPluginClient()).toBe(true)
      expect(openReceiverMock).not.toHaveBeenCalled()
      await act(async () => restartMobileHostBindings())
      expect(database).toBe(phone)
      expect(route.getActiveRuntimeTargetContext()?.targetId).toBe(phone)
      expect(openReceiverMock).toHaveBeenCalledTimes(1)
    })

    it("settles without reading a previous account's mobile settings", async () => {
      route.setActiveRuntimeTargetContext("acct_previous", hostId)
      mount()
      await waitFor(() => expect(getMobileBootSnapshot().settled).toBe(true))
      expect(getMobileBootSnapshot().stages.companion.status).toBe("failed")
      expect(getSettingsMock).not.toHaveBeenCalled()
      expect(activateAccountDatabaseMock).not.toHaveBeenCalled()
      expect(setActiveRuntimeTargetContextMock).not.toHaveBeenCalled()
      expect(runSyncDownMock).not.toHaveBeenCalled()
    })

    it("settles a failed mode read without binding to the wrong Host", async () => {
      getSettingsMock.mockRejectedValueOnce(new Error("Mode unavailable"))
      mount()
      await waitFor(() => expect(getMobileBootSnapshot().settled).toBe(true))
      expect(getMobileBootSnapshot().stages.companion.status).toBe("failed")
      expect(getActiveHostMock).not.toHaveBeenCalled()
      expect(setRuntimeSnapshotMock).not.toHaveBeenCalled()
      expect(runSyncDownMock).not.toHaveBeenCalled()
    })

    it("holds the prior Host partition until pending writes finish", async () => {
      const { registerPendingAccountWriteFlusher } =
        await import("@/lib/accounts/pending-write-flush")
      const flush = Promise.withResolvers<void>()
      const started = jest.fn(() => flush.promise)
      const stop = registerPendingAccountWriteFlusher(started)
      try {
        mount()
        await waitFor(() => expect(started).toHaveBeenCalledTimes(1))
        expect(releasePreviousRuntimeTargetMock).toHaveBeenCalledWith(accountId, phone)
        expect(database).toBe(hostId)
        expect(setRuntimeSnapshotMock).not.toHaveBeenCalled()
        flush.resolve()
        await waitFor(() => expect(openReceiverMock).toHaveBeenCalled())
        expect(database).toBe(phone)
      } finally {
        flush.resolve()
        stop()
      }
    })

    it.each([false, true])(
      "leaves the database aligned with the last owner on unmount (replaced=%s)",
      async (replaced) => {
        const reading = Promise.withResolvers<Record<string, unknown>>()
        getSettingsMock
          .mockResolvedValueOnce({ mobileRuntimeMode: "standalone" })
          .mockReturnValueOnce(reading.promise)
        const view = mount()
        await waitFor(() => expect(database).toBe(phone))
        view.unmount()
        if (replaced) {
          activateAccountDatabaseMock(accountId, "host-b")
          route.setActiveRuntimeTargetContext(accountId, "host-b")
        }
        await act(async () => reading.resolve({ mobileRuntimeMode: "paired" }))
        expect(database).toBe(replaced ? "host-b" : hostId)
        expect(database).toBe(route.getActiveRuntimeTargetContext()?.targetId)
        expect(saveSettingsMock).not.toHaveBeenCalled()
        expect(setRuntimeSnapshotMock).not.toHaveBeenCalled()
      }
    )

    it("drops a stale transition if the profile locks during plugin cleanup", async () => {
      const cleanup = Promise.withResolvers<void>()
      releasePreviousRuntimeTargetMock.mockReturnValueOnce(cleanup.promise)
      mount()
      try {
        await waitFor(() => expect(releasePreviousRuntimeTargetMock).toHaveBeenCalled())
        accountProfileMock = { ...accountProfileMock, unlockedAccountId: null }
      } finally {
        await act(async () => cleanup.resolve())
      }
      expect(activateAccountDatabaseMock).not.toHaveBeenCalled()
      expect(setActiveRuntimeTargetContextMock).not.toHaveBeenCalled()
      expect(setRuntimeSnapshotMock).not.toHaveBeenCalled()
      expect(saveSettingsMock).not.toHaveBeenCalled()
    })
  })

  it("waits for plugin and subscription cleanup before switching the active database", async () => {
    setMobile()
    getActiveHostMock.mockResolvedValue({
      hostId: "host-a",
      endpoints: { baseUrl: "ws://192.168.1.10:7890" },
    })
    let finish!: () => void
    releasePreviousRuntimeTargetMock.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve
      })
    )
    hydrateMock.mockResolvedValue(pairedConfig)
    mount()
    await waitFor(() =>
      expect(releasePreviousRuntimeTargetMock).toHaveBeenCalledWith("local_acct_a", "host-a")
    )
    expect(activateAccountDatabaseMock).not.toHaveBeenCalled()
    finish()
    await waitFor(() =>
      expect(activateAccountDatabaseMock).toHaveBeenCalledWith("local_acct_a", "host-a")
    )
  })

  it("restores the active companion host before hydrating: database, target context, connecting snapshot", async () => {
    setMobile()
    getActiveHostMock.mockResolvedValue({
      hostId: "host-a",
      endpoints: { baseUrl: "ws://192.168.1.10:7890" },
    })
    hydrateMock.mockResolvedValue(pairedConfig)
    mount()
    await waitFor(() => expect(runSyncDownMock).toHaveBeenCalled())
    expect(activateAccountDatabaseMock).toHaveBeenCalledWith("local_acct_a", "host-a")
    expect(setActiveRuntimeTargetContextMock).toHaveBeenCalledWith("local_acct_a", "host-a")
    expect(setRuntimeSnapshotMock).toHaveBeenCalledWith(
      expect.objectContaining({
        target: expect.objectContaining({ id: "host-a", kind: "companion", hostKind: "desktop" }),
        vaultState: "unlocked",
        connectionState: "connecting",
      })
    )
  })

  it("commits pending account writes before switching to the restored host's database", async () => {
    const { registerPendingAccountWriteFlusher } =
      await import("@/lib/accounts/pending-write-flush")
    const order: string[] = []
    const dispose = registerPendingAccountWriteFlusher(async () => {
      order.push("flush")
    })
    activateAccountDatabaseMock.mockImplementation(() => order.push("database"))
    try {
      setMobile()
      getActiveHostMock.mockResolvedValue({
        hostId: "host-a",
        endpoints: { baseUrl: "ws://192.168.1.10:7890" },
      })
      hydrateMock.mockResolvedValue(pairedConfig)
      mount()
      await waitFor(() => expect(activateAccountDatabaseMock).toHaveBeenCalled())
      expect(order).toEqual(["flush", "database"])
    } finally {
      dispose()
      activateAccountDatabaseMock.mockImplementation(() => {})
    }
  })

  it("restores a mobile host using the unlocked account namespace instead of the legacy default", async () => {
    setMobile()
    activeAccountNamespaceMock = "acct_mobile_second"
    accountProfileMock = {
      accounts: [{ id: "acct_mobile_second" }],
      activeAccountId: "acct_mobile_second",
      unlockedAccountId: "acct_mobile_second",
    }
    getActiveHostMock.mockResolvedValue({
      hostId: "host-a",
      endpoints: { baseUrl: "http://192.168.1.10:7890" },
    })
    hydrateMock.mockResolvedValue({ ...pairedConfig, accountId: "acct_mobile_second" })
    mount()
    await waitFor(() => expect(registerCompanionRuntimeTargetMock).toHaveBeenCalled())
    expect(adoptHostsMock).not.toHaveBeenCalled()
    expect(getActiveHostMock).toHaveBeenCalledWith("acct_mobile_second")
    expect(activateAccountDatabaseMock).toHaveBeenCalledWith("acct_mobile_second", "host-a")
    expect(setActiveRuntimeTargetContextMock).toHaveBeenCalledWith("acct_mobile_second", "host-a")
    expect(registerCompanionRuntimeTargetMock).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "acct_mobile_second" }),
      undefined,
      expect.any(Function)
    )
  })

  it("does not publish an old profile after an account switch during host lookup", async () => {
    setMobile()
    accountProfileMock = {
      accounts: [{ id: "acct_first" }],
      activeAccountId: "acct_first",
      unlockedAccountId: "acct_first",
    }
    let finishLookup!: (value: { hostId: string; endpoints: { baseUrl: string } }) => void
    getActiveHostMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishLookup = resolve
        })
    )
    mount()
    await waitFor(() => expect(getActiveHostMock).toHaveBeenCalled())
    accountProfileMock = {
      accounts: [{ id: "acct_second" }],
      activeAccountId: "acct_second",
      unlockedAccountId: "acct_second",
    }
    await act(async () =>
      finishLookup({ hostId: "first-host", endpoints: { baseUrl: "http://first.local" } })
    )
    expect(activateAccountDatabaseMock).not.toHaveBeenCalled()
    expect(setActiveRuntimeTargetContextMock).not.toHaveBeenCalled()
    expect(hydrateMock).not.toHaveBeenCalled()
  })

  it("keeps native legacy boot available before any profile has been registered", async () => {
    setMobile()
    activeAccountNamespaceMock = null
    hydrateMock.mockResolvedValue(pairedConfig)
    mount()
    await waitFor(() => expect(registerCompanionRuntimeTargetMock).toHaveBeenCalled())
    expect(adoptHostsMock).toHaveBeenCalled()
    expect(setActiveRuntimeTargetContextMock).toHaveBeenCalledWith(
      "local_acct_a",
      "mobile-companion"
    )
    expect(registerCompanionRuntimeTargetMock).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "local_acct_a" }),
      undefined,
      expect.any(Function)
    )
  })

  it("does not activate a legacy account while a registered profile is locked", async () => {
    setMobile()
    activeAccountNamespaceMock = null
    accountProfileMock = {
      accounts: [{ id: "acct_mobile_second" }],
      activeAccountId: "acct_mobile_second",
      unlockedAccountId: null,
    }
    mount()
    await waitFor(() => expect(getMobileBootSnapshot().settled).toBe(true))
    expect(adoptHostsMock).not.toHaveBeenCalled()
    expect(getActiveHostMock).not.toHaveBeenCalled()
    expect(activateAccountDatabaseMock).not.toHaveBeenCalled()
    expect(registerCompanionRuntimeTargetMock).not.toHaveBeenCalled()
  })

  it("routes remote resync requests: host-state to the host-state sync, everything else to a sync-down", async () => {
    const { remoteEventResyncCoordinator } = await import("@/lib/tauri/resync-coordinator")
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    transportCallMock.mockResolvedValue(
      buildLocalHostFeatureManifest({ platform: "tauri", hostId: "host-a" })
    )
    const view = mount()
    await waitFor(() => expect(installHostStateSyncMock).toHaveBeenCalled())
    await waitFor(() => expect(runSyncDownMock).toHaveBeenCalledTimes(1))

    await remoteEventResyncCoordinator.resolve(["host-state"])
    expect(hostStateResyncMock).toHaveBeenCalledTimes(1)
    await remoteEventResyncCoordinator.resolve(["session"])
    expect(runSyncDownMock).toHaveBeenCalledTimes(2)

    // Both resolvers are host cleanups: gone with the bindings.
    view.unmount()
    await waitFor(() => expect(hostStateStopMock).toHaveBeenCalled())
    expect(remoteEventResyncCoordinator.hasResolverForEvent("host-state:changed")).toBe(false)
  })

  it("hears invalidations before the first table is read (S02)", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    let finish: (outcomes: unknown[]) => void = () => undefined
    runSyncDownMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    mount()
    await waitFor(() => expect(runSyncDownMock).toHaveBeenCalledTimes(1))
    expect(installEventDrivenSyncMock).toHaveBeenCalledTimes(1)
    expect(installWorkflowRunStatusSyncMock).toHaveBeenCalledTimes(1)
    expect(installForegroundSyncMock).not.toHaveBeenCalled()
    await act(async () => finish([]))
    await waitFor(() => expect(installForegroundSyncMock).toHaveBeenCalledTimes(1))
    expect(installEventDrivenSyncMock).toHaveBeenCalledTimes(1)
  })

  describe("after the boot (C08)", () => {
    const states = () =>
      updateSnapshotMock.mock.calls
        .map(([patch]) => (patch as { connectionState?: string }).connectionState)
        .filter(Boolean)

    it("takes online back when every carrier is gone, and returns with one", async () => {
      setMobile()
      hydrateMock.mockResolvedValue(pairedConfig)
      const setPlanes = observePlanes()
      const view = mount()
      await waitFor(() => expect(states().at(-1)).toBe("online"))
      const manifests = transportCallMock.mock.calls.length

      transportCallMock.mockRejectedValue(new Error("no route"))
      act(() => setPlanes({ rpc: "unavailable", events: "idle" }))
      expect(states().at(-1)).toBe("connecting")

      transportCallMock.mockResolvedValue({ schemaVersion: 2 })
      act(() => setPlanes({ rpc: "ready", events: "ready" }))
      await waitFor(() => expect(states().at(-1)).toBe("online"))
      expect(transportCallMock.mock.calls.length).toBeGreaterThan(manifests)
      // The stream replays what it missed; the tables are not read again.
      expect(runSyncDownMock).toHaveBeenCalledTimes(1)

      act(() => setPlanes({ rpc: "unauthenticated" }))
      expect(states().at(-1)).toBe("offline")
      view.unmount()
      const published = states().length
      act(() => setPlanes({ rpc: "ready" }))
      expect(states()).toHaveLength(published)
    })

    it("retires Host services on a restricted manifest and starts a fresh set when grants return", async () => {
      setMobile()
      hydrateMock.mockResolvedValue(pairedConfig)
      transportCallMock.mockResolvedValue(
        buildLocalHostFeatureManifest({ platform: "tauri", hostId: "host-a" })
      )
      const setPlanes = observePlanes()
      const stopEvents = jest.fn()
      installEventDrivenSyncMock.mockReturnValueOnce(stopEvents)
      const view = mount()
      await waitFor(() => expect(registerPushMock).toHaveBeenCalledTimes(1))
      const previousToken = pushTokenChangeHandler
      const signal = runSyncDownMock.mock.calls[0][0].signal as AbortSignal
      const first = transportCallMock.mock.calls.length
      hostSnapshotMock.mockReturnValue({
        compatible: true,
        operations: ["fs_workspace_roots"],
        grants: [],
      })
      await act(async () => {
        setPlanes({ rpc: "unavailable", events: "idle" })
        setPlanes({ rpc: "ready" })
      })
      await waitFor(() => expect(transportCallMock.mock.calls.length).toBeGreaterThan(first))
      await waitFor(() => expect(states().at(-1)).toBe("online"))
      await act(async () => {
        notificationPermissionHandler?.()
        previousToken?.({ platform: "android", token: "late", provider: "hms" })
      })
      expect(registerPushMock).toHaveBeenCalledTimes(1)
      expect(reportPushTokenMock).not.toHaveBeenCalled()
      expect(pushTokenChangeUnsubMock).toHaveBeenCalledTimes(1)
      expect(createCapabilityReportMock.mock.results[0].value).toHaveBeenCalledTimes(1)
      expect(hostStateStopMock).toHaveBeenCalledTimes(1)
      expect(signal.aborted).toBe(true)
      expect(stopEvents).toHaveBeenCalledTimes(1)

      hostSnapshotMock.mockReturnValue({
        compatible: true,
        operations: ["agent_send"],
        grants: ["claude.chat"],
      })
      registerPushMock.mockResolvedValueOnce({
        kind: "registered",
        platform: "android",
        token: "restored",
      })
      await act(async () => {
        setPlanes({ rpc: "unavailable" })
        setPlanes({ rpc: "ready" })
      })
      await waitFor(() => expect(reportPushTokenMock).toHaveBeenCalledWith("restored", "android"))
      expect(runSyncDownMock).toHaveBeenCalledTimes(2)
      expect(installHostStateSyncMock).toHaveBeenCalledTimes(2)
      expect(createCapabilityReportMock).toHaveBeenCalledTimes(2)
      await act(async () => {
        previousToken?.({ platform: "android", token: "late", provider: "hms" })
      })
      expect(reportPushTokenMock).toHaveBeenCalledTimes(1)
      view.unmount()
      expect(stopEvents).toHaveBeenCalledTimes(1)
      expect(createCapabilityReportMock.mock.results[0].value).toHaveBeenCalledTimes(1)
      expect(createCapabilityReportMock.mock.results[1].value).toHaveBeenCalledTimes(1)
    })

    it("does not reopen a mobile mirror for a manifest that arrived after authentication ended", async () => {
      setMobile()
      hydrateMock.mockResolvedValue(pairedConfig)
      const request = Promise.withResolvers<unknown>()
      const setPlanes = observePlanes()
      mount()
      await waitFor(() => expect(registerPushMock).toHaveBeenCalledTimes(1))
      transportCallMock.mockReturnValueOnce(request.promise)
      act(() => setPlanes({ events: "connecting" }))
      await waitFor(() => expect(transportCallMock).toHaveBeenCalledTimes(2))
      act(() => setPlanes({ rpc: "unauthenticated" }))
      await act(async () => {
        request.resolve(buildLocalHostFeatureManifest({ platform: "tauri", hostId: "host-a" }))
      })
      expect(states().at(-1)).toBe("offline")
      expect(installHostStateSyncMock).not.toHaveBeenCalled()
      expect(installEventDrivenSyncMock).toHaveBeenCalledTimes(1)
    })

    it("does not report while the new manifest is unresolved or refused", async () => {
      setMobile()
      hydrateMock.mockResolvedValue(pairedConfig)
      const setPlanes = observePlanes()
      mount()
      await waitFor(() => expect(registerPushMock).toHaveBeenCalledTimes(1))
      const oldListener = pushTokenChangeHandler
      const manifest = Promise.withResolvers<unknown>()
      transportCallMock.mockReturnValueOnce(manifest.promise)
      await act(async () => {
        setPlanes({ events: "connecting" })
        setPlanes({ events: "ready" })
        notificationPermissionHandler?.()
        oldListener?.({ platform: "android", token: "paused", provider: "hms" })
      })
      expect(registerPushMock).toHaveBeenCalledTimes(1)
      expect(reportPushTokenMock).not.toHaveBeenCalled()
      await act(async () => {
        manifest.reject(
          Object.assign(new Error("lost grants"), { code: "grant_revoked", retryable: false })
        )
      })
      await waitFor(() => expect(states().at(-1)).toBe("offline"))
      expect(pushTokenChangeUnsubMock).toHaveBeenCalledTimes(1)
      await act(async () => {
        oldListener?.({ platform: "android", token: "revoked", provider: "hms" })
        notificationPermissionHandler?.()
      })
      expect(registerPushMock).toHaveBeenCalledTimes(1)
      expect(reportPushTokenMock).not.toHaveBeenCalled()
    })

    it.each(["network", "resume"])(
      "does not start later services after teardown during %s installation",
      async (phase) => {
        setMobile()
        hydrateMock.mockResolvedValue(pairedConfig)
        const gate = Promise.withResolvers<() => void>()
        const cleanup = jest.fn()
        const installer = phase === "network" ? installNetworkSyncMock : installResumeSyncMock
        installer.mockReturnValueOnce(gate.promise)
        const view = mount()
        await waitFor(() => expect(installer).toHaveBeenCalledTimes(1))
        view.unmount()
        await act(async () => gate.resolve(cleanup))
        expect(cleanup).toHaveBeenCalledTimes(1)
        if (phase === "network") expect(installResumeSyncMock).not.toHaveBeenCalled()
        expect(createCapabilityReportMock).not.toHaveBeenCalled()
        expect(remoteStepServerOptionsMock).not.toHaveBeenCalled()
        expect(subscribePushTokenChangesMock).not.toHaveBeenCalled()
      }
    )

    it("rereads an interrupted first sync without installing duplicate listeners", async () => {
      setMobile()
      hydrateMock.mockResolvedValue(pairedConfig)
      const setPlanes = observePlanes()
      const critical = Promise.withResolvers<unknown[]>()
      runSyncDownMock.mockReturnValueOnce(critical.promise)
      mount()
      await waitFor(() => expect(runSyncDownMock).toHaveBeenCalledTimes(1))
      await act(async () => {
        setPlanes({ rpc: "unavailable" })
        setPlanes({ rpc: "ready" })
        critical.resolve([])
      })
      await waitFor(() => expect(states().at(-1)).toBe("online"), { timeout: 2500 })
      expect(runSyncDownMock).toHaveBeenCalledTimes(2)
      expect(installEventDrivenSyncMock).toHaveBeenCalledTimes(1)
      expect(installWorkflowRunStatusSyncMock).toHaveBeenCalledTimes(1)
      expect(installForegroundSyncMock).toHaveBeenCalledTimes(1)
    })

    it.each(["initial", "rotated"])(
      "reports a distinct rotation while a failed report is in flight (%s)",
      async (next) => {
        setMobile()
        hydrateMock.mockResolvedValue(pairedConfig)
        registerPushMock.mockResolvedValue({
          kind: "registered",
          token: "initial",
          platform: "android",
          provider: "hms",
        })
        const first = Promise.withResolvers<{ ok: false; reason: string }>()
        reportPushTokenMock.mockReturnValueOnce(first.promise)
        mount()
        await waitFor(() =>
          expect(reportPushTokenMock).toHaveBeenCalledWith("initial", "android", "hms")
        )
        ;(toast.error as jest.Mock).mockClear()
        await act(async () => {
          pushTokenChangeHandler?.({ platform: "android", provider: "hms", token: next })
          first.resolve({ ok: false, reason: "temporarily refused" })
        })
        expect(registerPushMock).toHaveBeenCalledTimes(1)
        if (next === "initial") {
          expect(reportPushTokenMock).toHaveBeenCalledTimes(1)
          expect(toast.error).toHaveBeenCalledTimes(1)
        } else {
          expect(reportPushTokenMock).toHaveBeenCalledTimes(2)
          expect(reportPushTokenMock).toHaveBeenLastCalledWith("rotated", "android", "hms")
          expect(toast.error).not.toHaveBeenCalled()
        }
      }
    )

    it("retries the newest rotation after the previous token succeeded during reconnect", async () => {
      setMobile()
      hydrateMock.mockResolvedValue(pairedConfig)
      const setPlanes = observePlanes()
      registerPushMock.mockResolvedValue({
        kind: "registered",
        token: "initial",
        platform: "android",
      })
      const first = Promise.withResolvers<{ ok: true }>()
      const manifest = Promise.withResolvers<unknown>()
      reportPushTokenMock.mockReturnValueOnce(first.promise)
      mount()
      await waitFor(() => expect(reportPushTokenMock).toHaveBeenCalledWith("initial", "android"))
      transportCallMock.mockReturnValueOnce(manifest.promise)
      await act(async () => {
        setPlanes({ events: "connecting" })
        pushTokenChangeHandler?.({ platform: "android", provider: "hms", token: "newest" })
        first.resolve({ ok: true })
      })
      expect(reportPushTokenMock).toHaveBeenCalledTimes(1)
      await act(async () => {
        manifest.resolve({ schemaVersion: 2 })
      })
      await waitFor(() => expect(states().at(-1)).toBe("online"))
      expect(reportPushTokenMock).toHaveBeenCalledTimes(2)
      expect(reportPushTokenMock).toHaveBeenLastCalledWith("newest", "android", "hms")
      expect(registerPushMock).toHaveBeenCalledTimes(1)
    })

    it("passes the same grant signal to foreground, event and native sync installers", async () => {
      setMobile()
      hydrateMock.mockResolvedValue(pairedConfig)
      const view = mount()
      await waitFor(() => expect(registerPushMock).toHaveBeenCalled())
      const signal = runSyncDownMock.mock.calls[0][0].signal as AbortSignal
      for (const installer of [
        installEventDrivenSyncMock,
        installWorkflowRunStatusSyncMock,
        installNetworkSyncMock,
        installForegroundSyncMock,
        installResumeSyncMock,
      ]) {
        expect(installer).toHaveBeenCalledWith({ signal })
      }
      view.unmount()
      expect(signal.aborted).toBe(true)
    })

    it("re-cuts the Host state it has instead of installing a second mirror", async () => {
      setMobile()
      hydrateMock.mockResolvedValue(pairedConfig)
      transportCallMock.mockResolvedValue(
        buildLocalHostFeatureManifest({ platform: "tauri", hostId: "host-a" })
      )
      const setPlanes = observePlanes()
      mount()
      await waitFor(() => expect(states().at(-1)).toBe("online"))
      expect(installHostStateSyncMock).toHaveBeenCalledTimes(1)
      act(() => setPlanes({ events: "connecting" }))
      await waitFor(() => expect(states().at(-1)).toBe("online"))
      expect(hostStateResyncMock).toHaveBeenCalledTimes(1)
      expect(installHostStateSyncMock).toHaveBeenCalledTimes(1)
    })
  })

  it("installs the capability reporter for the linked Host", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    mount()
    await waitFor(() => expect(createCapabilityReportMock).toHaveBeenCalledTimes(1))
  })

  it("restarts host bindings when the companion config changes, and survives a restart failure", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    mount()
    await waitFor(() => expect(hydrateMock).toHaveBeenCalledTimes(1))

    window.dispatchEvent(new Event("cognia:companion-config-changed"))
    await waitFor(() => expect(hydrateMock).toHaveBeenCalledTimes(2))
  })

  it("logs, and keeps running, when a config-change restart of the host bindings fails", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    mount()
    await waitFor(() => expect(hydrateMock).toHaveBeenCalledTimes(1))

    adoptHostsMock.mockRejectedValueOnce(new Error("adoption exploded"))
    window.dispatchEvent(new Event("cognia:companion-config-changed"))
    await waitFor(() =>
      expect(logWarn).toHaveBeenCalledWith(
        "companion: failed to restart Host bindings",
        expect.objectContaining({ error: "adoption exploded" })
      )
    )
  })

  it("logs when a permission-triggered push registration rejects", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    mount()
    await waitFor(() => expect(registerPushMock).toHaveBeenCalled())
    expect(notificationPermissionHandler).not.toBeNull()

    registerPushMock.mockRejectedValueOnce(new Error("apns down"))
    notificationPermissionHandler?.()
    await waitFor(() =>
      expect(logWarn).toHaveBeenCalledWith(
        "companion: permission-triggered push registration failed",
        expect.objectContaining({ error: "apns down" })
      )
    )
  })

  it("stops a host-state sync that resolves after the bindings were torn down", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    transportCallMock.mockResolvedValue(
      buildLocalHostFeatureManifest({ platform: "tauri", hostId: "host-a" })
    )
    let releaseInstall: (() => void) | undefined
    installHostStateSyncMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseInstall = () =>
            resolve({
              status: { migrationStage: "host-authoritative" },
              stop: hostStateStopMock,
              resync: hostStateResyncMock,
            })
        })
    )
    const view = mount()
    await waitFor(() => expect(installHostStateSyncMock).toHaveBeenCalled())
    view.unmount()
    releaseInstall?.()
    await waitFor(() => expect(hostStateStopMock).toHaveBeenCalledTimes(1))
    // Never installed as a binding: no sync-down, no listeners.
    expect(runSyncDownMock).not.toHaveBeenCalled()
  })

  it("tolerates a native cleanup that throws on unmount", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(null)
    getSettingsMock.mockResolvedValue({ mobileRuntimeMode: "standalone" })
    deeplinkUnsubMock.mockImplementationOnce(() => {
      throw new Error("already gone")
    })
    const view = mount()
    await waitFor(() => expect(deeplinkSubscribeMock).toHaveBeenCalled())
    expect(() => view.unmount()).not.toThrow()
    expect(deeplinkUnsubMock).toHaveBeenCalled()
  })

  it("classifies a tunnelled host as cloud, and hands the remote step server a live device id", async () => {
    setMobile()
    classifyWsHostMock.mockReturnValue("wss-tunnel")
    getActiveHostMock.mockResolvedValue({
      hostId: "host-b",
      endpoints: { baseUrl: "wss://relay.example/ws" },
    })
    hydrateMock.mockResolvedValue(pairedConfig)
    loadCompanionConfigMock.mockReturnValue({ deviceId: "dev-42" })
    mount()
    await waitFor(() => expect(remoteStepServerOptionsMock).toHaveBeenCalled())
    expect(setRuntimeSnapshotMock).toHaveBeenCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ hostKind: "cloud" }) })
    )
    const options = remoteStepServerOptionsMock.mock.calls[0][0] as { getDeviceId: () => unknown }
    expect(options.getDeviceId()).toBe("dev-42")
    loadCompanionConfigMock.mockReturnValue(null)
    expect(options.getDeviceId()).toBeUndefined()
  })

  it("reports Huawei registration and token rotation to the bound host and tears down the listener", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    registerPushMock.mockResolvedValue({
      kind: "registered",
      token: "hms-initial",
      platform: "android",
      provider: "hms",
    })
    const view = mount()
    await waitFor(() =>
      expect(reportPushTokenMock).toHaveBeenCalledWith("hms-initial", "android", "hms")
    )
    await act(async () => {
      pushTokenChangeHandler?.({ token: "hms-rotated", platform: "android", provider: "hms" })
    })
    await waitFor(() =>
      expect(reportPushTokenMock).toHaveBeenCalledWith("hms-rotated", "android", "hms")
    )
    const listener = pushTokenChangeHandler
    view.unmount()
    expect(pushTokenChangeUnsubMock).toHaveBeenCalled()
    await act(async () => {
      listener?.({ token: "stale", platform: "android", provider: "hms" })
    })
    expect(reportPushTokenMock).not.toHaveBeenCalledWith("stale", "android", "hms")
  })

  it.each(["listener", "registration", "report"] as const)(
    "finishes pairing before push %s settles and ignores work after teardown",
    async (phase) => {
      setMobile()
      hydrateMock.mockResolvedValueOnce(null).mockResolvedValue(pairedConfig)
      getSettingsMock.mockResolvedValue({ mobileRuntimeMode: "paired" })
      const gate = Promise.withResolvers<void>()
      const token = { kind: "registered", token: "late", platform: "android" }
      registerPushMock.mockResolvedValue(token)
      if (phase === "listener") {
        subscribePushTokenChangesMock.mockImplementationOnce(async () => {
          await gate.promise
          return pushTokenChangeUnsubMock
        })
      } else if (phase === "registration") {
        registerPushMock.mockReturnValueOnce(gate.promise.then(() => token))
      } else {
        reportPushTokenMock.mockReturnValueOnce(gate.promise.then(() => ({ ok: true })))
      }

      const view = mount()
      await waitFor(() => expect(replaceMock).toHaveBeenCalledWith("/pair"))
      const paired = jest.fn()
      const binding = restartMobileHostBindings().then(paired)
      try {
        await waitFor(() => expect(subscribePushTokenChangesMock).toHaveBeenCalledTimes(1))
        if (phase !== "listener")
          await waitFor(() => expect(registerPushMock).toHaveBeenCalledTimes(1))
        if (phase === "report")
          await waitFor(() => expect(reportPushTokenMock).toHaveBeenCalledTimes(1))
        await waitFor(() => expect(paired).toHaveBeenCalledTimes(1))
        expect(runSyncDownMock).toHaveBeenCalledTimes(1)
        expect(installForegroundSyncMock).toHaveBeenCalledTimes(1)
      } finally {
        view.unmount()
        gate.resolve()
        await binding
      }
      await waitFor(() => expect(pushTokenChangeUnsubMock).toHaveBeenCalledTimes(1))
      expect(registerPushMock).toHaveBeenCalledTimes(phase === "listener" ? 0 : 1)
      expect(reportPushTokenMock).toHaveBeenCalledTimes(phase === "report" ? 1 : 0)
    }
  )

  it("registers push once: a later permission grant is a no-op after success, and de-dupes a concurrent grant", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    let releasePush: (() => void) | undefined
    registerPushMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releasePush = () => resolve({ kind: "registered", token: "tok-1", platform: "ios" })
        })
    )
    mount()
    await waitFor(() => expect(registerPushMock).toHaveBeenCalledTimes(1))
    // A grant while the first attempt is still in flight joins it.
    notificationPermissionHandler?.()
    expect(registerPushMock).toHaveBeenCalledTimes(1)

    releasePush?.()
    await waitFor(() => expect(reportPushTokenMock).toHaveBeenCalledWith("tok-1", "ios"))
    // Registered: a later grant has nothing to do.
    notificationPermissionHandler?.()
    await new Promise((r) => setTimeout(r, 0))
    expect(registerPushMock).toHaveBeenCalledTimes(1)
  })

  describe("app language", () => {
    const nextIntl = jest.requireMock<{ useLocale: () => string }>("next-intl")
    let useLocaleSpy: jest.SpyInstance
    const tree = (
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )
    beforeEach(() => {
      useLocaleSpy = jest.spyOn(nextIntl, "useLocale").mockReturnValue("en")
      setMobile()
      hydrateMock.mockResolvedValue(pairedConfig)
      registerPushMock.mockResolvedValue({ kind: "registered", token: "tok-1", platform: "ios" })
    })
    afterEach(() => useLocaleSpy.mockRestore())

    it("reports it with the token, and again when it changes", async () => {
      const view = render(tree)
      await waitFor(() => expect(mockReportedLocales).toEqual(["en"]))

      useLocaleSpy.mockReturnValue("zh-CN")
      view.rerender(
        <CompanionBootProvider>
          <div>child</div>
        </CompanionBootProvider>
      )
      await waitFor(() => expect(mockReportedLocales).toEqual(["en", "zh-CN"]))
      expect(reportPushTokenMock).toHaveBeenLastCalledWith("tok-1", "ios")
      // The same token: the phone is not registered a second time.
      expect(registerPushMock).toHaveBeenCalledTimes(1)
    })

    it("updates the language without replacing a newer token waiting for the Host", async () => {
      const setPlanes = observePlanes()
      const view = render(tree)
      await waitFor(() => expect(mockReportedLocales).toEqual(["en"]))
      const manifest = Promise.withResolvers<unknown>()
      transportCallMock.mockReturnValueOnce(manifest.promise)
      await act(async () => {
        setPlanes({ events: "connecting" })
        pushTokenChangeHandler?.({ platform: "android", provider: "hms", token: "fresh" })
      })
      useLocaleSpy.mockReturnValue("zh-CN")
      view.rerender(
        <CompanionBootProvider>
          <div>child</div>
        </CompanionBootProvider>
      )
      expect(mockReportedLocales).toEqual(["en"])
      await act(async () => {
        manifest.resolve({ schemaVersion: 2 })
      })
      expect(mockReportedLocales).toEqual(["en", "zh-CN"])
      expect(reportPushTokenMock).toHaveBeenLastCalledWith("fresh", "android", "hms")
    })

    it("sends the new one after a report that was on its way", async () => {
      let finish: (() => void) | undefined
      reportPushTokenMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ ok: true })
          })
      )
      const view = render(tree)
      await waitFor(() => expect(mockReportedLocales).toEqual(["en"]))
      useLocaleSpy.mockReturnValue("zh-CN")
      view.rerender(
        <CompanionBootProvider>
          <div>child</div>
        </CompanionBootProvider>
      )
      expect(mockReportedLocales).toEqual(["en"])
      await act(async () => finish?.())
      await waitFor(() => expect(mockReportedLocales).toEqual(["en", "zh-CN"]))
    })

    it("stays quiet when the computer is away, and catches up on reconnect", async () => {
      const setPlanes = observePlanes()
      const view = render(tree)
      await waitFor(() => expect(mockReportedLocales).toEqual(["en"]))
      ;(toast.error as jest.Mock).mockClear()

      reportPushTokenMock.mockResolvedValueOnce({ ok: false, reason: "offline" })
      useLocaleSpy.mockReturnValue("zh-CN")
      view.rerender(
        <CompanionBootProvider>
          <div>child</div>
        </CompanionBootProvider>
      )
      await waitFor(() =>
        expect(logWarn).toHaveBeenCalledWith("companion: failed to report push token", {
          reason: "offline",
        })
      )
      // Notifications still arrive, in the old language: nothing to alarm about.
      expect(toast.error).not.toHaveBeenCalled()

      await act(async () => {
        setPlanes({ rpc: "unavailable" })
        setPlanes({ rpc: "ready" })
      })
      await waitFor(() => expect(mockReportedLocales).toEqual(["en", "zh-CN", "zh-CN"]))
      expect(registerPushMock).toHaveBeenCalledTimes(1)
    })
  })

  it("retries a failed Huawei token refresh on reconnect without minting another token", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    const setPlanes = observePlanes()
    registerPushMock.mockResolvedValue({
      kind: "registered",
      token: "hms-first",
      platform: "android",
      provider: "hms",
    })
    mount()
    await waitFor(() =>
      expect(reportPushTokenMock).toHaveBeenCalledWith("hms-first", "android", "hms")
    )
    reportPushTokenMock.mockResolvedValueOnce({ ok: false, reason: "offline" })
    await act(async () => {
      pushTokenChangeHandler?.({ token: "hms-new", platform: "android", provider: "hms" })
    })
    await waitFor(() => expect(reportPushTokenMock).toHaveBeenCalledTimes(2))
    await act(async () => {
      setPlanes({ rpc: "unavailable" })
      setPlanes({ rpc: "ready" })
    })
    await waitFor(() => expect(reportPushTokenMock).toHaveBeenCalledTimes(3))
    expect(reportPushTokenMock).toHaveBeenLastCalledWith("hms-new", "android", "hms")
    expect(registerPushMock).toHaveBeenCalledTimes(1)
  })

  it("stringifies non-Error failures in its warnings", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    transportCallMock.mockRejectedValueOnce("manifest-nope")
    mount()
    await waitFor(() =>
      expect(logWarn).toHaveBeenCalledWith(
        "companion: host manifest unavailable",
        expect.objectContaining({ error: "manifest-nope" })
      )
    )
    adoptHostsMock.mockRejectedValueOnce("restart-nope")
    window.dispatchEvent(new Event("cognia:companion-config-changed"))
    await waitFor(() =>
      expect(logWarn).toHaveBeenCalledWith(
        "companion: failed to restart Host bindings",
        expect.objectContaining({ error: "restart-nope" })
      )
    )
  })

  it("stringifies a non-Error sync-down failure and a non-Error push failure", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    runSyncDownMock.mockRejectedValueOnce("sync-nope")
    mount()
    await waitFor(() =>
      expect(logWarn).toHaveBeenCalledWith(
        "companion: initial sync-down failed",
        expect.objectContaining({ error: "sync-nope" })
      )
    )
    await waitFor(() => expect(registerPushMock).toHaveBeenCalled())
    registerPushMock.mockRejectedValueOnce("push-nope")
    notificationPermissionHandler?.()
    await waitFor(() =>
      expect(logWarn).toHaveBeenCalledWith(
        "companion: permission-triggered push registration failed",
        expect.objectContaining({ error: "push-nope" })
      )
    )
  })

  it("ignores foreground pushes and pushes without a session id", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(null)
    getSettingsMock.mockResolvedValue({ mobileRuntimeMode: "standalone" })
    let pushObserver: ((d: unknown) => void) | null = null
    installPushBridgeMock.mockImplementationOnce((observer: (d: unknown) => void) => {
      pushObserver = observer
      return Promise.resolve(uninstallPushBridgeMock)
    })
    mount()
    await waitFor(() => expect(pushObserver).not.toBeNull())
    pushObserver!({ data: {}, foreground: false })
    pushObserver!({ data: { sessionId: "s-1" }, foreground: true })
    expect(pushMock).not.toHaveBeenCalled()
  })

  it("opens the exact decision a tapped needs-input push names", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(null)
    getSettingsMock.mockResolvedValue({ mobileRuntimeMode: "standalone" })
    let pushObserver: ((d: unknown) => void) | null = null
    installPushBridgeMock.mockImplementationOnce((observer: (d: unknown) => void) => {
      pushObserver = observer
      return Promise.resolve(uninstallPushBridgeMock)
    })
    mount()
    await waitFor(() => expect(pushObserver).not.toBeNull())

    const href = "/remote-sessions?session=s-1&decision=req-2"
    pushObserver!({ data: { sessionId: "s-1", requestId: "req-2", href }, foreground: true })
    expect(pushMock).not.toHaveBeenCalled()
    pushObserver!({ data: { sessionId: "s-1", requestId: "req-2", href }, foreground: false })
    expect(pushMock).toHaveBeenLastCalledWith(href)

    // A link that disagrees with the ids is not followed; the session still opens.
    pushObserver!({
      data: { sessionId: "s-1", requestId: "req-2", href: "/settings?session=s-1" },
      foreground: false,
    })
    expect(pushMock).toHaveBeenLastCalledWith("/?session=s-1")
  })

  it("opens the approvals page for a tapped run-approval push, and only that page", async () => {
    // ADR-0224 A7: the push carries the page whose approvals card answers it.
    setMobile()
    hydrateMock.mockResolvedValue(null)
    getSettingsMock.mockResolvedValue({ mobileRuntimeMode: "standalone" })
    let pushObserver: ((d: unknown) => void) | null = null
    installPushBridgeMock.mockImplementationOnce((observer: (d: unknown) => void) => {
      pushObserver = observer
      return Promise.resolve(uninstallPushBridgeMock)
    })
    mount()
    await waitFor(() => expect(pushObserver).not.toBeNull())
    pushObserver!({ data: { interruptId: "i1", href: "/bots" }, foreground: true })
    pushObserver!({ data: { interruptId: "i1", href: "/settings" }, foreground: false })
    expect(pushMock).not.toHaveBeenCalled()
    pushObserver!({ data: { interruptId: "i1", href: "/scheduler" }, foreground: false })
    expect(pushMock).toHaveBeenCalledWith("/scheduler?approval=i1")
    // The Notification Center keeps the same link, under the source the Host named.
    expect(
      installPushBridgeMock.mock.calls[0][1]({ interruptId: "i1", href: "/bots", source: "system" })
    ).toEqual({ href: "/bots?approval=i1" })
  })

  it("opens the request or the run a tapped workflow push is about", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(null)
    getSettingsMock.mockResolvedValue({ mobileRuntimeMode: "standalone" })
    let pushObserver: ((d: unknown) => void) | null = null
    installPushBridgeMock.mockImplementationOnce((observer: (d: unknown) => void) => {
      pushObserver = observer
      return Promise.resolve(uninstallPushBridgeMock)
    })
    mount()
    await waitFor(() => expect(pushObserver).not.toBeNull())
    const run = { runId: "run-1", workflowId: "wf-1" }

    pushObserver!({ data: { ...run, approvalId: "apr-1" }, foreground: true })
    expect(pushMock).not.toHaveBeenCalled()
    pushObserver!({ data: { ...run, approvalId: "apr-1" }, foreground: false })
    expect(pushMock).toHaveBeenLastCalledWith("/workflows?approval=apr-1")
    pushObserver!({ data: { ...run, requestId: "hir-1" }, foreground: false })
    expect(pushMock).toHaveBeenLastCalledWith("/workflows?form=hir-1")
    pushObserver!({ data: { ...run, status: "failed" }, foreground: false })
    expect(pushMock).toHaveBeenLastCalledWith("/workflows/run?id=wf-1&runId=run-1")
    // The Notification Center files it the same way.
    expect(installPushBridgeMock.mock.calls[0][1]({ ...run, approvalId: "apr-1" })).toEqual({
      source: "workflow",
      href: "/workflows?approval=apr-1",
    })
  })
})

describe("<CompanionBootProvider /> — push taps open on the Host that sent them", () => {
  const hostA = {
    hostId: "host-a",
    deviceId: "dev-a",
    label: "Studio Mac",
    endpoints: { baseUrl: "https://studio.example" },
  }
  const hostB = {
    hostId: "host-b",
    deviceId: "dev-b",
    label: "Cloud box",
    endpoints: { baseUrl: "https://cloud.example" },
  }
  const toastSuccess = () => jest.mocked(toast.success)
  const toastError = () => jest.mocked(toast.error)

  async function mountWithObserver() {
    setMobile()
    hydrateMock.mockResolvedValue(null)
    getSettingsMock.mockResolvedValue({ mobileRuntimeMode: "standalone" })
    let pushObserver: ((d: unknown) => void) | null = null
    installPushBridgeMock.mockImplementationOnce((observer: (d: unknown) => void) => {
      pushObserver = observer
      return Promise.resolve(uninstallPushBridgeMock)
    })
    const view = render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )
    await waitFor(() => expect(pushObserver).not.toBeNull())
    return {
      tap: (data: Record<string, unknown>) => pushObserver!({ data, foreground: false }),
      view,
    }
  }

  beforeEach(() => {
    toastSuccess().mockClear()
    toastError().mockClear()
    getActiveHostMock.mockResolvedValue(hostA)
    listHostsMock.mockResolvedValue([hostA, hostB])
  })

  it("opens a push from the selected Host there, without switching", async () => {
    const { tap } = await mountWithObserver()
    tap({ sessionId: "s-1", deviceId: "dev-a" })
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/?session=s-1"))
    expect(listHostsMock).toHaveBeenCalledWith("local_acct_a")
    expect(switchHostMock).not.toHaveBeenCalled()
  })

  it("switches to the paired Host that sent the push before opening it", async () => {
    let finishSwitch!: () => void
    switchHostMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishSwitch = resolve))
    )
    const { tap } = await mountWithObserver()
    tap({ href: "/scheduler", deviceId: "dev-b" })
    await waitFor(() =>
      expect(switchHostMock).toHaveBeenCalledWith({
        accountId: "local_acct_a",
        hostId: "host-b",
        platform: "mobile",
      })
    )
    expect(pushMock).not.toHaveBeenCalled()
    finishSwitch()
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/scheduler"))
    expect(toastSuccess()).toHaveBeenCalledWith(expect.stringContaining("Cloud box"))
  })

  it("refuses a push from a Host that is no longer paired", async () => {
    const { tap } = await mountWithObserver()
    tap({ sessionId: "s-9", deviceId: "dev-removed" })
    await waitFor(() => expect(toastError()).toHaveBeenCalledTimes(1))
    expect(toastError().mock.calls[0][0]).toMatch(/no longer paired/)
    expect(pushMock).not.toHaveBeenCalled()
    expect(switchHostMock).not.toHaveBeenCalled()
  })

  it("does not open the push when the switch fails", async () => {
    switchHostMock.mockRejectedValueOnce(new Error("Host unreachable"))
    const { tap } = await mountWithObserver()
    tap({ sessionId: "s-2", deviceId: "dev-b" })
    await waitFor(() =>
      expect(toastError()).toHaveBeenCalledWith(expect.stringContaining("Cloud box"))
    )
    expect(pushMock).not.toHaveBeenCalled()
    expect(logWarn).toHaveBeenCalledWith(
      "companion: could not open a push on its Host",
      expect.objectContaining({ error: "Host unreachable" })
    )
  })

  it("keeps opening a push that names no device as before", async () => {
    const { tap } = await mountWithObserver()
    tap({ sessionId: "s-3" })
    expect(pushMock).toHaveBeenCalledWith("/?session=s-3")
    expect(listHostsMock).not.toHaveBeenCalled()
  })

  it("holds a tap until the account unlocks, then routes it", async () => {
    accountProfileMock = {
      accounts: [{ id: "acct_locked" }],
      activeAccountId: "acct_locked",
      unlockedAccountId: null,
    }
    const { tap } = await mountWithObserver()
    tap({ sessionId: "s-4", deviceId: "dev-a" })
    await act(async () => {})
    expect(pushMock).not.toHaveBeenCalled()
    expect(listHostsMock).not.toHaveBeenCalled()
    accountProfileMock = { ...accountProfileMock, unlockedAccountId: "acct_locked" }
    act(() => accountListeners.forEach((listener) => listener()))
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/?session=s-4"))
    expect(listHostsMock).toHaveBeenCalledWith("acct_locked")
  })

  it("lets a newer tap supersede one still switching Hosts", async () => {
    let finishSwitch!: () => void
    switchHostMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishSwitch = resolve))
    )
    const { tap } = await mountWithObserver()
    tap({ sessionId: "s-old", deviceId: "dev-b" })
    await waitFor(() => expect(switchHostMock).toHaveBeenCalledTimes(1))
    tap({ sessionId: "s-new" })
    expect(pushMock).toHaveBeenCalledWith("/?session=s-new")
    finishSwitch()
    await act(async () => {})
    expect(pushMock).toHaveBeenCalledTimes(1)
    expect(toastSuccess()).not.toHaveBeenCalled()
  })

  it("routes a push's Notification Center record the same way, and stops when unmounted", async () => {
    const { view } = await mountWithObserver()
    const open = jest.fn()
    openOnPushHost("dev-b", open)
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1))
    expect(switchHostMock).toHaveBeenCalledWith({
      accountId: "local_acct_a",
      hostId: "host-b",
      platform: "mobile",
    })
    openOnPushHost("dev-removed", open)
    await waitFor(() => expect(toastError()).toHaveBeenCalledTimes(1))
    expect(open).toHaveBeenCalledTimes(1)
    view.unmount()
    // Without the phone shell's routing, an addressed record opens at once.
    openOnPushHost("dev-b", open)
    expect(open).toHaveBeenCalledTimes(2)
  })

  it("drops a tap still being routed when the provider unmounts", async () => {
    let finishSwitch!: () => void
    switchHostMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishSwitch = resolve))
    )
    const { tap, view } = await mountWithObserver()
    tap({ sessionId: "s-5", deviceId: "dev-b" })
    await waitFor(() => expect(switchHostMock).toHaveBeenCalledTimes(1))
    view.unmount()
    finishSwitch()
    await act(async () => {})
    expect(pushMock).not.toHaveBeenCalled()
  })
})

describe("<CompanionBootProvider /> — manifest retry after a boot without network", () => {
  const manifestCalls = () =>
    transportCallMock.mock.calls.filter(([method]) => method === "host_feature_manifest").length
  const stages = () => {
    const snap = getMobileBootSnapshot()
    return {
      settled: snap.settled,
      host: `${snap.stages.host.status}:${snap.stages.host.detail}`,
      sync: `${snap.stages.sync.status}:${snap.stages.sync.detail}`,
    }
  }

  function mount() {
    return render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )
  }

  beforeEach(() => {
    updateSnapshotMock.mockClear()
  })

  afterEach(() => {
    jest.useRealTimers()
    delete mockTransport.onTierChange
  })

  it("keeps retrying after the first failure and goes online once the Host answers", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    transportCallMock.mockRejectedValueOnce(new Error("no network"))
    mount()

    // The splash is released on the first failure, with the snapshot left
    // "connecting" rather than "offline".
    await waitFor(() => expect(stages().host).toBe("failed:offline"))
    expect(stages()).toMatchObject({ settled: true, sync: "skipped:notNeeded" })
    expect(updateSnapshotMock).toHaveBeenCalledWith({
      connectionState: "connecting",
      host: undefined,
    })
    expect(updateSnapshotMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ connectionState: "offline" })
    )

    await waitFor(() => expect(runSyncDownMock).toHaveBeenCalled())
    expect(manifestCalls()).toBe(2)
    await waitFor(() =>
      expect(updateSnapshotMock).toHaveBeenLastCalledWith({ connectionState: "online" })
    )
    expect(stages()).toEqual({ settled: true, host: "done:linked", sync: "done:synced" })
    expect(installForegroundSyncMock).toHaveBeenCalled()
    expect(installEventDrivenSyncMock).toHaveBeenCalled()
  })

  it("wakes the wait early when the transport tier leaves offline", async () => {
    jest.useFakeTimers()
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    let tierHandler: ((tier: string) => void) | null = null
    const detachTier = jest.fn()
    mockTransport.onTierChange = jest.fn((handler: (tier: string) => void) => {
      tierHandler = handler
      handler("offline")
      return detachTier
    })
    // A long Host-named wait: only the tier change can end it inside this test.
    transportCallMock.mockRejectedValueOnce(
      Object.assign(new Error("carrier down"), {
        code: "unavailable",
        retryable: true,
        retryAfterMs: 60_000,
      })
    )
    mount()

    await waitFor(() => expect(stages().host).toBe("failed:offline"))
    expect(manifestCalls()).toBe(1)
    // Same tier again is not a transition.
    act(() => tierHandler?.("offline"))
    await act(async () => {
      await Promise.resolve()
    })
    expect(manifestCalls()).toBe(1)

    act(() => tierHandler?.("rtc-direct"))
    await waitFor(() => expect(manifestCalls()).toBe(2))
    await waitFor(() =>
      expect(updateSnapshotMock).toHaveBeenLastCalledWith({ connectionState: "online" })
    )
    // The wait is over: the tier subscription is released.
    expect(detachTier).toHaveBeenCalledTimes(1)
  })

  it("stops retrying on a non-retryable refusal and reports the Host as offline", async () => {
    jest.useFakeTimers()
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    transportCallMock.mockRejectedValue(
      Object.assign(new Error("grant revoked"), { code: "grant_revoked", retryable: false })
    )
    mount()

    await waitFor(() =>
      expect(updateSnapshotMock).toHaveBeenCalledWith({
        connectionState: "offline",
        host: { compatible: false, operations: [], grants: [] },
      })
    )
    expect(stages()).toMatchObject({ settled: true, host: "failed:offline" })
    expect(logWarn).toHaveBeenCalledWith(
      "companion: host refused the manifest",
      expect.objectContaining({ code: "grant_revoked", error: "grant revoked" })
    )
    await act(async () => {
      jest.advanceTimersByTime(120_000)
    })
    expect(manifestCalls()).toBe(1)
    expect(runSyncDownMock).not.toHaveBeenCalled()
  })

  it("stops the loop on unmount: no further calls and no listener left behind", async () => {
    jest.useFakeTimers()
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    const detachTier = jest.fn()
    mockTransport.onTierChange = jest.fn((handler: (tier: string) => void) => {
      handler("offline")
      return detachTier
    })
    transportCallMock.mockRejectedValue(new Error("no network"))
    const view = mount()

    await waitFor(() => expect(manifestCalls()).toBeGreaterThanOrEqual(1))
    const callsAtUnmount = manifestCalls()
    view.unmount()
    expect(detachTier).toHaveBeenCalledTimes(1)
    await act(async () => {
      jest.advanceTimersByTime(300_000)
    })
    expect(manifestCalls()).toBe(callsAtUnmount)
    expect(runSyncDownMock).not.toHaveBeenCalled()
  })

  it("lets a pairing change restart the bindings while the retries run", async () => {
    jest.useFakeTimers()
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    transportCallMock.mockRejectedValueOnce(
      Object.assign(new Error("carrier down"), {
        code: "unavailable",
        retryable: true,
        retryAfterMs: 60_000,
      })
    )
    mount()
    await waitFor(() => expect(stages().host).toBe("failed:offline"))
    expect(hydrateMock).toHaveBeenCalledTimes(1)

    // The restart is not swallowed by a still-pending first start.
    window.dispatchEvent(new Event("cognia:companion-config-changed"))
    await waitFor(() => expect(hydrateMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(runSyncDownMock).toHaveBeenCalledTimes(1))
    expect(manifestCalls()).toBe(2)
  })
})

describe("<CompanionBootProvider /> — a device that holds no Host capability (ADR-0245)", () => {
  const stages = () => {
    const snap = getMobileBootSnapshot()
    return {
      settled: snap.settled,
      host: `${snap.stages.host.status}:${snap.stages.host.detail}`,
      sync: `${snap.stages.sync.status}:${snap.stages.sync.detail}`,
    }
  }
  const lastConnectionState = () =>
    updateSnapshotMock.mock.calls
      .map(([patch]) => patch.connectionState)
      .filter((state) => state !== undefined)
      .at(-1)
  let planeListener: ((health: { rpc: string; events: string }) => void) | null = null

  function mount() {
    return render(
      <CompanionBootProvider>
        <div>child</div>
      </CompanionBootProvider>
    )
  }

  beforeEach(() => {
    updateSnapshotMock.mockClear()
    planeListener = null
    hostSnapshotMock.mockReturnValue({
      compatible: true,
      operations: ["fs_workspace_roots"],
      grants: [],
    })
  })

  afterEach(() => {
    delete mockTransport.getPlaneHealth
    delete mockTransport.onPlaneHealthChange
  })

  it("links, skips the sync stage and every Host installer, and goes online", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    // Even a transport that could report connection state gets no reporter.
    mockTransport.getConnectionState = () => "connected"
    mockTransport.onConnectionStateChange = () => () => {}
    mount()

    await waitFor(() => expect(stages().settled).toBe(true))
    expect(stages()).toMatchObject({ host: "done:linked", sync: "skipped:notNeeded" })
    await waitFor(() => expect(lastConnectionState()).toBe("online"))
    expect(transportCallMock).toHaveBeenCalledTimes(1)
    expect(installHostStateSyncMock).not.toHaveBeenCalled()
    expect(runSyncDownMock).not.toHaveBeenCalled()
    expect(installForegroundSyncMock).not.toHaveBeenCalled()
    expect(installEventDrivenSyncMock).not.toHaveBeenCalled()
    expect(installWorkflowRunStatusSyncMock).not.toHaveBeenCalled()
    expect(installNetworkSyncMock).not.toHaveBeenCalled()
    expect(installResumeSyncMock).not.toHaveBeenCalled()
    expect(createCapabilityReportMock).not.toHaveBeenCalled()
    expect(remoteStepServerOptionsMock).not.toHaveBeenCalled()
    expect(notificationPermissionHandler).not.toBeNull()
    await act(async () => {
      notificationPermissionHandler?.()
    })
    expect(registerPushMock).not.toHaveBeenCalled()
    expect(reportPushTokenMock).not.toHaveBeenCalled()
  })

  it("follows the RPC plane when the transport reports it", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    mockTransport.getPlaneHealth = () => ({ rpc: "ready", events: "idle" })
    mockTransport.onPlaneHealthChange = (
      listener: (health: { rpc: string; events: string }) => void
    ) => {
      planeListener = listener
      return () => {
        planeListener = null
      }
    }
    const view = mount()

    await waitFor(() => expect(lastConnectionState()).toBe("online"))
    act(() => planeListener?.({ rpc: "unavailable", events: "idle" }))
    expect(lastConnectionState()).toBe("connecting")
    act(() => planeListener?.({ rpc: "unauthenticated", events: "idle" }))
    expect(lastConnectionState()).toBe("offline")
    expect(transportCallMock).toHaveBeenCalledTimes(1)

    view.unmount()
    expect(planeListener).toBeNull()
  })

  it("keeps the full boot for a device whose grants are listed", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    hostSnapshotMock.mockReturnValue({
      compatible: true,
      operations: ["agent_send"],
      grants: ["claude.chat"],
    })
    mount()
    await waitFor(() => expect(stages().sync).toBe("done:synced"))
    expect(installEventDrivenSyncMock).toHaveBeenCalled()
  })

  it("warns on mobile boot when Android System WebView is older than Chromium 111", async () => {
    setMobile()
    hydrateMock.mockResolvedValue(pairedConfig)
    shellInfoMock.mockResolvedValueOnce({
      kind: "ok",
      value: {
        operatingSystem: "android",
        webViewVersion: "108.0.5359.128",
      },
    } as never)
    ;(toast.warning as jest.Mock).mockClear()
    mount()
    await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1))
    expect(logWarn).toHaveBeenCalledWith(
      "companion: outdated Android WebView detected",
      expect.objectContaining({ webViewVersion: "108.0.5359.128", minMajor: 111 })
    )
  })
})
