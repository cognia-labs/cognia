/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"

const mockAccounts = {
  rows: [] as unknown[],
  providers: [] as unknown[],
  failed: [] as string[],
  loading: false,
  retry: jest.fn(),
}
const mockViews = {
  serviceViews: [] as unknown[],
  orphans: [] as unknown[],
  loading: false,
  error: null as unknown,
}
const mockApis = { apis: [] as unknown[], offers: [] as unknown[], loading: false }
const mockSites = { websites: [] as unknown[], kept: [] as unknown[], loading: false }
const mockUseViews = jest.fn((..._args: unknown[]) => mockViews)
const mockReach = { available: false }
const mockProfile = { local: "browser", gateway: "browser" }
jest.mock("@/hooks/external-services/use-auth-connections", () => ({
  useAuthConnections: () => mockAccounts,
}))
jest.mock("@/hooks/external-services/use-service-views", () => ({
  useServiceViews: (...args: unknown[]) => mockUseViews(...args),
}))
jest.mock("@/hooks/external-services/use-openapi-services", () => ({
  useOpenApiServices: () => mockApis,
}))
jest.mock("@/hooks/external-services/use-websites", () => ({ useWebsites: () => mockSites }))
jest.mock("@/hooks/platform/use-surface-reach", () => ({ useSurfaceReach: () => mockReach }))
jest.mock("@/hooks/plugins/use-external-service-runtime-profile", () => ({
  useExternalServiceRuntimeProfile: () => mockProfile,
}))

import en from "@/i18n/messages/en/settings/externalServices.json"
import type { ServiceProviderView, ServiceView } from "@/lib/external-services/service-view"
import {
  leadingProvider,
  serviceProviderStatusKey,
  serviceProviderTone,
  useServiceEntries,
} from "./use-service-entries"

const wrapper = ({ children }: { children: ReactNode }) => (
  <NextIntlClientProvider
    locale="en"
    messages={{ settings: { externalServices: en } }}
    onError={(error) => {
      throw error
    }}
  >
    {children}
  </NextIntlClientProvider>
)
const provider = (overrides: Partial<ServiceProviderView> = {}): ServiceProviderView => ({
  providerId: "desktop",
  kind: "mcp",
  availability: "supported",
  surfaces: ["chat"],
  priority: 1,
  connection: null,
  state: "not-connected",
  action: { kind: "none" },
  ...overrides,
})
const service = (serviceId: string, providers: ServiceProviderView[], pluginId = "figma") =>
  ({
    key: `${pluginId}:${serviceId}`,
    pluginId,
    serviceId,
    label: serviceId,
    skillIds: [],
    providers,
  }) as unknown as ServiceView

beforeEach(() => {
  Object.assign(mockAccounts, { rows: [], failed: [], loading: false })
  Object.assign(mockViews, { serviceViews: [], orphans: [], loading: false, error: null })
  Object.assign(mockApis, { apis: [], offers: [], loading: false })
  Object.assign(mockSites, { websites: [], kept: [], loading: false })
  mockReach.available = false
  mockProfile.gateway = "browser"
})

