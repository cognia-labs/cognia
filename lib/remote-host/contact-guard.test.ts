/** @jest-environment jsdom */
import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import type {
  ItemContactGuard,
  ItemOwnerRemoteHost,
} from "@cognia/plugin-contract/types/placement/item-owner"

const HOUR = 3_600_000
const NOW = 1_800_000_000_000

const rows = new Map<string, { id: string; owner?: ItemOwnerRemoteHost }>()
const scheduler = {
  getTask: async (id: string) => rows.get(id) ?? null,
  getAllTasks: async () => [...rows.values()],
  updateContactGuard: async (
    id: string,
    operationId: string,
    change: (guard: ItemContactGuard | undefined) => ItemContactGuard | undefined
  ) => {
    const row = rows.get(id)
    if (row?.owner?.operationId !== operationId) return null
    const { contactGuard, ...owner } = row.owner
    const next = change(contactGuard)
    row.owner = next ? { ...owner, contactGuard: next } : owner
    return row.owner
  },
}
jest.mock("@/lib/scheduler/task-scheduler", () => ({ getTaskScheduler: () => scheduler }))

const call = jest.fn()
jest.mock("@/lib/remote-host/management-channel", () => ({
  withManagementChannel: async (hostId: string, work: (lease: unknown) => Promise<unknown>) =>
    work({ transport: { call: (...args: unknown[]) => call(hostId, ...args) } }),
}))

import {
  CONTACT_GUARD_MARGIN_MS,
  CONTACT_RENEWAL_INTERVAL_MS,
  contactGuardSafeAt,
  readContactGuardSafeAt,
  renewContactGuards,
  setContactGuard,
  startContactGuardLoop,
} from "./contact-guard"

const LEASE = "scheduled_task_contact_lease"
const now = () => NOW
const guardOf = (id = "t") => rows.get(id)?.owner?.contactGuard
const leaseCalls = () => call.mock.calls.filter(([, command]) => command === LEASE)

