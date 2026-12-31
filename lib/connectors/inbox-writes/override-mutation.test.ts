/**
 * @jest-environment jsdom
 */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { registerConversationRunController } from "@/lib/connectors/live-steer"
import { imModePresetPatch } from "@/lib/connectors/composition/im-mode-presets"

import { getDb } from "@/lib/db/schema"
import {
  readForResolution,
  setStatus,
  upsertByConversationKey,
} from "@/lib/db/conversation-overrides"

import {
  CONVERSATION_OVERRIDE_MUTATION_KINDS,
  applyConversationOverrideMutation,
  applyOptimisticOverrideMutation,
  hasOverridePrecondition,
  conversationKeyOfMutation,
  decodeOverrideMutationClears,
  encodeOverrideMutationClears,
  isConversationOverrideMutation,
  type ConversationOverrideMutation,
} from "./override-mutation"

const KEY = "telegram:tg-1:555"
const SESSION = "s-1"

async function seedRow(): Promise<void> {
  await upsertByConversationKey({ conversationKey: KEY, sessionId: SESSION })
}

/** The append-only assignment trail rows for {@link KEY}, oldest first. */
async function assignmentEvents() {
  return getDb().conversationAssignmentEvents.where("conversationKey").equals(KEY).sortBy("at")
}

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

describe("conversationKeyOfMutation", () => {
  it("reads the key off every kind", () => {
    expect(conversationKeyOfMutation({ kind: "setPinned", conversationKey: KEY })).toBe(KEY)
    expect(
      conversationKeyOfMutation({
        kind: "upsert",
        input: { conversationKey: KEY, sessionId: SESSION },
      })
    ).toBe(KEY)
  })

  it("is undefined for values that are not mutations", () => {
    expect(conversationKeyOfMutation(null)).toBeUndefined()
    expect(conversationKeyOfMutation("nope")).toBeUndefined()
    expect(conversationKeyOfMutation({ kind: "upsert", input: {} })).toBeUndefined()
    expect(conversationKeyOfMutation({ kind: "setPinned" })).toBeUndefined()
  })
})

describe("isConversationOverrideMutation — wire validation", () => {
  it("accepts one well-formed value per kind", () => {
    const valid: ConversationOverrideMutation[] = [
      { kind: "upsert", input: { conversationKey: KEY, sessionId: SESSION } },
      { kind: "patch", conversationKey: KEY, patch: { pinned: true } },
      {
        kind: "configSection",
        adapterId: "tg-1",
        conversationKey: KEY,
        section: "behavior",
        patch: {},
      },
      { kind: "setStatus", conversationKey: KEY, status: "resolved" },
      { kind: "setStatus", conversationKey: KEY, status: "open", expectedStatus: "resolved" },
      { kind: "setStatus", conversationKey: KEY, status: "resolved", operationId: "op-1" },
      {
        kind: "setStatus",
        conversationKey: KEY,
        status: "resolved",
        expectedWait: { nextResponseDueAt: 5, slaInboundMessageId: "m" },
      },
      {
        kind: "setStatus",
        conversationKey: KEY,
        status: "open",
        expectedStatus: "resolved",
        expectedOperationId: "op-1",
      },
      { kind: "setAssignee", conversationKey: KEY, assignee: { kind: "human" } },
      { kind: "setAssignee", conversationKey: KEY, assignee: { kind: "human", id: "u1" } },
      { kind: "setAssignee", conversationKey: KEY, assignee: { kind: "character", id: "c1" } },
      { kind: "setAssignee", conversationKey: KEY, assignee: { kind: "team", id: "t1" } },
      { kind: "setAssignee", conversationKey: KEY, assignee: null },
      { kind: "addLabel", conversationKey: KEY, labelId: "l1" },
      { kind: "removeLabel", conversationKey: KEY, labelId: "l1" },
      { kind: "setPinned", conversationKey: KEY, pinned: true },
      { kind: "setArchived", conversationKey: KEY, archived: false },
      { kind: "delete", conversationKey: KEY },
    ]
    for (const mutation of valid) {
      expect(isConversationOverrideMutation(mutation)).toBe(true)
    }
    // Every kind in the union is covered by the fixtures above — otherwise a
    // new kind could ship with no wire validation at all.
    expect(new Set(valid.map((m) => m.kind)).size).toBe(CONVERSATION_OVERRIDE_MUTATION_KINDS.length)
  })

  it("rejects malformed values a hostile / stale client could send", () => {
    const invalid: unknown[] = [
      null,
      "setPinned",
      [],
      { kind: "nope", conversationKey: KEY },
      { kind: "setPinned", conversationKey: KEY }, // missing `pinned`
      { kind: "setPinned", conversationKey: KEY, pinned: "yes" },
      { kind: "setArchived", conversationKey: KEY, archived: 1 },
      { kind: "patch", conversationKey: KEY }, // missing `patch`
      { kind: "patch", conversationKey: KEY, patch: [] },
      { kind: "upsert", input: { conversationKey: KEY } }, // no sessionId
      { kind: "setStatus", conversationKey: KEY, status: "archived" },
      { kind: "setStatus", conversationKey: KEY, status: "open", expectedStatus: "archived" },
      { kind: "setStatus", conversationKey: KEY, status: "snoozed", snoozeUntil: "soon" },
      { kind: "setStatus", conversationKey: KEY, status: "resolved", operationId: 7 },
      { kind: "setStatus", conversationKey: KEY, status: "open", expectedOperationId: {} },
      { kind: "setStatus", conversationKey: KEY, status: "resolved", expectedWait: {} },
      { kind: "setStatus", conversationKey: KEY, status: "resolved", expectedWait: 5 },
      { kind: "configSection", conversationKey: KEY, patch: {}, section: "behavior" }, // no adapterId
      { kind: "configSection", adapterId: "a", conversationKey: KEY, patch: {}, section: "nope" },
      { kind: "setAssignee", conversationKey: KEY, assignee: { kind: "robot", id: "x" } },
      { kind: "setAssignee", conversationKey: KEY, assignee: { kind: "character" } },
      { kind: "setAssignee", conversationKey: KEY, assignee: { kind: "character", id: "   " } },
      { kind: "setAssignee", conversationKey: KEY, assignee: { kind: "team" } },
      { kind: "addLabel", conversationKey: KEY }, // missing labelId
      { kind: "delete" }, // missing key
    ]
    for (const value of invalid) {
      expect(isConversationOverrideMutation(value)).toBe(false)
    }
  })
})

