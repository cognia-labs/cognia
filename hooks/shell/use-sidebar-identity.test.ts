/**
 * @jest-environment jsdom
 */

import { act, renderHook, waitFor } from "@testing-library/react"

// The open profile database, switched the way `activateAccountDatabase` does
// it: the name first, then the listeners, synchronously.
let mockDatabase = "cognia-account-local_acct_a-encrypted-v1"
const mockDatabaseListeners = new Set<(next: string, prev: string) => void>()
jest.mock("@/lib/db/schema", () => ({
  activeDatabaseName: () => mockDatabase,
  onActiveDatabaseChange: (listener: (next: string, prev: string) => void) => {
    mockDatabaseListeners.add(listener)
    return () => mockDatabaseListeners.delete(listener)
  },
  getDb: () => {
    throw new Error("no account database in this test")
  },
}))
// The scope channel, as `lib/accounts/active-account-id.ts` runs it.
const mockScopeListeners = new Set<() => void>()
jest.mock("@/lib/accounts/active-account-id", () => ({
  getActiveAccountId: () =>
    mockDatabase.replace("cognia-account-", "").replace("-encrypted-v1", ""),
  notifyAccountScopeChanged: () => {
    for (const listener of [...mockScopeListeners]) listener()
  },
  subscribeAccountScopeChanged: (listener: () => void) => {
    mockScopeListeners.add(listener)
    return () => mockScopeListeners.delete(listener)
  },
}))

function switchDatabase(name: string): void {
  const previous = mockDatabase
  mockDatabase = name
  for (const listener of [...mockDatabaseListeners]) listener(name, previous)
}

const readCloudSessionState = jest.fn()
jest.mock("@/lib/identity/cloud-session", () => ({
  ...jest.requireActual("@/lib/identity/cloud-session"),
  readCloudSessionState: (...args: unknown[]) => readCloudSessionState(...args),
}))

const discoverDeployment = jest.fn()
jest.mock("@/lib/identity/deployment-discovery", () => ({
  ...jest.requireActual("@/lib/identity/deployment-discovery"),
  discoverDeployment: (...args: unknown[]) => discoverDeployment(...args),
}))

const refresh = jest.fn(async () => {})
let snapshots: Array<{ meters: Array<{ usedPct: number | null }> }> = []
jest.mock("@/lib/subscription/limits/hooks", () => ({
  useAllConfiguredLimits: () => ({ snapshots, refreshing: false, refresh }),
}))

jest.mock("@cognia/logging", () => {
  const stub = {
    trace: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    fatal: jest.fn(),
    child: function () {
      return this
    },
    withContext: function () {
      return this
    },
  }
  return { loggers: new Proxy({}, { get: () => stub }), createLogger: () => stub }
})

import { notifyAccountScopeChanged } from "@/lib/accounts/active-account-id"
import { saveDeploymentSource } from "@/lib/identity/deployment-source"
import { useSidebarIdentity } from "./use-sidebar-identity"

beforeEach(() => {
  mockDatabase = "cognia-account-local_acct_a-encrypted-v1"
  localStorage.clear()
  readCloudSessionState.mockReset()
  discoverDeployment.mockReset()
  refresh.mockClear()
  snapshots = []
  readCloudSessionState.mockResolvedValue({ status: "signed-out" })
})

