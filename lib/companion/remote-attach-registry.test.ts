import {
  __resetRemoteAttachForTests,
  approvalPushTargets,
  armApprovalBackstop,
  waitingApprovals,
  attachSession,
  attachedDeviceIds,
  clearApprovalBackstop,
  clearApprovalBackstops,
  detachDevice,
  detachSession,
  hasArmedBackstop,
  releaseApprovalBackstops,
  isSessionAttached,
} from "./remote-attach-registry"
import {
  ATTACH_LEASE_TTL_MS,
  setDeviceAttention,
  type EventStreamConnection,
  type EventStreamState,
} from "./device-presence-registry"
import { REMOTE_CONTROL_CAPABILITY } from "./remote-attach-registry"

const T0 = 1_000_000

/** Grants a device holds after the desktop's remote-control toggle is on. */
const CONTROL_GRANTS = ["host.observe", "agent.run", "workspace.read", REMOTE_CONTROL_CAPABILITY]
/** What `insert_default_grants` gives every freshly paired member device. */
const DEFAULT_GRANTS = ["host.observe", "agent.run", "workspace.read"]

function streams(state: EventStreamState = "ready", at = T0): EventStreamConnection[] {
  return [{ leaseId: `esl_${state}`, transport: "ws", state, openedAt: at }]
}

/** The ordinary case: a granted device whose stream Rust reported as caught up. */
function attachLive(sessionId: string, deviceId: string, now = T0) {
  return attachSession(sessionId, deviceId, {
    eventStreams: streams("ready", now),
    grants: CONTROL_GRANTS,
    now,
  }).mode
}

beforeEach(() => {
  __resetRemoteAttachForTests()
})

afterEach(() => {
  __resetRemoteAttachForTests()
})

describe("P5d partition attachment authority", () => {
  it("uses partition ownership without changing legacy grant or event-plane checks", () => {
    const base = { eventStreams: streams(), grants: [], now: T0 }
    expect(attachSession("s", "legacy", base)).toMatchObject({
      mode: "observe",
      downgradeReason: "missing-capability",
    })
    expect(attachSession("s", "person", { ...base, partition: true })).toMatchObject({
      mode: "control",
      downgradeReason: null,
    })
    expect(
      attachSession("s", "observer", { ...base, partition: true, requestedMode: "observe" })
    ).toMatchObject({ mode: "observe", downgradeReason: null })
    expect(
      attachSession("s", "offline", { ...base, partition: true, eventStreams: [] })
    ).toMatchObject({ mode: "observe", downgradeReason: "event-plane-not-ready" })
  })
})

