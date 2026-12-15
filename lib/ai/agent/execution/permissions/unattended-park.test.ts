jest.mock("@/lib/execution/acting-authority", () => ({
  ...jest.requireActual("@/lib/execution/acting-authority"),
  snapshotActingAuthority: jest.fn(async () => undefined),
  observeActingAuthority: jest.fn(async () => ({ ok: true })),
}))
import { observeActingAuthority, snapshotActingAuthority } from "@/lib/execution/acting-authority"
import type { PermissionRequestEvent } from "@cognia/agent-config-types"

import type { CapturePermissionDecision } from "@/lib/ai/agent/execution/capture-types"
import {
  UNATTENDED_PARK_TTL_MS,
  UNATTENDED_SIDECAR_APPROVAL_TTL_MS,
  createUnattendedPark,
  parkedInterruptId,
  parkedInterruptTitle,
  type UnattendedParkDeps,
} from "./unattended-park"

function request(fields: Partial<PermissionRequestEvent> = {}): PermissionRequestEvent {
  return {
    type: "permission_request",
    sessionId: "s1",
    requestId: "req-1",
    toolUseID: "tu-1",
    toolName: "mcp__cognia-plugin-tools__im_send",
    input: { text: "hi" },
    permissionClass: "outbound",
    ...fields,
  }
}

function harness(answer: (options: { onExpire: () => void }) => CapturePermissionDecision) {
  const calls: string[] = []
  const deps: UnattendedParkDeps = {
    openRun: jest.fn(async (input) => {
      calls.push(`open ${input.runId} ${input.title}`)
    }),
    finishRun: jest.fn(async (runId, status) => {
      calls.push(`finish ${runId} ${status}`)
    }),
    createInterrupt: jest.fn(async (input) => {
      calls.push(`interrupt ${input.id} ${input.title} exp=${input.expiresAt}`)
      expect(input.permissionClass).toBe("outbound")
    }),
    expireInterrupt: jest.fn(async (_runId, interruptId) => {
      calls.push(`expire ${interruptId}`)
    }),
    announce: jest.fn(async (interrupt, context) => {
      calls.push(`announce ${interrupt.id} ${context.origin} ${context.permissionClass}`)
    }),
    announceResolved: jest.fn(async (input) => {
      calls.push(`resolved ${input.interruptId} ${input.status}`)
    }),
    awaitDecision: jest.fn(async (sessionId, requestId, options) => {
      calls.push(`await ${sessionId}:${requestId} ttl=${options.ttlMs}`)
      return answer(options)
    }),
    newId: () => "n1",
  }
  return { deps, calls }
}