it("puts every kind of connection into one list, in the order of the groups", () => {
  mockAccounts.rows = [
    {
      providerLabel: "Google",
      connection: {
        id: "a1",
        accountLabel: "me@test",
        tenantLabel: "Team",
        status: "needs-reauth",
      },
    },
  ]
  mockViews.serviceViews = [
    service("figma", [
      provider({ state: "connected" }),
      provider({ providerId: "remote", kind: "integration" }),
    ]),
    service("openapi:1", [provider({ kind: "openapi" })], "user"),
  ]
  mockViews.orphans = [
    {
      id: "o1",
      serviceId: "old",
      status: "suspended",
      providerRef: { kind: "mcp", serverId: "gone" },
    },
    { id: "o2", serviceId: "site", status: "connected", providerRef: { kind: "browser" } },
    { id: "o3", serviceId: "api", status: "connected", providerRef: { kind: "openapi" } },
  ]
  mockApis.apis = [
    {
      state: "needs-auth",
      service: {
        connection: { id: "c1" },
        row: { label: "Notes", approvedOrigins: ["https://api.test", "https://eu.api.test:8443"] },
      },
    },
  ]
  mockApis.offers = [
    {
      pluginId: "acme",
      serviceId: "tickets",
      providerId: "rest",
      pluginName: "Acme",
      definition: { label: "Acme Tickets" },
    },
  ]
  mockSites.websites = [
    {
      state: "ready",
      site: {
        id: "s1",
        accountLabel: "Shop",
        serviceId: "website:s1",
        providerRef: { allowedDomains: ["shop.test", "pay.test"] },
      },
    },
  ]
  mockSites.kept = [{ id: "p1" }, { id: "p2" }]
  const { result } = renderHook(() => useServiceEntries(), { wrapper })
  expect(
    result.current.entries.map(({ id, group, name, detail, tone, status }) => [
      id,
      group,
      name,
      detail,
      tone,
      status,
    ])
  ).toEqual([
    ["account:a1", "accounts", "me@test", "Google · Team", "attention", "Sign in again"],
    ["service:figma:figma", "services", "figma", "MCP server · Integration", "ready", "Connected"],
    ["api:c1", "apis", "Notes", "api.test, eu.api.test:8443", "attention", "Sign-in needed"],
    ["offer:acme tickets rest", "apis", "Acme Tickets", "Offered by Acme", "idle", "Not set up"],
    ["website:s1", "websites", "Shop", "shop.test, pay.test", "ready", "Ready"],
    ["kept", "websites", "Kept browser data", "2 websites", "idle", ""],
    ["orphan:o1", "others", "old", "MCP server", "idle", "Paused"],
  ])
})

it("lets the method that works best speak for a service", () => {
  const blocked = provider({
    providerId: "remote",
    state: "blocked",
    availability: "vendor-pending",
    action: { kind: "blocked-upstream" },
  })
  const review = provider({ state: "pending", action: { kind: "review", serverId: "s" } })
  const connected = provider({ providerId: "rest", state: "connected" })
  expect(leadingProvider(service("x", [blocked, review, connected]))).toBe(connected)
  expect(leadingProvider(service("x", [blocked, review]))).toBe(review)
  // A method the vendor has not admitted says least about the service.
  const idle = provider()
  expect(leadingProvider(service("x", [blocked, idle]))).toBe(idle)
  expect(leadingProvider(service("x", [blocked]))).toBe(blocked)
  expect(leadingProvider(service("x", []))).toBeUndefined()
  expect(serviceProviderStatusKey(blocked)).toBe("availability.vendor-pending")
  expect(serviceProviderTone(blocked)).toBe("idle")
})

it("tells a server that waits for a review from one that was only never tested", () => {
  const pending = { state: "pending", action: { kind: "manage", serverId: "s" } } as const
  const untested = provider({ ...pending, mcp: { gateway: "local", state: "untested" } })
  const missing = provider({ ...pending, mcp: { gateway: "local", state: "missing" } })
  expect(serviceProviderStatusKey(untested)).toBe("services.check.untested")
  expect(serviceProviderStatusKey(missing)).toBe("status.pending")
  expect(serviceProviderStatusKey(provider())).toBe("services.state.not-connected")
  expect(serviceProviderTone(provider({ state: "needs-auth" }))).toBe("attention")
  expect(serviceProviderTone(provider({ state: "degraded" }))).toBe("attention")
})

it("waits for every source, and passes on what could not be read", () => {
  mockSites.loading = true
  mockAccounts.failed = ["google"]
  mockViews.error = new Error("database is closed")
  const { result, rerender } = renderHook(() => useServiceEntries(), { wrapper })
  expect(result.current).toMatchObject({
    loading: true,
    failed: ["google"],
    error: mockViews.error,
  })
  mockSites.loading = false
  rerender()
  expect(result.current.loading).toBe(false)
})

it("asks for the MCP gateway this device can reach", () => {
  const { rerender } = renderHook(() => useServiceEntries(), { wrapper })
  expect(mockUseViews).toHaveBeenLastCalledWith(true, "missing")
  mockProfile.gateway = "tauri"
  rerender()
  expect(mockUseViews).toHaveBeenLastCalledWith(true, "paired")
  mockReach.available = true
  rerender()
  expect(mockUseViews).toHaveBeenLastCalledWith(true, "local")
})