describe("attach registry", () => {
  it("a fresh session is not attached", () => {
    expect(isSessionAttached("s1", T0)).toBe(false)
    expect(attachedDeviceIds("s1", T0)).toEqual([])
  })

  it("attachSession marks the session watched", () => {
    expect(attachLive("s1", "dev-a")).toBe("control")
    expect(isSessionAttached("s1", T0)).toBe(true)
    expect(attachedDeviceIds("s1", T0)).toEqual(["dev-a"])
  })

  it("ignores empty session or device ids", () => {
    expect(() => attachLive("", "dev-a")).toThrow()
    expect(() => attachLive("s1", "")).toThrow()
    expect(isSessionAttached("s1", T0)).toBe(false)
  })

  it("refcounts by device — last watcher leaving detaches", () => {
    attachLive("s1", "dev-a")
    attachLive("s1", "dev-b")
    detachSession("s1", "dev-a")
    expect(isSessionAttached("s1", T0)).toBe(true)
    detachSession("s1", "dev-b")
    expect(isSessionAttached("s1", T0)).toBe(false)
  })

  it("attach is idempotent per device", () => {
    attachLive("s1", "dev-a")
    attachLive("s1", "dev-a")
    expect(attachedDeviceIds("s1", T0)).toEqual(["dev-a"])
  })

  it("detachSession on an unknown session is a no-op", () => {
    expect(() => detachSession("nope", "dev-a")).not.toThrow()
    expect(isSessionAttached("nope", T0)).toBe(false)
  })

  it("detachDevice drops the device from every session", () => {
    attachLive("s1", "dev-a")
    attachLive("s2", "dev-a")
    attachLive("s2", "dev-b")
    detachDevice("dev-a")
    expect(isSessionAttached("s1", T0)).toBe(false)
    expect(isSessionAttached("s2", T0)).toBe(true)
    expect(attachedDeviceIds("s2", T0)).toEqual(["dev-b"])
  })

  /**
   * The leak this registry was rewritten to close. A phone that dropped its
   * socket without detaching used to stay attached forever, so the host kept
   * routing approvals to it and every one of them ran out the 120s backstop.
   */
  it("an attachment lapses when nobody renews it", () => {
    attachLive("s1", "dev-a")
    expect(isSessionAttached("s1", T0 + ATTACH_LEASE_TTL_MS - 1)).toBe(true)
    expect(isSessionAttached("s1", T0 + ATTACH_LEASE_TTL_MS)).toBe(false)
  })

  it("re-attaching renews the lease", () => {
    attachLive("s1", "dev-a", T0)
    attachLive("s1", "dev-a", T0 + 30_000)
    expect(isSessionAttached("s1", T0 + ATTACH_LEASE_TTL_MS + 1)).toBe(true)
  })

  /**
   * A device that can answer RPCs but whose event stream is still replaying
   * cannot have seen the `permission_request` frame its approval would refer
   * to, so it attaches as an observer and is never handed a decision.
   */
  it("attaches as an observer while its event stream is still catching up", () => {
    const result = attachSession("s1", "dev-a", {
      eventStreams: streams("replaying"),
      grants: CONTROL_GRANTS,
      now: T0,
    })
    expect(result).toMatchObject({
      mode: "observe",
      downgradeReason: "event-plane-not-ready",
      eventPlane: "replaying",
    })
    // Still watching — but not somebody a decision can be routed to.
    expect(attachedDeviceIds("s1", T0)).toEqual(["dev-a"])
    expect(isSessionAttached("s1", T0)).toBe(false)
    expect(approvalPushTargets("s1", T0)).toEqual([])
  })

  /**
   * The grant that must NOT be mistaken for remote control. Every freshly
   * paired member device gets `agent.run` from `insert_default_grants`, so
   * keying control off it would hand the wheel to every phone that pairs.
   */
  it("refuses control to a default-granted device that never got Remote Control", () => {
    const result = attachSession("s1", "dev-a", {
      eventStreams: streams("ready"),
      grants: DEFAULT_GRANTS,
      now: T0,
    })
    expect(result).toMatchObject({ mode: "observe", downgradeReason: "missing-capability" })
    expect(isSessionAttached("s1", T0)).toBe(false)
  })

  it("honours an explicit observe request from a device that could have controlled", () => {
    const result = attachSession("s1", "dev-a", {
      requestedMode: "observe",
      eventStreams: streams("ready"),
      grants: CONTROL_GRANTS,
      now: T0,
    })
    expect(result).toMatchObject({ mode: "observe", downgradeReason: null })
    expect(attachedDeviceIds("s1", T0)).toEqual(["dev-a"])
    expect(isSessionAttached("s1", T0)).toBe(false)
  })

  /**
   * A renewal arriving while the stream reconnects must not demote a
   * controller: the whole point of the TTL is surviving churn. Losing the
   * capability is not churn and still demotes at once.
   */
  it("keeps a controller through a reconnect but not through a revoked grant", () => {
    expect(attachLive("s1", "dev-a")).toBe("control")

    const midReconnect = attachSession("s1", "dev-a", {
      eventStreams: [],
      grants: CONTROL_GRANTS,
      now: T0 + 30_000,
    })
    expect(midReconnect).toMatchObject({ mode: "control", eventPlane: "disconnected" })
    expect(isSessionAttached("s1", T0 + 30_000)).toBe(true)

    const revoked = attachSession("s1", "dev-a", {
      eventStreams: [],
      grants: DEFAULT_GRANTS,
      now: T0 + 40_000,
    })
    expect(revoked).toMatchObject({ mode: "observe", downgradeReason: "missing-capability" })
    expect(isSessionAttached("s1", T0 + 40_000)).toBe(false)
  })

  it("holds no attachment at all for a device with no event stream", () => {
    const result = attachSession("s1", "dev-a", {
      eventStreams: [],
      grants: DEFAULT_GRANTS,
      now: T0,
    })
    expect(result.mode).toBe("observe")
    expect(attachedDeviceIds("s1", T0)).toEqual([])
  })
})