describe("applyConversationOverrideMutation — host semantics", () => {
  it.each(["assistant", "delegate", "draft", "silent"] as const)(
    "only interrupts a live conversation when %s tightens the policy, including relayed writes",
    async (preset) => {
      const controller = new AbortController()
      const release = registerConversationRunController(KEY, controller)
      try {
        const mutation = overTheWire({
          kind: "upsert",
          input: { conversationKey: KEY, sessionId: SESSION, ...imModePresetPatch(preset) },
        })
        await applyConversationOverrideMutation(mutation)
        expect(controller.signal.aborted).toBe(preset === "draft" || preset === "silent")
      } finally {
        release()
      }
    }
  )
  it("upserts and patches", async () => {
    await applyConversationOverrideMutation({
      kind: "upsert",
      input: { conversationKey: KEY, sessionId: SESSION, pinned: true },
    })
    expect((await readForResolution(KEY))?.pinned).toBe(true)

    await applyConversationOverrideMutation({
      kind: "patch",
      conversationKey: KEY,
      patch: { archived: true },
    })
    const row = await readForResolution(KEY)
    expect(row?.archived).toBe(true)
    expect(row?.pinned).toBe(true)
  })

  it("sets status, labels, pin and archive through the real primitives", async () => {
    await seedRow()
    await applyConversationOverrideMutation({
      kind: "setStatus",
      conversationKey: KEY,
      status: "resolved",
    })
    expect((await readForResolution(KEY))?.status).toBe("resolved")

    await applyConversationOverrideMutation({
      kind: "addLabel",
      conversationKey: KEY,
      labelId: "l1",
    })
    await applyConversationOverrideMutation({
      kind: "addLabel",
      conversationKey: KEY,
      labelId: "l2",
    })
    expect((await readForResolution(KEY))?.labelIds).toEqual(["l1", "l2"])

    await applyConversationOverrideMutation({
      kind: "removeLabel",
      conversationKey: KEY,
      labelId: "l1",
    })
    expect((await readForResolution(KEY))?.labelIds).toEqual(["l2"])

    await applyConversationOverrideMutation({
      kind: "setPinned",
      conversationKey: KEY,
      pinned: true,
    })
    expect((await readForResolution(KEY))?.pinned).toBe(true)
    await applyConversationOverrideMutation({
      kind: "setArchived",
      conversationKey: KEY,
      archived: true,
    })
    expect((await readForResolution(KEY))?.archived).toBe(true)
  })

  it("creates the row when setPinned / setArchived land before it exists", async () => {
    // A thin client can pin a conversation whose override row was never
    // materialised on this host; the legacy primitives take a row id, so the
    // mutation has to fall back to a patch that creates it.
    const row = await applyConversationOverrideMutation({
      kind: "setPinned",
      conversationKey: KEY,
      pinned: true,
      sessionId: SESSION,
    })
    expect(row?.pinned).toBe(true)
    expect((await readForResolution(KEY))?.pinned).toBe(true)
  })

  it.each([undefined, "phone-1", "tablet-2"])(
    "keeps how it was assigned and on which device apart, in both records (E13, %s)",
    async (deviceId) => {
      await seedRow()
      await applyConversationOverrideMutation(
        {
          kind: "setAssignee",
          conversationKey: KEY,
          assignee: { kind: "human", id: "u9" },
          via: "manual",
          adapterId: "a1",
        },
        { deviceId }
      )
      const [event] = await assignmentEvents()
      expect(event?.fields?.via).toBe("manual")
      expect(event?.fields?.deviceId).toBe(deviceId)
      const audit = (await getDb().connectorAudit.toArray()).find(
        (entry) => entry.kind === "override.config_changed"
      )
      expect(audit?.fields).toMatchObject({ source: "assignment", via: "manual" })
      expect(audit?.fields?.deviceId).toBe(deviceId)
    }
  )

  it("records the device of a settings change made on one (E13)", async () => {
    await seedRow()
    await applyConversationOverrideMutation(
      {
        kind: "configSection",
        adapterId: "a1",
        conversationKey: KEY,
        section: "responder",
        patch: { characterId: "c1" },
      },
      { deviceId: "phone-1" }
    )
    const audit = (await getDb().connectorAudit.toArray()).at(-1)
    expect(audit?.fields).toMatchObject({ source: "mobile", deviceId: "phone-1" })
  })

  it("stamps the assignment trail with the device it came from", async () => {
    await seedRow()
    await applyConversationOverrideMutation(
      { kind: "setAssignee", conversationKey: KEY, assignee: { kind: "human", id: "u9" } },
      { deviceId: "phone-1" }
    )
    const row = await readForResolution(KEY)
    expect(row?.assignee).toEqual({ kind: "human", id: "u9" })
    // The append-only trail is what makes a phone-originated reassignment
    // attributable; the relay would be an anonymity hole without it.
    const events = await assignmentEvents()
    expect(events.map((e) => e.kind)).toEqual(["assigned"])
    expect(events[0]?.fields?.deviceId).toBe("phone-1")
    expect(events[0]?.fields?.to).toEqual({ kind: "human", id: "u9" })
  })

  it("accepts the UI's id-less human takeover payload on the host contract (F05)", async () => {
    await seedRow()
    await applyConversationOverrideMutation(
      { kind: "setAssignee", conversationKey: KEY, assignee: { kind: "human" } },
      { deviceId: "phone-1" }
    )
    const humanRow = await readForResolution(KEY)
    expect(humanRow?.assignee).toEqual({ kind: "human" })
    expect(humanRow?.engagement).toBe("human")
  })

  it("keeps the mutation's own `via` beside the device", async () => {
    await seedRow()
    await applyConversationOverrideMutation(
      {
        kind: "setAssignee",
        conversationKey: KEY,
        assignee: { kind: "team", id: "t1" },
        via: "sla-escalation",
      },
      { deviceId: "phone-1" }
    )
    const events = await assignmentEvents()
    expect(events[0]?.fields).toMatchObject({ via: "sla-escalation", deviceId: "phone-1" })
  })

  it("deletes the row", async () => {
    await seedRow()
    await applyConversationOverrideMutation({ kind: "delete", conversationKey: KEY })
    expect(await readForResolution(KEY)).toBeUndefined()
  })

  it("refuses a stale Undo once a reopen and a second Resolve replaced its operation (F10)", async () => {
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: SESSION,
      status: "snoozed",
      snoozeUntil: 10_000,
    })
    await applyConversationOverrideMutation({
      kind: "setStatus",
      conversationKey: KEY,
      status: "resolved",
      operationId: "op-first",
    })
    expect((await readForResolution(KEY))?.statusOperationId).toBe("op-first")
    // Fresh inbound reopens through the bare primitive, naming no operation.
    await setStatus(KEY, "open")
    expect((await readForResolution(KEY))?.statusOperationId).toBeUndefined()
    await applyConversationOverrideMutation({
      kind: "setStatus",
      conversationKey: KEY,
      status: "resolved",
      operationId: "op-second",
    })

    // The status value matches again; only the operation tells them apart.
    await expect(
      applyConversationOverrideMutation({
        kind: "setStatus",
        conversationKey: KEY,
        status: "snoozed",
        snoozeUntil: 10_000,
        expectedStatus: "resolved",
        expectedOperationId: "op-first",
      })
    ).rejects.toMatchObject({ code: "conversation_state_conflict" })
    let row = await readForResolution(KEY)
    expect(row?.status).toBe("resolved")
    expect(row?.statusOperationId).toBe("op-second")

    // The second Resolve's own Undo still applies.
    await applyConversationOverrideMutation({
      kind: "setStatus",
      conversationKey: KEY,
      status: "open",
      expectedStatus: "resolved",
      expectedOperationId: "op-second",
    })
    row = await readForResolution(KEY)
    expect(row?.status).toBe("open")
    expect(row?.statusOperationId).toBeUndefined()
  })

  // D07
  it("resolves only the wait the person was shown, on the Host and in the mirror", async () => {
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: SESSION,
      status: "open",
      nextResponseDueAt: 90_000,
      slaInboundMessageId: "m2",
    })
    const mutation = {
      kind: "setStatus" as const,
      conversationKey: KEY,
      status: "resolved" as const,
      expectedWait: { nextResponseDueAt: 60_000, slaInboundMessageId: "m1" },
    }
    expect(hasOverridePrecondition(mutation)).toBe(true)
    for (const apply of [applyConversationOverrideMutation, applyOptimisticOverrideMutation]) {
      await expect(apply(mutation)).rejects.toMatchObject({ code: "conversation_state_conflict" })
      expect((await readForResolution(KEY))?.status).toBe("open")
    }
    await applyOptimisticOverrideMutation({
      ...mutation,
      expectedWait: { nextResponseDueAt: 90_000, slaInboundMessageId: "m2" },
    })
    expect((await readForResolution(KEY))?.status).toBe("resolved")
  })
})