describe("unattended park", () => {
  it("does not open another approval after its owner has finished", async () => {
    const { deps } = harness(() => ({ decision: "allow" }))
    const park = createUnattendedPark({ origin: "bot", sessionId: "s1", label: "Bot", deps })
    await park.finish("completed")
    await expect(park.park(request())).resolves.toEqual({ kind: "withdrawn" })
    expect(deps.openRun).not.toHaveBeenCalled()
  })
  it("leaves the sidecar's own ceiling a little past the park's", () => {
    expect(UNATTENDED_SIDECAR_APPROVAL_TTL_MS).toBeGreaterThan(UNATTENDED_PARK_TTL_MS)
  })

  it("names the tool and the class that made it ask", () => {
    expect(parkedInterruptTitle(request())).toBe(
      "Approve mcp__cognia-plugin-tools__im_send (outbound message)"
    )
    expect(parkedInterruptTitle(request({ permissionClass: undefined, toolName: "Bash" }))).toBe(
      "Approve Bash"
    )
    expect(parkedInterruptId("r", "q")).toBe("tool-interrupt:r:q")
  })

  it("opens one run, raises an interrupt, wakes the phone and resumes on approval", async () => {
    const { deps, calls } = harness(() => ({ decision: "allow" }))
    const park = createUnattendedPark({
      origin: "scheduler",
      sessionId: "s1",
      label: "Scheduled task: Digest",
      now: () => 1_000,
      deps,
    })
    await expect(park.park(request())).resolves.toEqual({
      kind: "approved",
      decision: { decision: "allow" },
    })
    await park.park(request({ requestId: "req-2" }))
    expect(deps.openRun).toHaveBeenCalledTimes(1)
    expect(park.runId()).toBe("unattended:s1:n1")
    expect(calls).toEqual([
      "open unattended:s1:n1 Scheduled task: Digest",
      `await s1:req-1 ttl=${UNATTENDED_PARK_TTL_MS}`,
      `interrupt tool-interrupt:unattended:s1:n1:req-1 Approve mcp__cognia-plugin-tools__im_send (outbound message) exp=${1_000 + UNATTENDED_PARK_TTL_MS}`,
      "announce tool-interrupt:unattended:s1:n1:req-1 scheduler outbound",
      "resolved tool-interrupt:unattended:s1:n1:req-1 approved",
      `await s1:req-2 ttl=${UNATTENDED_PARK_TTL_MS}`,
      `interrupt tool-interrupt:unattended:s1:n1:req-2 Approve mcp__cognia-plugin-tools__im_send (outbound message) exp=${1_000 + UNATTENDED_PARK_TTL_MS}`,
      "announce tool-interrupt:unattended:s1:n1:req-2 scheduler outbound",
      "resolved tool-interrupt:unattended:s1:n1:req-2 approved",
    ])
  })

  it("reports a person's denial with their message", async () => {
    const { deps, calls } = harness(() => ({ decision: "deny", message: "not today" }))
    const park = createUnattendedPark({ origin: "bot", sessionId: "s1", label: "Bot", deps })
    await expect(park.park(request())).resolves.toEqual({ kind: "denied", message: "not today" })
    expect(calls.at(-1)).toBe("resolved tool-interrupt:unattended:s1:n1:req-1 denied")
  })

  it("expires the interrupt when nobody answers in time", async () => {
    const { deps, calls } = harness(({ onExpire }) => {
      onExpire()
      return { decision: "deny", message: "approval timed out" }
    })
    const park = createUnattendedPark({
      origin: "bot",
      sessionId: "s1",
      label: "Bot",
      ttlMs: 50,
      deps,
    })
    await expect(park.park(request())).resolves.toEqual({ kind: "expired" })
    expect(calls).toContain("await s1:req-1 ttl=50")
    expect(calls.slice(-2)).toEqual([
      "expire tool-interrupt:unattended:s1:n1:req-1",
      "resolved tool-interrupt:unattended:s1:n1:req-1 expired",
    ])
  })

  it("withdraws the question when the turn ends first", async () => {
    const controller = new AbortController()
    const { deps } = harness(({ onExpire }) => {
      controller.abort()
      onExpire()
      return { decision: "deny", message: "approval owner ended" }
    })
    const park = createUnattendedPark({
      origin: "bot",
      sessionId: "s1",
      label: "Bot",
      signal: controller.signal,
      deps,
    })
    await expect(park.park(request())).resolves.toEqual({ kind: "withdrawn" })
    expect(deps.expireInterrupt).toHaveBeenCalled()
  })

  it("closes the run once, and never opens one for a turn that did not park", async () => {
    const { deps, calls } = harness(() => ({ decision: "allow" }))
    const quiet = createUnattendedPark({ origin: "bot", sessionId: "s1", label: "Bot", deps })
    await quiet.finish("completed")
    expect(deps.openRun).not.toHaveBeenCalled()
    expect(deps.finishRun).not.toHaveBeenCalled()

    const parked = createUnattendedPark({ origin: "bot", sessionId: "s1", label: "Bot", deps })
    await parked.park(request())
    await parked.finish("completed")
    await parked.finish("failed")
    expect(calls.filter((c) => c.startsWith("finish"))).toEqual([
      "finish unattended:s1:n1 completed",
    ])
  })

  it("never lets a lost wake-up or bookkeeping failure fail the decision", async () => {
    const { deps } = harness(() => ({ decision: "allow" }))
    deps.announce = jest.fn().mockRejectedValue(new Error("bus down"))
    deps.announceResolved = jest.fn().mockRejectedValue(new Error("bus down"))
    const park = createUnattendedPark({ origin: "bot", sessionId: "s1", label: "Bot", deps })
    await expect(park.park(request())).resolves.toMatchObject({ kind: "approved" })
  })
})

