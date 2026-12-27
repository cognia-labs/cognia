import {
  alignOccurrenceInstant,
  deterministicTriggerIdempotencyKey,
  scheduledOccurrenceIdempotencyKey,
} from "./trigger-idempotency"

describe("deterministicTriggerIdempotencyKey", () => {
  it("gives two hosts the same key for one cron occurrence", () => {
    // Without a key each fire minted a random invocation id and the ledger
    // lookup was skipped outright.
    const hostA = deterministicTriggerIdempotencyKey({
      workflowId: "wf_1",
      triggerKind: "trigger.cron",
      triggerId: "t_1",
      originAt: 1_700_000_000_000,
    })
    const hostB = deterministicTriggerIdempotencyKey({
      workflowId: "wf_1",
      triggerKind: "trigger.cron",
      triggerId: "t_1",
      originAt: 1_700_000_000_000,
    })
    expect(hostA).toBe(hostB)
    expect(hostA).toBeDefined()
  })

  it("absorbs sub-second clock skew between hosts", () => {
    const early = deterministicTriggerIdempotencyKey({
      workflowId: "wf_1",
      triggerKind: "trigger.cron",
      triggerId: "t_1",
      originAt: 1_700_000_000_010,
    })
    const late = deterministicTriggerIdempotencyKey({
      workflowId: "wf_1",
      triggerKind: "trigger.cron",
      triggerId: "t_1",
      originAt: 1_700_000_000_990,
    })
    expect(early).toBe(late)
  })

  it("keeps genuinely distinct occurrences apart", () => {
    // Cron cannot fire the same trigger twice inside one second, so a second is
    // the finest granularity that can never merge two real fires.
    const first = deterministicTriggerIdempotencyKey({
      workflowId: "wf_1",
      triggerKind: "trigger.cron",
      triggerId: "t_1",
      originAt: 1_700_000_000_000,
    })
    const second = deterministicTriggerIdempotencyKey({
      workflowId: "wf_1",
      triggerKind: "trigger.cron",
      triggerId: "t_1",
      originAt: 1_700_000_001_000,
    })
    expect(first).not.toBe(second)
  })

  it("scopes the key to one trigger on the workflow", () => {
    const base = { workflowId: "wf_1", triggerKind: "trigger.cron", originAt: 1_700_000_000_000 }
    expect(deterministicTriggerIdempotencyKey({ ...base, triggerId: "a" })).not.toBe(
      deterministicTriggerIdempotencyKey({ ...base, triggerId: "b" })
    )
    expect(
      deterministicTriggerIdempotencyKey({ ...base, workflowId: "wf_2", triggerId: "a" })
    ).not.toBe(deterministicTriggerIdempotencyKey({ ...base, triggerId: "a" }))
  })

  it("refuses to deduplicate an inherently single-host trigger", () => {
    // Two manual clicks are two runs. Collapsing them would swallow one the
    // user explicitly asked for.
    for (const kind of ["trigger.manual", "trigger.chat.message"]) {
      expect(
        deterministicTriggerIdempotencyKey({
          workflowId: "wf_1",
          triggerKind: kind,
          originAt: 1_700_000_000_000,
          occurrenceKey: "evt_1",
        })
      ).toBeUndefined()
    }
  })

  it("keys an event on the source's id for it, never on when it arrived", () => {
    const kinds = [
      "trigger.webhook",
      "trigger.connector.inbound",
      "trigger.connector.system",
      "trigger.integration.event",
      "trigger.file.watch",
      "trigger.acme.desk.newTicket",
    ]
    for (const triggerKind of kinds) {
      const base = { workflowId: "wf_1", triggerKind, triggerId: "t_1" }
      // Two payloads in the same second with no source id: neither is keyed,
      // so the ledger cannot fold the second into the first.
      expect(
        deterministicTriggerIdempotencyKey({ ...base, originAt: 1_700_000_000_000 })
      ).toBeUndefined()
      expect(
        deterministicTriggerIdempotencyKey({
          ...base,
          originAt: 1_700_000_000_000,
          occurrenceKey: "  ",
        })
      ).toBeUndefined()
      // Two deliveries in the same second with their own ids: two keys.
      const first = deterministicTriggerIdempotencyKey({
        ...base,
        originAt: 1_700_000_000_100,
        occurrenceKey: "delivery-1",
      })
      const second = deterministicTriggerIdempotencyKey({
        ...base,
        originAt: 1_700_000_000_200,
        occurrenceKey: "delivery-2",
      })
      expect(first).toBeDefined()
      expect(first).not.toBe(second)
      // One delivery seen by two hosts, or redelivered a minute later: one key.
      const redelivered = deterministicTriggerIdempotencyKey({
        ...base,
        originAt: 1_700_000_060_000,
        occurrenceKey: "delivery-1",
      })
      expect(redelivered).toBe(first)
    }
  })

  it("aligns a slot to the second", () => {
    expect(alignOccurrenceInstant(1_700_000_000_999)).toBe(1_700_000_000_000)
  })

  it("declines rather than inventing an instant when none was supplied", () => {
    expect(
      deterministicTriggerIdempotencyKey({ workflowId: "wf_1", triggerKind: "trigger.cron" })
    ).toBeUndefined()
    expect(
      deterministicTriggerIdempotencyKey({
        workflowId: "wf_1",
        triggerKind: "trigger.cron",
        originAt: Number.NaN,
      })
    ).toBeUndefined()
  })
})