describe("useSidebarIdentity", () => {
  it("reads the binding on mount, and leaves the usage aggregate until the menu opens", async () => {
    // The card's resting row renders the standing, so that read cannot wait for
    // an open. The usage number is only ever on screen inside the menu.
    renderHook(() => useSidebarIdentity(false))
    await waitFor(() => expect(readCloudSessionState).toHaveBeenCalledTimes(1))
    expect(refresh).not.toHaveBeenCalled()
  })

  it("a profile with no cloud binding stands on this device", async () => {
    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useSidebarIdentity(active),
      { initialProps: { active: false } }
    )
    await waitFor(() => expect(readCloudSessionState).toHaveBeenCalledTimes(1))
    rerender({ active: true })
    expect(result.current.standing).toBe("local")
    expect(result.current.displayName).toBeNull()
    expect(result.current.needsReauth).toBe(false)
  })

  it("an offline session is still bound, and asks for no sign-in", async () => {
    readCloudSessionState.mockResolvedValue({
      status: "offline",
      sessionMetadata: { issuer: "i", clientId: "c", resource: "r", scopes: [] },
    })
    const { result } = renderHook(() => useSidebarIdentity(true))
    await waitFor(() => expect(result.current.standing).toBe("cloud"))
    // Patience, not a trip to Settings: the account is fine, the network is not.
    expect(result.current.needsReauth).toBe(false)
  })

  it("keeps an organization standing across a lapsed session, and asks to sign in", async () => {
    readCloudSessionState.mockResolvedValue({
      status: "reauth-required",
      reason: "expired",
      sessionMetadata: {
        issuer: "i",
        clientId: "c",
        resource: "r",
        scopes: [],
        organizationId: "logto_org_7",
      },
    })
    const { result } = renderHook(() => useSidebarIdentity(true))
    await waitFor(() => expect(result.current.standing).toBe("org"))
    expect(result.current.needsReauth).toBe(true)
  })

  it("falls back to local when a lapsed session left no metadata to name", async () => {
    readCloudSessionState.mockResolvedValue({
      status: "reauth-required",
      reason: "binding-missing",
      sessionMetadata: null,
    })
    const { result } = renderHook(() => useSidebarIdentity(true))
    await waitFor(() => expect(result.current.needsReauth).toBe(true))
    expect(result.current.standing).toBe("local")
  })

  it("a bound profile carries the cloud name and address", async () => {
    readCloudSessionState.mockResolvedValue({
      status: "active",
      session: {},
      identity: { userId: "usr_1", logtoSubject: "s", displayName: "Ada", email: "ada@x.dev" },
    })
    const { result } = renderHook(() => useSidebarIdentity(true))
    await waitFor(() => expect(result.current.displayName).toBe("Ada"))
    expect(result.current.email).toBe("ada@x.dev")
    expect(result.current.standing).toBe("cloud")
  })

  it("an organization-scoped session is its own standing", async () => {
    readCloudSessionState.mockResolvedValue({
      status: "active",
      session: {},
      identity: { userId: "usr_1", logtoSubject: "s", displayName: "Ada", orgId: "org_7" },
    })
    const { result } = renderHook(() => useSidebarIdentity(true))
    await waitFor(() => expect(result.current.standing).toBe("org"))
  })

  it("takes the worst meter across every account, rounded and clamped", async () => {
    snapshots = [{ meters: [{ usedPct: 12 }, { usedPct: null }] }, { meters: [{ usedPct: 44.6 }] }]
    const { result } = renderHook(() => useSidebarIdentity(true))
    await waitFor(() => expect(refresh).toHaveBeenCalled())
    expect(result.current.usagePercent).toBe(45)
  })

  it("reports no usage at all when nothing on the install is measured", async () => {
    snapshots = [{ meters: [{ usedPct: null }] }]
    const { result } = renderHook(() => useSidebarIdentity(true))
    await waitFor(() => expect(refresh).toHaveBeenCalled())
    expect(result.current.usagePercent).toBeNull()
  })

  it("a binding that cannot be read leaves the local reading standing", async () => {
    readCloudSessionState.mockRejectedValue(new Error("keyring locked"))
    const { result } = renderHook(() => useSidebarIdentity(true))
    await waitFor(() => expect(readCloudSessionState).toHaveBeenCalled())
    expect(result.current.standing).toBe("local")
    expect(result.current.displayName).toBeNull()
  })

  it("re-reads on each open, so a sign-in from Settings lands", async () => {
    const { rerender } = renderHook(
      ({ active }: { active: boolean }) => useSidebarIdentity(active),
      {
        initialProps: { active: true },
      }
    )
    await waitFor(() => expect(readCloudSessionState).toHaveBeenCalledTimes(1))
    rerender({ active: false })
    rerender({ active: true })
    await waitFor(() => expect(readCloudSessionState).toHaveBeenCalledTimes(2))
  })

  it("does not report an old organization session as active after switching to another deployment", async () => {
    saveDeploymentSource("local_acct_a", { baseUrl: "https://b.example" })
    discoverDeployment.mockResolvedValue({
      status: "ready",
      baseUrl: "https://b.example",
      config: { oidc: { issuer: "https://auth-b.example/oidc", webClientId: "w", audience: "a" } },
      social: [],
      collaborationServiceUrl: "https://collab-b.example",
      registrationPolicy: null,
      webOrigin: null,
    })
    readCloudSessionState.mockResolvedValue({
      status: "active",
      session: { issuer: "https://auth-a.example/oidc", resource: "a" },
      identity: { userId: "usr_1", logtoSubject: "s", displayName: "Ada", orgId: "org_a" },
    })
    const { result } = renderHook(() => useSidebarIdentity(true))
    await waitFor(() => expect(result.current.needsReauth).toBe(true))
    expect(result.current.standing).toBe("local")
  })

  it("reads the binding of the profile open at request time", async () => {
    renderHook(() => useSidebarIdentity(false))
    await waitFor(() =>
      expect(readCloudSessionState).toHaveBeenCalledWith({ localAccountId: "local_acct_a" })
    )
  })

  it("re-reads when a sign-in or sign-out publishes a scope change, menu closed or not", async () => {
    const { result } = renderHook(() => useSidebarIdentity(false))
    await waitFor(() => expect(readCloudSessionState).toHaveBeenCalledTimes(1))
    readCloudSessionState.mockResolvedValue({
      status: "active",
      session: {},
      identity: { userId: "usr_1", logtoSubject: "s", displayName: "Ada" },
    })
    act(() => notifyAccountScopeChanged())
    await waitFor(() => expect(result.current.displayName).toBe("Ada"))
  })

  it("never shows the previous profile's name, address or organization after a switch", async () => {
    readCloudSessionState.mockResolvedValue({
      status: "active",
      session: {},
      identity: {
        userId: "usr_a",
        logtoSubject: "a",
        displayName: "Alpha",
        email: "alpha@x.dev",
        orgId: "org_a",
      },
    })
    const { result } = renderHook(() => useSidebarIdentity(false))
    await waitFor(() => expect(result.current.displayName).toBe("Alpha"))
    expect(result.current.standing).toBe("org")

    let resolveBeta: (value: unknown) => void = () => {}
    readCloudSessionState.mockReturnValue(new Promise((resolve) => (resolveBeta = resolve)))
    act(() => switchDatabase("cognia-account-acct_beta-encrypted-v1"))
    // From the switch until Beta's binding is read: Beta's local standing.
    expect(result.current.displayName).toBeNull()
    expect(result.current.email).toBeNull()
    expect(result.current.standing).toBe("local")
    expect(readCloudSessionState).toHaveBeenLastCalledWith({ localAccountId: "acct_beta" })

    await act(async () => {
      resolveBeta({
        status: "active",
        session: {},
        identity: { userId: "usr_b", logtoSubject: "b", displayName: "Beta" },
      })
    })
    await waitFor(() => expect(result.current.displayName).toBe("Beta"))
    expect(result.current.standing).toBe("cloud")
  })

  it("drops an answer that arrives after its profile's database was closed", async () => {
    let resolveAlpha: (value: unknown) => void = () => {}
    readCloudSessionState.mockReturnValueOnce(new Promise((resolve) => (resolveAlpha = resolve)))
    const { result } = renderHook(() => useSidebarIdentity(false))
    await waitFor(() => expect(readCloudSessionState).toHaveBeenCalledTimes(1))
    readCloudSessionState.mockResolvedValue({ status: "signed-out" })
    act(() => switchDatabase("cognia-account-acct_beta-encrypted-v1"))
    await waitFor(() => expect(readCloudSessionState).toHaveBeenCalledTimes(2))

    await act(async () => {
      resolveAlpha({
        status: "active",
        session: {},
        identity: { userId: "usr_a", logtoSubject: "a", displayName: "Alpha", orgId: "org_a" },
      })
    })
    expect(result.current.displayName).toBeNull()
    expect(result.current.standing).toBe("local")
  })
})