describe("approvalPushTargets", () => {
  it("names the attached controller when it is not already watching", () => {
    attachLive("s1", "dev-a")
    setDeviceAttention("dev-a", "background", T0)
    expect(approvalPushTargets("s1", T0)).toEqual(["dev-a"])
  })

  it("does not infer decision delivery from foreground attention", () => {
    attachLive("s1", "dev-a")
    setDeviceAttention("dev-a", "foreground", T0)
    expect(approvalPushTargets("s1", T0)).toEqual(["dev-a"])
  })

  it("stays empty once the attachment lapses", () => {
    attachLive("s1", "dev-a")
    setDeviceAttention("dev-a", "background", T0)
    expect(approvalPushTargets("s1", T0 + ATTACH_LEASE_TTL_MS)).toEqual([])
  })
})

describe("approval backstop", () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
  })

  it("fires onTimeout after the window when not cleared", () => {
    const onTimeout = jest.fn()
    armApprovalBackstop("s1", "req-1", onTimeout, { timeoutMs: 1000 })
    expect(hasArmedBackstop("s1")).toBe(true)
    jest.advanceTimersByTime(999)
    expect(onTimeout).not.toHaveBeenCalled()
    jest.advanceTimersByTime(1)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    expect(hasArmedBackstop("s1")).toBe(false)
  })

  it("another call's result or other progress leaves a waiting call's backstop armed", () => {
    const waiting = jest.fn()
    const turnBlocking = jest.fn()
    armApprovalBackstop("s1", "req-a", waiting, { timeoutMs: 1000, toolUseId: "tu-a" })
    armApprovalBackstop("s1", "req-turn", turnBlocking, { timeoutMs: 1000 })
    // Progress with a result for a different, parallel call.
    releaseApprovalBackstops("s1", new Set(["tu-b"]))
    jest.advanceTimersByTime(1000)
    // The turn-blocking ask moved on, so it was answered; the call still waits.
    expect(turnBlocking).not.toHaveBeenCalled()
    expect(waiting).toHaveBeenCalledTimes(1)
  })

  it("its own call's result stands a backstop down", () => {
    const onTimeout = jest.fn()
    armApprovalBackstop("s1", "req-a", onTimeout, { timeoutMs: 1000, toolUseId: "tu-a" })
    releaseApprovalBackstops("s1", new Set(["tu-a"]))
    expect(hasArmedBackstop("s1")).toBe(false)
    jest.advanceTimersByTime(5000)
    expect(onTimeout).not.toHaveBeenCalled()
  })

  it("an interrupted ask's backstop is cancelled alone", () => {
    const a = jest.fn()
    const b = jest.fn()
    armApprovalBackstop("s1", "req-a", a, { timeoutMs: 1000, toolUseId: "tu-a" })
    armApprovalBackstop("s1", "req-b", b, { timeoutMs: 1000, toolUseId: "tu-b" })
    clearApprovalBackstop("s1", "req-a")
    jest.advanceTimersByTime(1000)
    expect(a).not.toHaveBeenCalled()
    expect(b).toHaveBeenCalledTimes(1)
  })

  it("clearApprovalBackstops cancels a pending deny (remote approved)", () => {
    const onTimeout = jest.fn()
    armApprovalBackstop("s1", "req-1", onTimeout, { timeoutMs: 1000 })
    clearApprovalBackstops("s1")
    expect(hasArmedBackstop("s1")).toBe(false)
    jest.advanceTimersByTime(5000)
    expect(onTimeout).not.toHaveBeenCalled()
  })

  it("re-arming the same request replaces the prior timer", () => {
    const first = jest.fn()
    const second = jest.fn()
    armApprovalBackstop("s1", "req-1", first, { timeoutMs: 1000 })
    armApprovalBackstop("s1", "req-1", second, { timeoutMs: 1000 })
    jest.advanceTimersByTime(1000)
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })

  it("tracks independent backstops per request within a session", () => {
    const a = jest.fn()
    const b = jest.fn()
    armApprovalBackstop("s1", "req-a", a, { timeoutMs: 1000 })
    armApprovalBackstop("s1", "req-b", b, { timeoutMs: 2000 })
    jest.advanceTimersByTime(1000)
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).not.toHaveBeenCalled()
    expect(hasArmedBackstop("s1")).toBe(true)
    jest.advanceTimersByTime(1000)
    expect(b).toHaveBeenCalledTimes(1)
    expect(hasArmedBackstop("s1")).toBe(false)
  })
})

