import { render } from "@testing-library/react"

import type { DeviceRow } from "@/lib/devices/types"
import type {
  MyOrgDesktops,
  OrgDesktop,
  OrgDesktopDisk,
  OrgDesktopOffer,
  OrgDesktopOverview,
  OrgDesktopUsage,
} from "@/lib/remote-host/org-desktops"

import { OrgDesktopsSection, type OrgDesktopsSectionDeps } from "./org-desktops-section"

/** A Host with one desktop, for the suites beside this file. */
export const MINUTE = 60_000
const row = { ref: "host:org", kind: "remote-host", hostId: "org", label: "Rig" } as DeviceRow

export const usage = (over: Partial<OrgDesktopUsage> = {}): OrgDesktopUsage => ({
  pausesAtMs: Date.now() + 9 * MINUTE,
  stopsAtMs: Date.now() + 39 * MINUTE,
  startedAtMs: Date.now() - 7 * MINUTE - 5_000,
  pausedAtMs: null,
  pausedMs: 0,
  cpuMillis: 2000,
  memoryMib: 4096,
  ...over,
})
export const mine = (over: Partial<OrgDesktop> = {}): OrgDesktop => ({
  id: "alloc_1",
  generation: 1,
  state: "active",
  deadlineMs: Date.now() + 50 * MINUTE,
  persistenceMode: "encrypted_member_volume",
  usage: usage(),
  ...over,
})
export const offer = (over: Partial<OrgDesktopOffer> = {}): OrgDesktopOffer => ({
  id: "q1",
  providerConfigId: "organization-host",
  currency: "USD",
  maximumCostCents: 0,
  expiresAt: Date.now() + 5 * MINUTE,
  lifetimeSeconds: 3600,
  idleTimeoutSeconds: 600,
  persistenceMode: "encrypted_member_volume",
  ...over,
})
export const overview = (over: Partial<OrgDesktopOverview> = {}): OrgDesktopOverview => ({
  limit: 2,
  desktopCpuMillis: 2000,
  desktopMemoryMib: 4096,
  capacity: {
    cpuMillis: { limit: 8000, held: 2000 },
    memoryMib: { limit: null, held: 4096 },
    waiting: 0,
  },
  isolation: "gvisor",
  requiredIsolation: "gvisor",
  allowedDomains: { revision: 3, domains: ["example.com"] },
  desktops: [
    {
      id: "alloc_9",
      generation: 2,
      ownerId: "usr_ada",
      state: "active",
      deadlineMs: Date.now() + 30 * MINUTE,
      usage: usage(),
    },
  ],
  ...over,
})
/** What `listMyDesktops` answers. */
export const list = (desktops: OrgDesktop[], disk: OrgDesktopDisk | null = null) =>
  jest.fn(async (): Promise<MyOrgDesktops> => ({ desktops, disk }))
export const refuse = (code: string) => jest.fn(async () => Promise.reject(new Error(code)))

export function show(over: OrgDesktopsSectionDeps = {}) {
  const deps = {
    list: list([mine()]),
    overview: refuse("managed_desktop_forbidden"),
    usage: jest.fn(async () => ({ month: "", defaultMonthlyTokens: null, members: [] })),
    ...over,
  } as OrgDesktopsSectionDeps
  render(<OrgDesktopsSection row={row} deps={deps} />)
  return deps
}
