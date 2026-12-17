jest.mock("@/components/providers/full-messages-gate", () => ({
  LocaleReadyContext: jest.requireActual("react").createContext(true),
  FullMessagesGate: ({
    children,
    fallback,
  }: {
    children: React.ReactNode
    fallback?: React.ReactNode
  }) =>
    mockMessagesPending ? (
      <>{fallback === undefined ? "workspace startup animation" : fallback}</>
    ) : (
      <>{children}</>
    ),
}))
jest.mock("@/components/account/cloud-sign-in-gate", () => ({
  CloudSignInGate: ({ children }: { children: React.ReactNode }) =>
    mockCloudBlocked ? <div data-testid="cloud-sign-in-blocked" /> : <>{children}</>,
}))
jest.mock("@/components/providers/initializers/auto-mode-initializer", () => ({
  AutoModeInitializer: () => <span data-testid="auto-mode-initializer" />,
}))
jest.mock("@/components/providers/mobile-system-chrome-sync", () => ({
  MobileSystemChromeSync: () => <span data-testid="mobile-system-chrome-sync" />,
}))
jest.mock("@/lib/appearance/custom-theme-applier", () => ({
  CustomThemeApplier: () => <span data-testid="custom-theme-applier" />,
}))
jest.mock("@/components/providers/onboarding-gate", () => ({
  OnboardingGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
let mockPathname = "/"
let mockAccount = "open"
let mockRecovery = false
let mockCloudBlocked = false
let mockMessagesPending = false
jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock("@/components/providers/initializers/window-liveness-initializers", () => ({
  WindowLivenessInitializers: () => <span data-testid="window-liveness" />,
}))
jest.mock("@/components/providers/initializers/mobile-only-initializers", () => ({
  MobileNativeSplashInitializer: () => <span data-testid="native-splash-handoff" />,
  MobileOnlyInitializers: () => <span data-testid="mobile-splash-overlay" />,
}))
jest.mock("@/components/error/db-upgrade-blocked-dialog", () => ({
  DbUpgradeBlockedDialog: () => <span data-testid="db-upgrade-error" />,
}))
jest.mock("@/components/providers/initializers/plugin-runtime-initializer", () => ({
  PluginRuntimeInitializer: () => <span data-testid="plugin-runtime" />,
}))
jest.mock("@/components/providers/initializers/account-store-initializer", () => ({
  AccountStoreInitializer: () => <span data-testid="account-store-initializer" />,
}))
// These hosts render nothing while idle. Sentinels catch missing or duplicate
// mounts in the production tree; each host's own suite exercises its behavior.
jest.mock("@/components/plugins/dialogs/plugin-modal-root", () => ({
  PluginModalRoot: () => <span data-testid="plugin-modal-root" />,
}))
jest.mock("@/components/plugins/dialogs/plugin-consent-overlay", () => ({
  PluginConsentOverlay: () => <span data-testid="plugin-consent-overlay" />,
}))
jest.mock("@/components/plugins/plugin-permission-request-host", () => ({
  PluginPermissionRequestHost: () => <span data-testid="plugin-permission-request-host" />,
}))
jest.mock("@/components/plugins/plugin-data-snapshot-space-host", () => ({
  PluginDataSnapshotSpaceHost: () => <span data-testid="plugin-data-snapshot-space-host" />,
}))
jest.mock("@/components/plugins/python/python-prepare-prompt-host", () => ({
  PythonPreparePromptHost: () => <span data-testid="python-prepare-prompt-host" />,
}))
jest.mock("@/components/plugins/auth/plugin-connection-prompt-host", () => ({
  PluginConnectionPromptHost: () => <span data-testid="plugin-connection-prompt-host" />,
}))
jest.mock("@/components/plugins/plugin-enable-failure-toaster", () => ({
  PluginEnableFailureToaster: () => <span data-testid="plugin-enable-failure-toaster" />,
}))
jest.mock("@/components/account/sync/account-sync-host", () => ({
  AccountSyncHost: () => <span data-testid="account-sync-host" />,
}))
jest.mock("@/components/providers/initializers/prompt-overrides-initializer", () => ({
  PromptOverridesInitializer: () => <span data-testid="prompt-overrides-initializer" />,
}))
jest.mock("@/components/providers/recovery-boot-gate", () => ({
  RecoveryBootGate: ({ children }: { children: React.ReactNode }) =>
    mockRecovery ? <span data-testid="recovery" /> : <>{children}</>,
}))
jest.mock("@/components/account/account-gate", () => ({
  AccountGate: ({ children }: { children: React.ReactNode }) => {
    if (mockAccount === "fresh") return <span data-testid="account-create" />
    if (mockAccount === "locked") return <span data-testid="account-locked" />
    return <>{children}</>
  },
}))

import { renderToStaticMarkup } from "react-dom/server"
import { getVectorRuntimeAdapters } from "@cognia/vector/runtime-adapters"
import { AppRuntime } from "./app-runtime"

const pluginHosts = [
  "plugin-modal-root",
  "plugin-consent-overlay",
  "plugin-permission-request-host",
  "plugin-data-snapshot-space-host",
  "python-prepare-prompt-host",
  "plugin-connection-prompt-host",
  "plugin-enable-failure-toaster",
]

function expectNoPluginHosts(markup: string) {
  for (const host of pluginHosts) {
    expect(markup).not.toContain(`data-testid="${host}"`)
  }
}

const renderRuntime = () =>
  renderToStaticMarkup(
    <AppRuntime
      companionBoot={<div data-testid="platform-companion-boot" />}
      pendingDialogs={<div role="dialog" />}
      shell={
        <div data-testid="platform-shell">
          <main>page content</main>
        </div>
      }
    >
      <main>page content</main>
    </AppRuntime>
  )

// Installed when the module loads, before anything renders: the vector store
// throws on use without it. Pinned here because the install used to live in
// `instrumentation-client.ts`, where it broke every route in `next dev`.
describe("AppRuntime module", () => {
  it("registers the vector runtime adapters on load", () => {
    expect(getVectorRuntimeAdapters().isTauri()).toBe(false)
  })
})

describe("AppRuntime boot boundaries", () => {
  afterEach(() => {
    mockPathname = "/"
    mockAccount = "open"
    mockRecovery = false
    mockCloudBlocked = false
    mockMessagesPending = false
  })

  it("keeps liveness, native splash handoff and database errors visible before unlock", () => {
    mockAccount = "locked"
    const markup = renderRuntime()
    expect(markup).toContain('data-testid="window-liveness"')
    expect(markup).toContain('data-testid="native-splash-handoff"')
    expect(markup).toContain('data-testid="db-upgrade-error"')
    expect(markup).toContain('data-testid="account-locked"')
    expect(markup).not.toContain('data-testid="plugin-runtime"')
    expect(markup).not.toContain('data-testid="mobile-splash-overlay"')
    expect(markup).not.toContain("page content")
    expectNoPluginHosts(markup)
  })

  it("holds all post-recovery plugin and app surfaces back in recovery mode", () => {
    mockRecovery = true
    const markup = renderRuntime()
    expect(markup).toContain('data-testid="recovery"')
    expect(markup).not.toContain('data-testid="plugin-runtime"')
    expect(markup).not.toContain('data-testid="mobile-splash-overlay"')
    expect(markup).not.toContain("page content")
    expectNoPluginHosts(markup)
  })

  it.each(["/tray-panel", "/usage-dock.html", "/chat-copilot", "/prototype/demo"])(
    "keeps the app frame fallback for %s free of account gating and app initializers",
    (pathname) => {
      mockPathname = pathname
      mockAccount = "locked"
      const markup = renderRuntime()
      expect(markup).toContain("<main>page content</main>")
      expect(markup).not.toContain('data-testid="platform-shell"')
      expect(markup).not.toContain('data-testid="window-liveness"')
      expect(markup).not.toContain('data-testid="account-locked"')
      expect(markup).not.toContain('data-testid="plugin-runtime"')
      expectNoPluginHosts(markup)
    }
  )

  it.each(["/pet-overlay", "/pet-popup", "/pet-overlay.html", "/pet-popup/"])(
    "does not paint the workspace startup animation while %s loads its messages",
    (pathname) => {
      mockPathname = pathname
      mockMessagesPending = true
      const markup = renderRuntime()
      expect(markup).not.toContain("workspace startup animation")
      expect(markup).not.toContain("page content")
      expect(markup).not.toContain('data-testid="mobile-splash-overlay"')
    }
  )

  it("keeps the workspace startup animation in the main window", () => {
    mockMessagesPending = true
    expect(renderRuntime()).toContain("workspace startup animation")
  })

  // The share viewer, `/status` and the OAuth returns are public documents in
  // the `app/(public)` route group, which never mounts this runtime. Here they
  // are ordinary routes behind the gates, like any address the app serves.
  it.each(["/status", "/logto/callback", "/plugin-auth/callback", "/share/view"])(
    "keeps no public-document branch for %s",
    (pathname) => {
      mockPathname = pathname
      mockAccount = "locked"
      const markup = renderRuntime()
      expect(markup).toContain('data-testid="account-locked"')
      expect(markup).not.toContain("page content")
    }
  )

  it("keeps app content and mobile splash inside the unlocked runtime", () => {
    const markup = renderRuntime()
    expect(markup).toContain("<main>page content</main>")
    // The full runtime draws the route the frame wrapped in the platform shell,
    // once: the bare route is only for the lightweight branch.
    expect(markup.split('data-testid="platform-shell"')).toHaveLength(2)
    expect(markup.split("<main>page content</main>")).toHaveLength(2)
    expect(markup).toContain('data-testid="plugin-runtime"')
    expect(markup).toContain('data-testid="mobile-splash-overlay"')
  })

  it.each(pluginHosts)("mounts %s exactly once in the unlocked production runtime", (host) => {
    const markup = renderRuntime()
    expect(markup.split(`data-testid="${host}"`)).toHaveLength(2)
  })

  // Keystroke-path prompt consumers resolve synchronously (ADR-0236), so the
  // snapshot must be loaded for the unlocked account's database.
  it("mounts the prompt override snapshot initializer only in the unlocked runtime", () => {
    expect(renderRuntime().split('data-testid="prompt-overrides-initializer"')).toHaveLength(2)
    mockAccount = "locked"
    expect(renderRuntime()).not.toContain('data-testid="prompt-overrides-initializer"')
  })

  // The frame builds the companion boot host (its providers are the initializer
  // shell's); the runtime only places it, once, in the unlocked runtime.
  it("mounts the companion boot host it is handed once, and only in the unlocked runtime", () => {
    expect(renderRuntime().split('data-testid="platform-companion-boot"')).toHaveLength(2)
    mockAccount = "locked"
    expect(renderRuntime()).not.toContain('data-testid="platform-companion-boot"')
    mockAccount = "open"
    mockPathname = "/tray-panel"
    expect(renderRuntime()).not.toContain('data-testid="platform-companion-boot"')
  })

  it("mounts the pending dialog host once after unlock and keeps it out of lightweight routes", () => {
    expect(renderRuntime().split('role="dialog"')).toHaveLength(2)
    mockAccount = "locked"
    expect(renderRuntime()).not.toContain('role="dialog"')
    mockAccount = "open"
    mockPathname = "/tray-panel"
    expect(renderRuntime()).not.toContain('role="dialog"')
  })

  it("mounts the account sync host once, and only in the unlocked runtime", () => {
    expect(renderRuntime().split('data-testid="account-sync-host"')).toHaveLength(2)
    mockAccount = "locked"
    expect(renderRuntime()).not.toContain('data-testid="account-sync-host"')
  })

  it("applies auto-mode, custom themes, and mobile system chrome while CloudSignInGate is showing", () => {
    mockCloudBlocked = true
    const markup = renderRuntime()
    expect(markup).toContain('data-testid="cloud-sign-in-blocked"')
    expect(markup).toContain('data-testid="auto-mode-initializer"')
    expect(markup).toContain('data-testid="custom-theme-applier"')
    expect(markup).toContain('data-testid="mobile-system-chrome-sync"')
    expect(markup).not.toContain("page content")
  })
})
