import type {
  SandboxCapacityResources,
  SandboxCapacityView,
  SandboxProviderView,
} from "@/types/sandbox/remote-sandboxes"

import { chooseSandboxTarget, startFitsNow, type SandboxStartDemand } from "./sandbox-target"

const NONE: SandboxCapacityResources = {
  cpuMillis: 0,
  memoryMib: 0,
  ephemeralStorageMib: 0,
  volumeMib: 0,
  instances: 0,
}

/** A ledger of 4 cores and 8 GiB keeping 1 core and 2 GiB for a person. */
function ledger(
  held: Partial<SandboxCapacityResources>,
  overrides: Partial<SandboxCapacityView> = {}
): SandboxCapacityView {
  return {
    budget: {
      cpuMillis: 4000,
      memoryMib: 8192,
      ephemeralStorageMib: null,
      volumeMib: null,
      instances: null,
    },
    held: { ...NONE, ...held },
    reserved: { ...NONE, cpuMillis: 1000, memoryMib: 2048 },
    waitingPerson: 0,
    waitingDerived: 0,
    ...overrides,
  }
}

function demand(origin: SandboxStartDemand["origin"]): SandboxStartDemand {
  return {
    resources: {
      ...NONE,
      cpuMillis: 1000,
      memoryMib: 2048,
      ephemeralStorageMib: 4096,
      instances: 1,
    },
    origin,
  }
}

function provider(id: string, overrides: Partial<SandboxProviderView> = {}): SandboxProviderView {
  return {
    id,
    driver: id === "local" ? "docker" : "e2b",
    remote: id !== "local",
    isDefault: false,
    reachable: true,
    availableTiers: ["container"],
    ...overrides,
  }
}

