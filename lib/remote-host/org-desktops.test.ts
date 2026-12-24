const withManagementChannel = jest.fn()
jest.mock("@/lib/remote-host/management-channel", () => ({
  withManagementChannel: (...args: unknown[]) => withManagementChannel(...args),
}))

import {
  acceptDesktop,
  changeOrgDesktops,
  deleteMyDisk,
  deleteSealedDisk,
  endDesktop,
  listMyDesktops,
  offerDesktop,
  orgDesktopOpener,
  orgDesktopRefusal,
  orgDesktops,
  orgDesktopTarget,
  parseDomains,
  pauseDesktopFor,
  runningMs,
  type OrgDesktopUsage,
} from "./org-desktops"

const transportCall = jest.fn()
const desktop = { id: "alloc_1", generation: 3 }
const remote = { kind: "remote", hostRef: "companion:org" } as const
const open = {
  targetId: orgDesktopTarget("alloc_1"),
  bindingId: "native",
  mode: "view",
} as const

beforeEach(() => {
  jest.resetAllMocks()
  withManagementChannel.mockImplementation((_ref, work) =>
    work({ transport: { call: transportCall } })
  )
})

describe("a member's calls", () => {
  it("lists the desktops that are not over", async () => {
    transportCall.mockResolvedValue({
      scope: "member",
      desktops: [
        { id: "alloc_1", state: "paused" },
        { id: "alloc_0", state: "settled" },
      ],
    })
    const mine = await listMyDesktops("companion:org")
    expect(mine.desktops.map((row) => row.id)).toEqual(["alloc_1"])
    // An older Host says nothing about the disk.
    expect(mine.disk).toBeNull()
    expect(withManagementChannel).toHaveBeenCalledWith(
      "companion:org",
      expect.any(Function),
      undefined
    )
  })

  it.each([[[]], [null], [{ scope: "owner", desktops: [] }]])(
    "does not take %j for an organization's desktops",
    async (answer) => {
      transportCall.mockResolvedValue(answer)
      const error = await listMyDesktops("h").catch((cause: unknown) => cause)
      expect(orgDesktopRefusal(error)).toBe("notOffered")
    }
  )

  it("does not guess what a state it does not know means", async () => {
    transportCall.mockResolvedValue({
      scope: "member",
      desktops: [{ id: "alloc_1", state: "hibernating" }],
    })
    const error = await listMyDesktops("h").catch((cause: unknown) => cause)
    expect(orgDesktopRefusal(error)).toBe("outdated")
  })

  it("reads the disk that is kept and names exactly that one to delete it", async () => {
    const disk = { generation: 2, deleting: false }
    transportCall.mockResolvedValueOnce({ scope: "member", desktops: [], disk })
    expect(await listMyDesktops("h")).toEqual({ desktops: [], disk })
    transportCall.mockResolvedValueOnce({ deleted: false })
    expect(await deleteMyDisk("h", disk)).toBe(false)
    expect(transportCall).toHaveBeenLastCalledWith("managed_desktop_disk_delete", { generation: 2 })
  })

  it("asks this Host itself for an offer and spends consent once", async () => {
    transportCall.mockResolvedValueOnce({ id: "q1", providerConfigId: "organization-host" })
    const offer = await offerDesktop("h", 1800)
    transportCall.mockResolvedValueOnce({ id: "consent_1" }).mockResolvedValueOnce({})
    await acceptDesktop("h", offer)
    expect(transportCall.mock.calls).toEqual([
      ["managed_desktop_quote", { providerConfigId: "organization-host", lifetimeSeconds: 1800 }],
      [
        "managed_desktop_authorize",
        { providerConfigId: "organization-host", quoteId: "q1", action: "create" },
      ],
      [
        "managed_desktop_create",
        {
          providerConfigId: "organization-host",
          quoteId: "q1",
          authorizationId: "consent_1",
          idempotencyKey: "consent_1",
        },
      ],
    ])
  })

  it("creates nothing without recorded consent", async () => {
    transportCall.mockRejectedValue(new Error("member_desktop_offer_expired"))
    await expect(
      acceptDesktop("h", { id: "q1", providerConfigId: "organization-host" })
    ).rejects.toThrow()
    expect(transportCall).toHaveBeenCalledTimes(1)
  })
})