it("resumes an approved parked run even when its recorded authority advanced", async () => {
  const { deps } = harness(() => ({ decision: "allow" }))
  jest
    .mocked(snapshotActingAuthority)
    .mockResolvedValueOnce({ runId: "unattended:s1:n1", revision: 1 })
  jest
    .mocked(observeActingAuthority)
    .mockResolvedValueOnce({ ok: false, reason: "revision_advanced" })
  const park = createUnattendedPark({
    origin: "scheduler",
    sessionId: "s1",
    label: "Scheduled",
    deps,
  })
  await expect(park.park(request())).resolves.toEqual({
    kind: "approved",
    decision: { decision: "allow" },
  })
  await Promise.resolve()
  expect(observeActingAuthority).toHaveBeenCalledWith("unattended:s1:n1", 1, "unattended-resume")
})

it("does not wait for observation before returning an approved resume", async () => {
  const { deps } = harness(() => ({ decision: "allow" }))
  jest.mocked(snapshotActingAuthority).mockResolvedValueOnce({ runId: "run", revision: 0 })
  jest.mocked(observeActingAuthority).mockReturnValueOnce(new Promise(() => {}))
  const park = createUnattendedPark({
    origin: "scheduler",
    sessionId: "s1",
    label: "Scheduled",
    deps,
  })
  await expect(park.park(request())).resolves.toEqual({
    kind: "approved",
    decision: { decision: "allow" },
  })
})

it("accepts a phone approval arriving while createInterrupt or announce is still in flight (W09)", async () => {
  const { resolveApproval, hasPendingApproval } =
    await import("@/lib/ai/agent/execution/hitl/approval-registry")
  const { recordHumanParkControlDecision } = await import("./unattended-responder")
  const { deps } = harness(() => ({ decision: "allow" }))
  // Use default real approval-registry waiter (omit awaitDecision override).
  const { awaitDecision: _ignored, ...realWaiterDeps } = deps
  let resolvedDuringAnnounce = false
  let pendingDuringCreate = false
  realWaiterDeps.createInterrupt = jest.fn(async () => {
    pendingDuringCreate = hasPendingApproval("s-live", "req-fast")
  })
  realWaiterDeps.announce = jest.fn(async () => {
    expect(hasPendingApproval("s-live", "req-fast")).toBe(true)
    resolvedDuringAnnounce = resolveApproval(
      "s-live",
      "req-fast",
      recordHumanParkControlDecision({ decision: "allow" })
    )
  })
  const park = createUnattendedPark({
    origin: "bot",
    sessionId: "s-live",
    label: "Bot",
    deps: realWaiterDeps,
  })
  const outcome = await park.park(request({ sessionId: "s-live", requestId: "req-fast" }))
  expect(pendingDuringCreate).toBe(true)
  expect(resolvedDuringAnnounce).toBe(true)
  expect(outcome).toMatchObject({ kind: "approved" })
})

it("unregisters the live waiter if createInterrupt fails (W09)", async () => {
  const { hasPendingApproval } = await import("@/lib/ai/agent/execution/hitl/approval-registry")
  const { deps } = harness(() => ({ decision: "allow" }))
  const { awaitDecision: _ignored, ...realWaiterDeps } = deps
  realWaiterDeps.createInterrupt = jest.fn(async () => {
    expect(hasPendingApproval("s-err", "req-err")).toBe(true)
    throw new Error("db write failed")
  })
  const park = createUnattendedPark({
    origin: "bot",
    sessionId: "s-err",
    label: "Bot",
    deps: realWaiterDeps,
  })
  await expect(park.park(request({ sessionId: "s-err", requestId: "req-err" }))).rejects.toThrow(
    "db write failed"
  )
  expect(hasPendingApproval("s-err", "req-err")).toBe(false)
})