describe("applyOptimisticOverrideMutation — thin-client mirror", () => {
  it("mirrors only the named fields and writes no assignment trail", async () => {
    await seedRow()
    await applyOptimisticOverrideMutation({
      kind: "setAssignee",
      conversationKey: KEY,
      assignee: { kind: "human", id: "u9" },
    })
    const row = await readForResolution(KEY)
    expect(row?.assignee).toEqual({ kind: "human", id: "u9" })
    expect(row?.assigneeKind).toBe("human")
    // The host owns the trail; a mirror that wrote one would double-count
    // once the authoritative row syncs back.
    expect(await assignmentEvents()).toHaveLength(0)
  })

  it("skips rows it cannot create — the sync will materialise them", async () => {
    await applyOptimisticOverrideMutation({
      kind: "setPinned",
      conversationKey: "telegram:tg-1:absent",
      pinned: true,
    })
    expect(await readForResolution("telegram:tg-1:absent")).toBeUndefined()
  })

  it("creates the row when the mutation carries a sessionId", async () => {
    await applyOptimisticOverrideMutation({
      kind: "setPinned",
      conversationKey: KEY,
      pinned: true,
      sessionId: SESSION,
    })
    expect((await readForResolution(KEY))?.pinned).toBe(true)
  })

  it("is idempotent for label add / remove", async () => {
    await seedRow()
    await applyOptimisticOverrideMutation({ kind: "addLabel", conversationKey: KEY, labelId: "l1" })
    await applyOptimisticOverrideMutation({ kind: "addLabel", conversationKey: KEY, labelId: "l1" })
    expect((await readForResolution(KEY))?.labelIds).toEqual(["l1"])

    await applyOptimisticOverrideMutation({
      kind: "removeLabel",
      conversationKey: KEY,
      labelId: "l1",
    })
    await applyOptimisticOverrideMutation({
      kind: "removeLabel",
      conversationKey: KEY,
      labelId: "l1",
    })
    expect((await readForResolution(KEY))?.labelIds).toEqual([])
  })

  it("clears snoozeUntil when the status leaves `snoozed`", async () => {
    await seedRow()
    await applyOptimisticOverrideMutation({
      kind: "setStatus",
      conversationKey: KEY,
      status: "snoozed",
      snoozeUntil: 12_345,
    })
    expect((await readForResolution(KEY))?.snoozeUntil).toBe(12_345)

    await applyOptimisticOverrideMutation({
      kind: "setStatus",
      conversationKey: KEY,
      status: "open",
    })
    const row = await readForResolution(KEY)
    expect(row?.status).toBe("open")
    expect(row?.snoozeUntil).toBeUndefined()
  })

  it("deletes the mirror row", async () => {
    await seedRow()
    await applyOptimisticOverrideMutation({ kind: "delete", conversationKey: KEY })
    expect(await readForResolution(KEY)).toBeUndefined()
  })

  it("fences a stale Undo on the mirror after a status patch and a second Resolve (F10)", async () => {
    await seedRow()
    await applyOptimisticOverrideMutation({
      kind: "setStatus",
      conversationKey: KEY,
      status: "resolved",
      operationId: "op-first",
    })
    // A patch that writes `status` without an operation ends op-first's claim.
    await applyOptimisticOverrideMutation({
      kind: "patch",
      conversationKey: KEY,
      patch: { status: "open" },
    })
    expect((await readForResolution(KEY))?.statusOperationId).toBeUndefined()
    await applyOptimisticOverrideMutation({
      kind: "setStatus",
      conversationKey: KEY,
      status: "resolved",
      operationId: "op-second",
    })

    await expect(
      applyOptimisticOverrideMutation({
        kind: "setStatus",
        conversationKey: KEY,
        status: "open",
        expectedStatus: "resolved",
        expectedOperationId: "op-first",
      })
    ).rejects.toMatchObject({ code: "conversation_state_conflict" })
    expect((await readForResolution(KEY))?.statusOperationId).toBe("op-second")
  })

  it("never creates a mirror row for a fenced write (F10)", async () => {
    await applyOptimisticOverrideMutation({
      kind: "setStatus",
      conversationKey: KEY,
      status: "pending",
      sessionId: SESSION,
      expectedStatus: "open",
    })
    expect(await readForResolution(KEY)).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Wire-encoded clears
// ---------------------------------------------------------------------------

/** What the companion transport does to a payload: `JSON.stringify(args)`. */
function overTheWire<T extends ConversationOverrideMutation>(mutation: T): T {
  return JSON.parse(JSON.stringify(mutation)) as T
}

describe("override mutation clears survive the relay", () => {
  // `undefined` is how every override editor says "drop this field", and
  // `JSON.stringify` deletes such keys outright — so a relayed clear used to
  // reach the host missing entirely and `{...existing, ...patch}` kept the
  // stale value.
  it("loses an undefined clear when it is NOT encoded", () => {
    const raw: ConversationOverrideMutation = {
      kind: "upsert",
      input: { conversationKey: KEY, sessionId: SESSION, mode: "manual", autonomy: undefined },
    }
    expect("autonomy" in overTheWire(raw).input).toBe(false)
  })

  it("round-trips an undefined clear through JSON", () => {
    const raw: ConversationOverrideMutation = {
      kind: "upsert",
      input: { conversationKey: KEY, sessionId: SESSION, mode: "manual", autonomy: undefined },
    }
    const decoded = decodeOverrideMutationClears(overTheWire(encodeOverrideMutationClears(raw)))
    expect(decoded.kind).toBe("upsert")
    const input = (decoded as { input: Record<string, unknown> }).input
    expect("autonomy" in input).toBe(true)
    expect(input.autonomy).toBeUndefined()
    expect(input.mode).toBe("manual")
  })

  it("encodes clears inside a configSection patch too", () => {
    const raw: ConversationOverrideMutation = {
      kind: "configSection",
      adapterId: "tg-1",
      conversationKey: KEY,
      section: "behavior",
      patch: { trigger: undefined, a2uiEnabled: false },
    }
    const wire = overTheWire(encodeOverrideMutationClears(raw)) as {
      patch: Record<string, unknown>
    }
    expect(wire.patch.trigger).toBeNull()
    expect(wire.patch.a2uiEnabled).toBe(false)
    const decoded = decodeOverrideMutationClears(
      wire as unknown as ConversationOverrideMutation
    ) as { patch: Record<string, unknown> }
    expect("trigger" in decoded.patch).toBe(true)
    expect(decoded.patch.trigger).toBeUndefined()
  })

  // `setAssignee` carries `assignee: null` as a REAL value ("unassign"), and it
  // lives at the mutation level rather than inside a column patch — so the
  // encoding must not touch it in either direction.
  it("leaves a mutation-level null alone", () => {
    const unassign: ConversationOverrideMutation = {
      kind: "setAssignee",
      conversationKey: KEY,
      assignee: null,
    }
    expect(encodeOverrideMutationClears(unassign)).toEqual(unassign)
    expect(decodeOverrideMutationClears(unassign)).toEqual(unassign)
  })

  it("returns the same object when there is nothing to encode", () => {
    const plain: ConversationOverrideMutation = {
      kind: "patch",
      conversationKey: KEY,
      patch: { mode: "auto" },
    }
    expect(encodeOverrideMutationClears(plain)).toBe(plain)
    expect(decodeOverrideMutationClears(plain)).toBe(plain)
  })

  it("applies a relayed clear to the row, exactly as a local one would", async () => {
    await seedRow()
    await applyConversationOverrideMutation({
      kind: "patch",
      conversationKey: KEY,
      patch: { mode: "auto", autonomy: "act" },
    })
    expect((await readForResolution(KEY))?.autonomy).toBe("act")

    const relayed = overTheWire(
      encodeOverrideMutationClears({
        kind: "patch",
        conversationKey: KEY,
        patch: { mode: "manual", autonomy: undefined },
      })
    )
    await applyConversationOverrideMutation(relayed)
    const row = await readForResolution(KEY)
    expect(row?.mode).toBe("manual")
    expect(row?.autonomy).toBeUndefined()
  })
})

describe("shared session list preference writes", () => {
  it.each([applyConversationOverrideMutation, applyOptimisticOverrideMutation])(
    "writes and clears canonical metadata for the exact IM session",
    async (apply) => {
      const db = getDb()
      const binding = {
        platform: "telegram",
        adapterId: "tg-1",
        conversationKey: KEY,
        conversationRef: { platform: "telegram", adapterId: "tg-1" },
      }
      await db.sessions.bulkAdd([
        {
          id: SESSION,
          title: "Target",
          kind: "direct",
          platformBinding: binding,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "other",
          title: "Sibling",
          kind: "direct",
          platformBinding: binding,
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      await apply({
        kind: "upsert",
        input: { conversationKey: KEY, sessionId: SESSION, pinned: true, archived: true },
      })
      expect(await db.sessions.get(SESSION)).toMatchObject({
        pinned: true,
        archivedAt: expect.any(Number),
      })
      expect(await db.sessions.get("other")).not.toHaveProperty("archivedAt")
      expect(await readForResolution(KEY)).not.toHaveProperty("pinned")
      await apply({
        kind: "upsert",
        input: { conversationKey: KEY, sessionId: SESSION, pinned: undefined, archived: undefined },
      })
      expect((await db.sessions.get(SESSION))?.pinned).toBe(false)
      expect(await db.sessions.get(SESSION)).not.toHaveProperty("archivedAt")
    }
  )

  it("aborts in-flight conversation run controllers when an override tightens responder mode (F1)", async () => {
    const { __resetConversationRunControllersForTesting, registerConversationRunController } =
      await import("@/lib/connectors/live-steer")
    __resetConversationRunControllersForTesting()
    await seedRow()

    const cKeep = new AbortController()
    const unregisterKeep = registerConversationRunController(KEY, cKeep)
    await applyConversationOverrideMutation({
      kind: "addLabel",
      conversationKey: KEY,
      labelId: "vip",
      sessionId: SESSION,
    })
    expect(cKeep.signal.aborted).toBe(false)

    await applyConversationOverrideMutation({
      kind: "patch",
      conversationKey: KEY,
      sessionId: SESSION,
      patch: { autonomy: "observe", engagement: "human", mode: "manual" },
    })
    expect(cKeep.signal.aborted).toBe(true)
    unregisterKeep()
  })
})