function seed(id = "t", contactGuard?: ItemContactGuard, hostId = "h") {
  rows.set(id, {
    id,
    owner: {
      kind: "remote-host",
      hostId,
      hostLabel: "Mac mini",
      remoteItemId: id,
      operationId: `op-${id}`,
      movedAt: 1,
      ...(contactGuard ? { contactGuard } : {}),
    },
  })
}
/** The Host answers reads; the lease command does as told. */
function host(lease: () => unknown = () => true) {
  call.mockImplementation(async (_host: string, command: string) =>
    command === LEASE ? lease() : {}
  )
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

beforeEach(() => {
  rows.clear()
  call.mockReset()
  host()
})

describe("T005 contact guard account ownership", () => {
  afterEach(() => clearAccountDatabaseSelection())

  it.each(["set", "renew"])("stops a %s while reading the old Host", async (action) => {
    const original = { windowMs: HOUR, sentAt: 1, state: "active" as const }
    seed("t", original)
    call.mockImplementationOnce(async () => {
      activateAccountDatabase("contact-guard-b")
      seed("t", original)
      return {}
    })
    if (action === "set")
      await expect(setContactGuard("t", HOUR, { now })).rejects.toHaveProperty(
        "code",
        "database_scope_changed"
      )
    else await renewContactGuards({ now })
    expect(leaseCalls()).toEqual([])
    expect(guardOf()).toEqual(original)
  })

  it.each(["set", "unsupported", "renew"])(
    "ignores the old Host's late %s answer for a matching task and stamp",
    async (action) => {
      const pending = { windowMs: HOUR, sentAt: NOW, state: "pending" as const }
      seed("t", { ...pending, sentAt: 1 })
      host(() => {
        activateAccountDatabase("contact-guard-b")
        seed("t", pending)
        if (action === "unsupported") throw new Error("unknown command")
        return true
      })
      if (action === "renew") await renewContactGuards({ now })
      else
        await expect(setContactGuard("t", HOUR, { now })).rejects.toHaveProperty(
          "code",
          "database_scope_changed"
        )
      expect(leaseCalls()).toHaveLength(1)
      expect(guardOf()).toEqual(pending)
    }
  )
})

describe("setContactGuard", () => {
  it("promises nothing until the Host has confirmed", async () => {
    seed()
    host(() => {
      expect(guardOf()).toEqual({ windowMs: HOUR, sentAt: NOW, state: "pending" })
      expect(contactGuardSafeAt(rows.get("t")?.owner)).toBeNull()
      return true
    })
    await setContactGuard("t", HOUR, { now })
    expect(leaseCalls()).toEqual([
      ["h", LEASE, { taskId: "t", operationId: "op-t", windowMs: HOUR, sentAt: NOW }],
    ])
    expect(guardOf()?.state).toBe("active")
    expect(contactGuardSafeAt(rows.get("t")?.owner)).toBe(NOW + HOUR + CONTACT_GUARD_MARGIN_MS)
  })

  it("counts on the longer window while a change is unconfirmed", async () => {
    seed("t", { windowMs: 6 * HOUR, sentAt: 1, state: "active" })
    host(() => {
      throw new Error("timed out")
    })
    await expect(setContactGuard("t", HOUR, { now })).rejects.toThrow("timed out")
    expect(guardOf()).toEqual({ windowMs: 6 * HOUR, sentAt: NOW, state: "active" })
    host()
    await setContactGuard("t", HOUR, { now })
    expect(guardOf()?.windowMs).toBe(HOUR)
  })

  it("stops promising before it asks the Host to forget the lease", async () => {
    seed("t", { windowMs: HOUR, sentAt: 1, state: "active" })
    host(() => {
      expect(contactGuardSafeAt(rows.get("t")?.owner)).toBeNull()
      return true
    })
    await setContactGuard("t", null, { now })
    expect(leaseCalls()[0]?.[2]).toMatchObject({ windowMs: null })
    expect(guardOf()).toBeUndefined()
  })

  it("withdraws from a Host too old to know the command, and writes nothing for one offline", async () => {
    seed()
    host(() => {
      throw Object.assign(new Error("nope"), { code: "unknown_command" })
    })
    await expect(setContactGuard("t", HOUR, { now })).rejects.toThrow("contact_guard_unsupported")
    expect(guardOf()).toBeUndefined()

    call.mockRejectedValue(new Error("offline"))
    await expect(setContactGuard("t", HOUR, { now })).rejects.toThrow("offline")
    expect(guardOf()).toBeUndefined()
  })
})

/**
 * D07. The Host took a one-hour renewal, then the user's six hours, and the
 * renewal's answer came last. The placeholder went back to one hour while the
 * Host held six, so it promised the task had stopped five hours early.
 */
describe("a renewal and a change of window at once", () => {
  /** A Host that applies requests in the order it gets them, as the scheduler does. */
  function orderedHost() {
    const held = { windowMs: null as number | null, sentAt: 0 }
    const apply = (args: { windowMs: number | null; sentAt: number }) => {
      if (args.sentAt >= held.sentAt) Object.assign(held, args)
      return true
    }
    return { held, apply }
  }

  it("lets the change wait for the renewal, so the last word is the user's", async () => {
    seed("t", { windowMs: HOUR, sentAt: 1, state: "active" })
    const { held, apply } = orderedHost()
    let answerRenewal!: () => void
    const renewalAnswered = new Promise<void>((resolve) => (answerRenewal = resolve))
    const sent: unknown[] = []
    call.mockImplementation(async (_host: string, command: string, args: never) => {
      if (command !== LEASE) return {}
      sent.push((args as { windowMs: number }).windowMs)
      const answer = apply(args)
      if (sent.length === 1) await renewalAnswered
      return answer
    })
    const renewal = renewContactGuards({ now })
    await flush()
    const change = setContactGuard("t", 6 * HOUR, { now })
    await flush()
    expect(sent).toEqual([HOUR])
    answerRenewal()
    await Promise.all([renewal, change])
    expect(held.windowMs).toBe(6 * HOUR)
    expect(guardOf()).toMatchObject({ windowMs: 6 * HOUR, state: "active" })
  })

  it("stamps each request past the last, even when this device's clock went back", async () => {
    seed("t", { windowMs: HOUR, sentAt: NOW + HOUR, state: "active" })
    await setContactGuard("t", 6 * HOUR, { now })
    await renewContactGuards({ now })
    expect(leaseCalls().map(([, , args]) => args.sentAt)).toEqual([NOW + HOUR + 1, NOW + HOUR + 2])
  })

  it("stamps past what the Host accepted before the guard was turned off", async () => {
    seed("t")
    call.mockImplementation(async (_host: string, command: string) =>
      command === LEASE ? true : { contactLease: { windowMs: null, renewedAt: 1, sentAt: NOW + 5 } }
    )
    await setContactGuard("t", HOUR, { now })
    expect(leaseCalls()[0]?.[2]).toMatchObject({ sentAt: NOW + 6 })
  })
})

describe("renewContactGuards", () => {
  const active = { windowMs: HOUR, sentAt: 1, state: "active" as const }

  it("renews the rest when the Host cannot read one of the tasks", async () => {
    seed("broken", active)
    seed("fine", active)
    call.mockImplementation(async (_host: string, command: string, args: { taskId: string }) => {
      if (command === LEASE) return true
      if (args.taskId === "broken") throw new Error("payload could not be decoded")
      return {}
    })
    await renewContactGuards({ now })
    expect(guardOf("broken")?.sentAt).toBe(NOW)
    expect(guardOf("fine")?.sentAt).toBe(NOW)
  })

  it("does not push the stopping time ahead while the Host is unreachable", async () => {
    seed("t", active)
    call.mockRejectedValue(new Error("offline"))
    await renewContactGuards({ now })
    expect(guardOf()).toEqual(active)
    expect(leaseCalls()).toEqual([])
  })

  it("records the send before it happens, so a lost answer still counts", async () => {
    seed("t", active)
    host(() => {
      throw new Error("socket closed")
    })
    await renewContactGuards({ now })
    expect(guardOf()).toEqual({ ...active, sentAt: NOW })
  })

  it("sends nothing for a task taken back while the Host was being asked", async () => {
    seed("t", active)
    call.mockImplementation(async () => {
      rows.set("t", { id: "t" })
      return {}
    })
    await renewContactGuards({ now })
    expect(leaseCalls()).toEqual([])
  })

  it("carries unconfirmed changes through and leaves unguarded tasks alone", async () => {
    seed("new", { ...active, state: "pending" })
    seed("off", { ...active, state: "clearing" })
    seed("plain")
    await renewContactGuards({ now })
    expect(guardOf("new")).toEqual({ ...active, sentAt: NOW })
    expect(guardOf("off")).toBeUndefined()
    expect(leaseCalls().map(([, , args]) => args.taskId)).toEqual(["new", "off"])
  })

  it("renews on other Hosts when one is offline", async () => {
    seed("a", active, "down")
    seed("b", active, "up")
    call.mockImplementation(async (hostId: string) => {
      if (hostId === "down") throw new Error("offline")
      return true
    })
    await renewContactGuards({ now })
    expect(guardOf("a")?.sentAt).toBe(1)
    expect(guardOf("b")?.sentAt).toBe(NOW)
  })
})

it("reads the promise from the task as it is stored now", async () => {
  seed("t", { windowMs: HOUR, sentAt: 1, state: "active" })
  await renewContactGuards({ now })
  await expect(readContactGuardSafeAt("t")).resolves.toBe(NOW + HOUR + CONTACT_GUARD_MARGIN_MS)
  await expect(readContactGuardSafeAt("gone")).resolves.toBeNull()
})

it("keeps renewing while the window is hidden, until stopped", async () => {
  jest.useFakeTimers()
  jest.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
  seed("t", { windowMs: HOUR, sentAt: 1, state: "active" })
  const stop = startContactGuardLoop({ now })
  await jest.advanceTimersByTimeAsync(CONTACT_RENEWAL_INTERVAL_MS)
  expect(leaseCalls()).toHaveLength(2)
  stop()
  await jest.advanceTimersByTimeAsync(3 * CONTACT_RENEWAL_INTERVAL_MS)
  expect(leaseCalls()).toHaveLength(2)
  jest.useRealTimers()
})