describe("an administrator's calls", () => {
  it("names the exact desktop and carries no admin lease", async () => {
    transportCall.mockResolvedValue({ desktops: [] })
    await orgDesktops("h")
    await changeOrgDesktops("h", { allowedDomains: { revision: 4, domains: ["example.com"] } })
    await pauseDesktopFor("h", desktop)
    await endDesktop("h", desktop)
    await deleteSealedDisk("h", { ownerId: "usr_ada", generation: 1 })
    expect(transportCall.mock.calls).toEqual([
      ["managed_desktop_org_get", {}],
      ["managed_desktop_org_set", { allowedDomains: { revision: 4, domains: ["example.com"] } }],
      ["managed_desktop_org_pause", { desktopId: "alloc_1", generation: 3 }],
      ["managed_desktop_delete", { desktopId: "alloc_1", generation: 3 }],
      ["managed_desktop_org_disk_delete", { ownerId: "usr_ada", generation: 1 }],
    ])
  })
})

describe("opening the screen", () => {
  it("wakes a paused desktop only when the member asked", async () => {
    const refused = jest.fn()
    const opener = orgDesktopOpener(desktop, refused)
    transportCall.mockResolvedValueOnce({ sessionId: "s1" })
    await expect(opener(remote, open)).resolves.toEqual({ sessionId: "s1" })
    expect(transportCall).toHaveBeenCalledWith("remote_desktop_session_open", {
      ...open,
      takeover: false,
    })

    // The Host paused it; the viewer tries again by itself.
    transportCall.mockClear()
    transportCall.mockResolvedValueOnce({ state: "paused" })
    await expect(opener(remote, open)).rejects.toThrow("member_desktop_not_running")
    expect(transportCall.mock.calls.map(([name]) => name)).toEqual(["managed_desktop_health"])
    expect(orgDesktopRefusal(refused.mock.calls[0]![0])).toBe("notRunning")
    expect(refused.mock.calls[0]![1]).toBe("view")
  })

  it("still wakes it when the first try did not get through", async () => {
    const opener = orgDesktopOpener(desktop, jest.fn())
    transportCall.mockRejectedValueOnce(new Error("socket closed"))
    await expect(opener(remote, open)).rejects.toThrow("socket closed")
    transportCall.mockResolvedValueOnce({ sessionId: "s1" })
    await opener(remote, open)
    expect(transportCall.mock.calls.map(([name]) => name)).toEqual([
      "remote_desktop_session_open",
      "remote_desktop_session_open",
    ])
  })

  it("comes back after an interruption while the desktop runs", async () => {
    const opener = orgDesktopOpener(desktop, jest.fn())
    transportCall.mockResolvedValue({ state: "active", sessionId: "s2" })
    await opener(remote, open)
    await opener(remote, { ...open, mode: "control" })
    expect(transportCall).toHaveBeenLastCalledWith(
      "remote_desktop_session_open",
      expect.objectContaining({ mode: "control", takeover: false })
    )
  })

  it("has nothing to open on this computer's own Host", async () => {
    await expect(orgDesktopOpener(desktop, jest.fn())({ kind: "local" }, open)).rejects.toThrow()
    expect(transportCall).not.toHaveBeenCalled()
  })
})

describe("orgDesktopRefusal", () => {
  it.each([
    [{ code: "unknown_command", message: "?" }, "notOffered"],
    [new Error("member_desktop_host_full: try later"), "hostFull"],
    ["desktop_domains_changed", "domainsChanged"],
    [{ code: "command_failed", message: "member_desktop_cap_reached" }, "onePerMember"],
    [new Error("member_desktop_disk_retained"), "diskRetained"],
    [new Error("socket closed"), null],
    [undefined, null],
  ])("reads %p as %p", (error, expected) => {
    expect(orgDesktopRefusal(error)).toBe(expected)
  })
})

it("reads domains however they are separated", () => {
  expect(parseDomains(" Example.com\n*.docs.example.com, example.com\n\n")).toEqual([
    "example.com",
    "*.docs.example.com",
  ])
  expect(parseDomains("  ")).toEqual([])
})

it("counts the time in use without the pauses", () => {
  const usage: OrgDesktopUsage = {
    pausesAtMs: null,
    stopsAtMs: null,
    startedAtMs: 1_000,
    pausedAtMs: null,
    pausedMs: 2_000,
    cpuMillis: 2000,
    memoryMib: 4096,
  }
  expect(runningMs(usage, 10_000)).toBe(7_000)
  expect(runningMs({ ...usage, pausedAtMs: 6_000 }, 10_000)).toBe(3_000)
  expect(runningMs({ ...usage, startedAtMs: null }, 10_000)).toBe(0)
})