describe("waitingApprovals", () => {
  const ask = (requestId: string, sessionId = "s1", requestedAt = 1) => ({
    sessionId,
    requestId,
    toolUseID: `tu-${requestId}`,
    toolName: "Bash",
    displayName: "Run command",
    title: "Run rm -rf build",
    description: "cleans the build output",
    input: { command: "rm -rf build" },
    requestedAt,
  })

  beforeEach(() => {
    jest.useFakeTimers()
    __resetRemoteAttachForTests()
  })
  afterEach(() => {
    __resetRemoteAttachForTests()
    jest.useRealTimers()
  })

  it("lists what still waits, oldest first, and only for its own session", () => {
    armApprovalBackstop("s1", "late", jest.fn(), { ask: ask("late", "s1", 20) })
    armApprovalBackstop("s1", "early", jest.fn(), { ask: ask("early", "s1", 10) })
    armApprovalBackstop("s2", "other", jest.fn(), { ask: ask("other", "s2") })
    // An ask bound to one caller's execution context is armed without its body.
    armApprovalBackstop("s1", "caller-bound", jest.fn())
    expect(waitingApprovals("s1", "control").map((a) => a.requestId)).toEqual(["early", "late"])
  })

  it("drops an ask once it is answered, settled or timed out", () => {
    for (const id of ["answered", "settled", "expired"]) {
      armApprovalBackstop("s1", id, jest.fn(), {
        ask: ask(id),
        toolUseId: `tu-${id}`,
        timeoutMs: 1000,
      })
    }
    clearApprovalBackstop("s1", "answered")
    releaseApprovalBackstops("s1", new Set(["tu-settled"]))
    expect(waitingApprovals("s1", "control").map((a) => a.requestId)).toEqual(["expired"])
    jest.advanceTimersByTime(1000)
    expect(waitingApprovals("s1", "control")).toEqual([])
  })

  it("gives a room the asks its members raised on their sub-sessions", () => {
    const member = "room-1::char::ada::t1"
    armApprovalBackstop(member, "m-1", jest.fn(), { ask: ask("m-1", member) })
    expect(waitingApprovals("room-1", "control")).toEqual([ask("m-1", member)])
    expect(waitingApprovals("room-10", "control")).toEqual([])
  })

  it("tells an observer which tool waits, never the call's content", () => {
    armApprovalBackstop("s1", "r1", jest.fn(), { ask: ask("r1") })
    expect(waitingApprovals("s1", "observe")).toEqual([
      {
        sessionId: "s1",
        requestId: "r1",
        toolUseID: "tu-r1",
        toolName: "Bash",
        displayName: "Run command",
        requestedAt: 1,
        input: {},
      },
    ])
  })
})
