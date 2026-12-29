import type {
  SandboxCapacityResources,
  SandboxCapacityView,
  SandboxProviderView,
} from "@/types/sandbox/remote-sandboxes"

import {
  chooseSandboxTarget,
  sandboxDrivers,
  startFitsNow,
  type SandboxStartDemand,
} from "./sandbox-target"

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

const AUTO = { kind: "auto" } as const
const CLOUD = { kind: "provider", providerId: "cloud" } as const

describe("sandboxDrivers", () => {
  const status = {
    driver: "docker",
    reachable: false,
    availableTiers: ["container" as const],
  }

  it("is the Host's provider set", () => {
    const providers = [provider("cloud", { isDefault: true })]
    expect(sandboxDrivers({ ...status, providers })).toBe(providers)
  })

  it("is the local driver of a Host that lists none, with what it reports", () => {
    for (const providers of [undefined, []]) {
      expect(sandboxDrivers({ ...status, providers })).toEqual([
        {
          id: "local",
          driver: "docker",
          remote: false,
          isDefault: false,
          reachable: false,
          availableTiers: ["container"],
        },
      ])
    }
  })
})

describe("chooseSandboxTarget", () => {
  it("auto prefers a local driver that attests the tier, else the default remote", () => {
    const drivers = [
      provider("local"),
      provider("cloud", { isDefault: true, availableTiers: ["vm"] }),
    ]
    expect(chooseSandboxTarget({ target: AUTO, drivers, minimum: "container" })).toEqual({
      kind: "local",
      reason: "attests-tier",
    })
    expect(chooseSandboxTarget({ target: AUTO, drivers, minimum: "gvisor" })).toEqual({
      kind: "remote",
      providerId: "cloud",
      reason: "default-provider",
    })
  })

  it("auto says what is wrong with both drivers it may use, and with no other", () => {
    const drivers = [
      provider("local", { reachable: false }),
      provider("cloud", { label: "Cloud", isDefault: true, availableTiers: [] }),
      provider("other", { availableTiers: ["vm"] }),
    ]
    expect(chooseSandboxTarget({ target: AUTO, drivers, minimum: "container" })).toEqual({
      kind: "unavailable",
      code: "sandbox_provider_unavailable",
      detail: {
        reason: "none",
        local: "unreachable",
        remote: "tier",
        provider: "Cloud",
        tier: "container",
      },
    })
    expect(
      chooseSandboxTarget({ target: AUTO, drivers: [provider("other")], minimum: "container" })
    ).toMatchObject({ detail: { local: "missing", remote: "missing", provider: "" } })
  })

  describe("a named place", () => {
    const LOCAL = { kind: "local" } as const
    const choose = (
      target: typeof LOCAL | typeof CLOUD,
      over: Partial<SandboxProviderView>,
      more: { minimum?: "container" | "gvisor" | "vm"; builtImage?: boolean } = {}
    ) =>
      chooseSandboxTarget({
        target,
        drivers: [
          provider("local", target.kind === "local" ? over : {}),
          provider("cloud", { label: "Cloud", isDefault: true, ...(target === CLOUD ? over : {}) }),
        ],
        minimum: "container",
        ...more,
      })

    it("is used when it can run the work", () => {
      expect(choose(LOCAL, {})).toEqual({ kind: "local", reason: "requested" })
      expect(choose(CLOUD, {})).toEqual({
        kind: "remote",
        providerId: "cloud",
        reason: "requested",
      })
    })

    it.each([
      ["does not answer", { reachable: false }, {}, "unreachable", "container"],
      ["lacks the tier", {}, { minimum: "gvisor" as const }, "tier", "gvisor"],
    ])(
      "stops the run when it %s, though the other could run it",
      (_w, over, more, reason, tier) => {
        expect(choose(LOCAL, over, more)).toEqual({
          kind: "unavailable",
          code: "local_container_unavailable",
          detail: { reason, tier },
        })
        expect(choose(CLOUD, over, more)).toEqual({
          kind: "unavailable",
          code: "sandbox_provider_unavailable",
          detail: { reason, tier, providerId: "cloud", provider: "Cloud" },
        })
      }
    )

    it("stops the run when the Host has no such driver", () => {
      expect(
        chooseSandboxTarget({
          target: LOCAL,
          drivers: [provider("cloud", { isDefault: true })],
          minimum: "container",
        })
      ).toEqual({
        kind: "unavailable",
        code: "local_container_unavailable",
        detail: { reason: "missing", tier: "container" },
      })
      for (const localOnly of [false, true]) {
        expect(
          chooseSandboxTarget({
            target: { kind: "provider", providerId: "gone" },
            drivers: [provider("local"), provider("cloud", { isDefault: true })],
            minimum: "container",
            localOnly,
          })
        ).toEqual({
          kind: "unavailable",
          code: "sandbox_provider_unknown",
          detail: { providerId: "gone", provider: "gone" },
        })
      }
    })
  })

  it("keeps an image the Host built on the Host", () => {
    const cloud = provider("cloud", { label: "Cloud", isDefault: true })
    const drivers = [provider("local"), cloud]
    const built = { minimum: "container", builtImage: true } as const
    expect(chooseSandboxTarget({ target: AUTO, drivers, ...built })).toEqual({
      kind: "local",
      reason: "attests-tier",
    })
    expect(chooseSandboxTarget({ target: CLOUD, drivers, ...built })).toEqual({
      kind: "unavailable",
      code: "sandbox_image_not_remote",
      detail: { providerId: "cloud", provider: "Cloud" },
    })
    expect(
      chooseSandboxTarget({
        target: AUTO,
        drivers: [provider("local", { reachable: false }), cloud],
        ...built,
      })
    ).toMatchObject({
      code: "sandbox_provider_unavailable",
      detail: { local: "unreachable", remote: "image" },
    })
  })

  it("work that runs only locally never lands on a remote provider", () => {
    const drivers = [
      provider("local"),
      provider("cloud", { label: "Cloud", isDefault: true, availableTiers: ["vm"] }),
    ]
    // auto keeps it local when the local driver attests the tier...
    expect(
      chooseSandboxTarget({ target: AUTO, drivers, minimum: "container", localOnly: true })
    ).toEqual({ kind: "local", reason: "attests-tier" })
    // ...and refuses instead of falling to the default remote provider.
    expect(
      chooseSandboxTarget({ target: AUTO, drivers, minimum: "gvisor", localOnly: true })
    ).toEqual({
      kind: "unavailable",
      code: "local_container_unavailable",
      detail: { reason: "tier", tier: "gvisor" },
    })
    // A target naming a remote provider is refused, not sent there.
    expect(chooseSandboxTarget({ target: CLOUD, drivers, minimum: "vm", localOnly: true })).toEqual(
      {
        kind: "unavailable",
        code: "sandbox_task_shell_remote_unsupported",
        detail: { providerId: "cloud", provider: "Cloud" },
      }
    )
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
          target: AUTO,
          drivers: both(empty, empty),
          minimum: "container",
          demand: demand("derived"),
        })
      ).toEqual({ kind: "local", reason: "attests-tier" })
    })

    it("moves to the default remote when only it has room", () => {
      expect(
        chooseSandboxTarget({
          target: AUTO,
          drivers: both(full, empty),
          minimum: "container",
          demand: demand("derived"),
        })
      ).toEqual({ kind: "remote", providerId: "cloud", reason: "local-full" })
    })

    it("waits on the local driver when neither has room, or the remote's room is unknown", () => {
      for (const cloud of [full, undefined]) {
        expect(
          chooseSandboxTarget({
            target: AUTO,
            drivers: both(full, cloud),
            minimum: "container",
            demand: demand("derived"),
          })
        ).toEqual({ kind: "local", reason: "attests-tier" })
      }
      // Without a demand, capacity plays no part.
      expect(
        chooseSandboxTarget({
          target: AUTO,
          drivers: both(full, empty),
          minimum: "container",
        })
      ).toEqual({ kind: "local", reason: "attests-tier" })
    })

    it("never moves an explicit target, or local-only work, for capacity", () => {
      const drivers = both(full, empty)
      expect(
        chooseSandboxTarget({
          target: { kind: "local" },
          drivers,
          minimum: "container",
          demand: demand("derived"),
        })
      ).toEqual({ kind: "local", reason: "requested" })
      expect(
        chooseSandboxTarget({
          target: CLOUD,
          drivers: both(empty, full),
          minimum: "container",
          demand: demand("derived"),
        })
      ).toEqual({ kind: "remote", providerId: "cloud", reason: "requested" })
      expect(
        chooseSandboxTarget({
          target: AUTO,
          drivers,
          minimum: "container",
          localOnly: true,
          demand: demand("derived"),
        })
      ).toEqual({ kind: "local", reason: "attests-tier" })
    })

    it("a person's start counts the share kept for it as room", () => {
      // 2.5 cores held: a derived start would eat into the person's core.
      const busy = ledger({ cpuMillis: 2500 })
      const drivers = both(busy, empty)
      expect(
        chooseSandboxTarget({
          target: AUTO,
          drivers,
          minimum: "container",
          demand: demand("person"),
        })
      ).toEqual({ kind: "local", reason: "attests-tier" })
      expect(
        chooseSandboxTarget({
          target: AUTO,
          drivers,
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