describe("scheduledOccurrenceIdempotencyKey", () => {
  it("keys on the occurrence, not the per-host execution row", () => {
    // `${taskId}:${executionId}` was the old key, and the execution row is
    // minted locally — which is exactly how one cron tick ran on two machines.
    const hostA = scheduledOccurrenceIdempotencyKey({
      taskId: "task_1",
      scheduledFor: 1_700_000_000_000,
      fallbackExecutionId: "exec_host_a",
    })
    const hostB = scheduledOccurrenceIdempotencyKey({
      taskId: "task_1",
      scheduledFor: 1_700_000_000_000,
      fallbackExecutionId: "exec_host_b",
    })
    expect(hostA).toBe(hostB)
    expect(hostA).not.toContain("exec_host")
  })

  it("keeps ad-hoc runs distinct, because two of them really are two runs", () => {
    const first = scheduledOccurrenceIdempotencyKey({
      taskId: "task_1",
      fallbackExecutionId: "exec_1",
    })
    const second = scheduledOccurrenceIdempotencyKey({
      taskId: "task_1",
      fallbackExecutionId: "exec_2",
    })
    expect(first).not.toBe(second)
  })

  it("scopes a fixed key to the slot, so a recurring task runs once per slot", () => {
    const keyOf = (scheduledFor: number | undefined, fallbackExecutionId: string) =>
      scheduledOccurrenceIdempotencyKey({
        taskId: "task_1",
        key: "nightly",
        scheduledFor,
        fallbackExecutionId,
      })
    const monday = 1_700_000_000_000
    expect(keyOf(monday, "exec_1")).toBe(`nightly:${monday}`)
    expect(keyOf(monday, "exec_2")).toBe(keyOf(monday, "exec_1"))
    expect(keyOf(monday + 86_400_000, "exec_1")).not.toBe(keyOf(monday, "exec_1"))
    expect(keyOf(undefined, "exec_1")).not.toBe(keyOf(undefined, "exec_2"))
  })

  it("keeps the fixed key of a one-shot task as it is", () => {
    expect(
      scheduledOccurrenceIdempotencyKey({
        taskId: "task_1",
        key: "launch",
        once: true,
        scheduledFor: 1_700_000_000_000,
        fallbackExecutionId: "exec_1",
      })
    ).toBe("launch")
  })

  it("gives every retry a key of its own, and the same one after a restart", () => {
    const keyOf = (attempt: number, once = false) =>
      scheduledOccurrenceIdempotencyKey({
        taskId: "task_1",
        key: "nightly",
        once,
        scheduledFor: 1_700_000_000_000,
        fallbackExecutionId: `exec_${Math.random()}`,
        attempt,
      })
    expect(new Set([0, 1, 2].map((attempt) => keyOf(attempt))).size).toBe(3)
    expect(keyOf(1)).toBe("nightly:1700000000000:retry-1")
    expect(keyOf(1, true)).toBe("nightly:retry-1")
  })
})