describe("chooseSandboxTarget", () => {
  it("places on the only driver of a Host that lists no providers", () => {
    expect(chooseSandboxTarget({ target: undefined, providers: [], minimum: "vm" })).toEqual({
      kind: "local",
      reason: "only-driver",
    })
    expect(
      chooseSandboxTarget({ target: { kind: "local" }, providers: [], minimum: "container" })
    ).toEqual({ kind: "local", reason: "only-driver" })
    expect(
      chooseSandboxTarget({
        target: { kind: "provider", providerId: "cloud" },
        providers: [],
        minimum: "container",
      })
    ).toEqual({
      kind: "unavailable",
      code: "sandbox_provider_unknown",
      detail: { providerId: "cloud" },
    })
  })

  it("auto prefers a local driver that attests the tier, else the default remote", () => {
    const providers = [
      provider("local"),
      provider("cloud", { isDefault: true, availableTiers: ["vm"] }),
    ]
    expect(chooseSandboxTarget({ target: undefined, providers, minimum: "container" })).toEqual({
      kind: "local",
      reason: "attests-tier",
    })
    expect(chooseSandboxTarget({ target: { kind: "auto" }, providers, minimum: "gvisor" })).toEqual(
      { kind: "remote", providerId: "cloud", reason: "default-provider" }
    )
  })

  it("auto is unavailable when nothing reachable attests the tier", () => {
    const providers = [
      provider("local", { reachable: false }),
      provider("cloud", { isDefault: true, reachable: false, availableTiers: [] }),
      provider("other", { availableTiers: ["vm"] }),
    ]
    expect(chooseSandboxTarget({ target: undefined, providers, minimum: "container" })).toEqual({
      kind: "unavailable",
      code: "sandbox_provider_unavailable",
      detail: { tier: "container" },
    })
  })

  it("a named provider is that provider or a refusal, never another", () => {
    const providers = [provider("local"), provider("cloud", { isDefault: true })]
    expect(
      chooseSandboxTarget({
        target: { kind: "provider", providerId: "cloud" },
        providers,
        minimum: "vm",
      })
    ).toEqual({ kind: "remote", providerId: "cloud", reason: "requested" })
    expect(
      chooseSandboxTarget({
        target: { kind: "provider", providerId: "gone" },
        providers,
        minimum: "container",
      })
    ).toMatchObject({ kind: "unavailable", code: "sandbox_provider_unknown" })
  })

  it("work that runs only locally never lands on a remote provider", () => {
    const providers = [
      provider("local"),
      provider("cloud", { isDefault: true, availableTiers: ["vm"] }),
    ]
    // auto keeps it local when the local driver attests the tier...
    expect(
      chooseSandboxTarget({ target: undefined, providers, minimum: "container", localOnly: true })
    ).toEqual({ kind: "local", reason: "attests-tier" })
    // ...and refuses instead of falling to the default remote provider.
    expect(
      chooseSandboxTarget({ target: undefined, providers, minimum: "gvisor", localOnly: true })
    ).toEqual({
      kind: "unavailable",
      code: "sandbox_task_shell_remote_unsupported",
      detail: { reason: "local_tier", tier: "gvisor" },
    })
    // A target naming a remote provider is refused, not sent there.
    expect(
      chooseSandboxTarget({
        target: { kind: "provider", providerId: "cloud" },
        providers,
        minimum: "vm",
        localOnly: true,
      })
    ).toEqual({
      kind: "unavailable",
      code: "sandbox_task_shell_remote_unsupported",
      detail: { reason: "remote_target", providerId: "cloud" },
    })
    // An unknown provider is still that answer.
    expect(
      chooseSandboxTarget({
        target: { kind: "provider", providerId: "gone" },
        providers,
        minimum: "container",
        localOnly: true,
      })
    ).toMatchObject({ kind: "unavailable", code: "sandbox_provider_unknown" })
  })

  it("local is refused on a remote-only Host", () => {
    expect(
      chooseSandboxTarget({
        target: { kind: "local" },
        providers: [provider("cloud", { isDefault: true })],
        minimum: "container",
      })
    ).toEqual({
      kind: "unavailable",
      code: "sandbox_provider_unknown",
      detail: { providerId: "local" },
    })
  })

  describe("auto with each member's ledger (ADR-0269 C7)", () => {
    const both = (
      local: SandboxCapacityView | undefined,
      cloud: SandboxCapacityView | undefined
    ) => [
      provider("local", local ? { capacity: local } : {}),
      provider("cloud", { isDefault: true, ...(cloud ? { capacity: cloud } : {}) }),
    ]
    const empty = ledger({})
    const full = ledger({ cpuMillis: 3500 })

    it("keeps the local driver when both have room", () => {
      expect(
        chooseSandboxTarget({
          target: undefined,
          providers: both(empty, empty),
          minimum: "container",
          demand: demand("derived"),
        })
      ).toEqual({ kind: "local", reason: "attests-tier" })
    })

    it("moves to the default remote when only it has room", () => {
      expect(
        chooseSandboxTarget({
          target: { kind: "auto" },
          providers: both(full, empty),
          minimum: "container",
          demand: demand("derived"),
        })
      ).toEqual({ kind: "remote", providerId: "cloud", reason: "local-full" })
    })

    it("waits on the local driver when neither has room, or the remote's room is unknown", () => {
      for (const cloud of [full, undefined]) {
        expect(
          chooseSandboxTarget({
            target: undefined,
            providers: both(full, cloud),
            minimum: "container",
            demand: demand("derived"),
          })
        ).toEqual({ kind: "local", reason: "attests-tier" })
      }
      // Without a demand, capacity plays no part.
      expect(
        chooseSandboxTarget({
          target: undefined,
          providers: both(full, empty),
          minimum: "container",
        })
      ).toEqual({ kind: "local", reason: "attests-tier" })
    })

    it("never moves an explicit target, or local-only work, for capacity", () => {
      const providers = both(full, empty)
      expect(
        chooseSandboxTarget({
          target: { kind: "local" },
          providers,
          minimum: "container",
          demand: demand("derived"),
        })
      ).toEqual({ kind: "local", reason: "requested" })
      expect(
        chooseSandboxTarget({
          target: { kind: "provider", providerId: "cloud" },
          providers: both(empty, full),
          minimum: "container",
          demand: demand("derived"),
        })
      ).toEqual({ kind: "remote", providerId: "cloud", reason: "requested" })
      expect(
        chooseSandboxTarget({
          target: undefined,
          providers,
          minimum: "container",
          localOnly: true,
          demand: demand("derived"),
        })
      ).toEqual({ kind: "local", reason: "attests-tier" })
    })

    it("a person's start counts the share kept for it as room", () => {
      // 2.5 cores held: a derived start would eat into the person's core.
      const busy = ledger({ cpuMillis: 2500 })
      const providers = both(busy, empty)
      expect(
        chooseSandboxTarget({
          target: undefined,
          providers,
          minimum: "container",
          demand: demand("person"),
        })
      ).toEqual({ kind: "local", reason: "attests-tier" })
      expect(
        chooseSandboxTarget({
          target: undefined,
          providers,
          minimum: "container",
          demand: demand("derived"),
        })
      ).toEqual({ kind: "remote", providerId: "cloud", reason: "local-full" })
    })
  })
})

describe("startFitsNow", () => {
  it("is unknown without a ledger", () => {
    expect(startFitsNow(undefined, demand("person"))).toBeUndefined()
  })

  it("fits within the budget, a derived start within what the person's share leaves", () => {
    expect(startFitsNow(ledger({ cpuMillis: 2000 }), demand("derived"))).toBe(true)
    expect(startFitsNow(ledger({ cpuMillis: 2001 }), demand("derived"))).toBe(false)
    expect(startFitsNow(ledger({ cpuMillis: 3000 }), demand("person"))).toBe(true)
    expect(startFitsNow(ledger({ cpuMillis: 3001 }), demand("person"))).toBe(false)
    expect(startFitsNow(ledger({ memoryMib: 6145 }), demand("person"))).toBe(false)
  })

  it("ignores a dimension the member does not budget", () => {
    // The disk is unbudgeted: holding far more than the start asks blocks nothing.
    expect(startFitsNow(ledger({ ephemeralStorageMib: 1_000_000 }), demand("derived"))).toBe(true)
  })

  it("does not fit behind a waiting start it would queue after", () => {
    expect(startFitsNow(ledger({}, { waitingPerson: 1 }), demand("person"))).toBe(false)
    expect(startFitsNow(ledger({}, { waitingDerived: 1 }), demand("derived"))).toBe(false)
    // Derived waiters do not hold back a person.
    expect(startFitsNow(ledger({}, { waitingDerived: 3 }), demand("person"))).toBe(true)
  })
})
