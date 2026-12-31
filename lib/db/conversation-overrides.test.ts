/**
 * Tests for lib/db/conversation-overrides.ts — per-conversation settings CRUD.
 */

import {
  upsertByConversationKey,
  readForResolution,
  deleteByConversationKey,
  patchConversationOverride,
  updateConversationConfigSection,
  setPinned,
  setArchived,
  setQQDeveloperAdminGroup,
  setGroupAutoSpeakPolicy,
  effectiveStatus,
  isOverdue,
  setStatus,
  wakeSnoozedConversations,
  setAssignee,
  addLabel,
  removeLabel,
  setSlaDue,
  markResponded,
  clearAssignmentRoutingMarker,
  ASSIGNMENT_ROUTING_MARKER_CLEAR,
  ConversationStateConflictError,
  deleteMirroredConversationOverrides,
  putMirroredConversationOverrides,
  recordEscalation,
  unansweredMessages,
  slaWaitOf,
  type SlaWait,
} from "./conversation-overrides"
import { listAssignmentEvents } from "./conversation-assignment-events"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

function baseInput() {
  return {
    conversationKey: "telegram:adp_1:chat_123",
    sessionId: "sess_abc",
    mode: "auto" as const,
  }
}

describe("conversation-overrides", () => {
  it("upsertByConversationKey creates a new row", async () => {
    const row = await upsertByConversationKey(baseInput())
    expect(row.id).toMatch(/^cov_/)
    expect(row.conversationKey).toBe("telegram:adp_1:chat_123")
    expect(row.sessionId).toBe("sess_abc")
    expect(row.createdAt).toBeGreaterThan(0)
    expect(row.updatedAt).toBe(row.createdAt)
  })

  it("upsertByConversationKey is idempotent — same key returns same id", async () => {
    const first = await upsertByConversationKey(baseInput())
    const second = await upsertByConversationKey({ ...baseInput(), mode: "manual" })
    expect(second.id).toBe(first.id)
    expect(second.mode).toBe("manual")
  })

  it("upsertByConversationKey bumps updatedAt on re-upsert", async () => {
    const first = await upsertByConversationKey(baseInput())
    await new Promise((r) => setTimeout(r, 2))
    const second = await upsertByConversationKey(baseInput())
    expect(second.updatedAt).toBeGreaterThan(first.updatedAt)
  })

  it("readForResolution returns the row for a key", async () => {
    await upsertByConversationKey(baseInput())
    const found = await readForResolution("telegram:adp_1:chat_123")
    expect(found).toBeDefined()
    expect(found?.conversationKey).toBe("telegram:adp_1:chat_123")
  })

  it("readForResolution returns undefined for unknown key", async () => {
    expect(await readForResolution("unknown:key")).toBeUndefined()
  })

  it("deleteByConversationKey removes the row and tombstones its id and key for paired clients", async () => {
    const row = await upsertByConversationKey(baseInput())
    const other = await upsertByConversationKey({
      ...baseInput(),
      conversationKey: "telegram:adp_1:chat_456",
    })

    expect(await deleteByConversationKey(row.conversationKey)).toBe(true)

    expect(await readForResolution(row.conversationKey)).toBeUndefined()
    expect(await readForResolution(other.conversationKey)).toBeDefined()
    const tombstones = await getDb()
      .syncTombstones.where("table")
      .equals("conversationOverrides")
      .toArray()
    expect(tombstones.map((tombstone) => tombstone.id).sort()).toEqual(
      [row.id, row.conversationKey].sort()
    )
    expect(new Set(tombstones.map((tombstone) => tombstone.deletedAt)).size).toBe(1)
  })

  it("deleteByConversationKey is a no-op without a tombstone for an unknown key", async () => {
    expect(await deleteByConversationKey("unknown:key")).toBe(false)
    expect(
      await getDb().syncTombstones.where("table").equals("conversationOverrides").count()
    ).toBe(0)
  })

  describe("patchConversationOverride", () => {
    it("creates the row (with sessionId) and applies the patch", async () => {
      const row = await patchConversationOverride(
        "telegram:adp_1:chat_777",
        { reasoningOverride: "high", squadId: "team_a" },
        "sess_new"
      )
      expect(row.id).toMatch(/^cov_/)
      expect(row.sessionId).toBe("sess_new")
      expect(row.reasoningOverride).toBe("high")
      expect(row.squadId).toBe("team_a")
    })

    it("merges into an existing row without a sessionId and bumps updatedAt", async () => {
      const created = await upsertByConversationKey(baseInput())
      await new Promise((r) => setTimeout(r, 2))
      const patched = await patchConversationOverride("telegram:adp_1:chat_123", {
        approvalMode: "yolo",
        proactivePush: true,
      })
      expect(patched.id).toBe(created.id)
      expect(patched.mode).toBe("auto") // untouched
      expect(patched.approvalMode).toBe("yolo")
      expect(patched.proactivePush).toBe(true)
      expect(patched.updatedAt).toBeGreaterThan(created.updatedAt)
    })

    it("throws when the row is absent and no sessionId is supplied", async () => {
      await expect(
        patchConversationOverride("telegram:adp_1:absent", { activeSessionId: "s1" })
      ).rejects.toThrow(/no sessionId/)
    })

    it("sets activeSessionId for /switch", async () => {
      await upsertByConversationKey(baseInput())
      const patched = await patchConversationOverride("telegram:adp_1:chat_123", {
        activeSessionId: "sess_switched",
      })
      expect(patched.activeSessionId).toBe("sess_switched")
    })

    it("keeps both of two changes made at once", async () => {
      const key = "telegram:adp_1:chat_123"
      await upsertByConversationKey({ ...baseInput(), proactivePush: true })
      // One device withdraws the permission while another binds a project.
      await Promise.all([
        patchConversationOverride(key, { proactivePush: undefined }),
        patchConversationOverride(key, { issueProjectId: "project-1" }),
        upsertByConversationKey({ conversationKey: key, sessionId: "sess_1", muted: true }),
      ])
      const row = await readForResolution(key)
      expect(row).toMatchObject({ issueProjectId: "project-1", muted: true })
      expect(row?.proactivePush).toBeUndefined()
    })

    it("makes one row when two first changes meet", async () => {
      const key = "telegram:adp_1:fresh"
      await Promise.all([
        patchConversationOverride(key, { muted: true }, "sess_1"),
        patchConversationOverride(key, { pinned: true }, "sess_1"),
      ])
      expect(
        await getDb().conversationOverrides.where("conversationKey").equals(key).toArray()
      ).toMatchObject([{ muted: true, pinned: true, sessionId: "sess_1" }])
    })

    it("binds and clears workflowId for /workflow", async () => {
      await upsertByConversationKey(baseInput())
      const bound = await patchConversationOverride("telegram:adp_1:chat_123", {
        workflowId: "wf_n",
      })
      expect(bound.workflowId).toBe("wf_n")
      const cleared = await patchConversationOverride("telegram:adp_1:chat_123", {
        workflowId: undefined,
      })
      expect(cleared.workflowId).toBeUndefined()
    })
  })

  it("atomically saves a configuration section and audit metadata", async () => {
    await upsertByConversationKey({
      conversationKey: "telegram:adp_1:chat_999",
      sessionId: "sess_999",
    })
    const row = await updateConversationConfigSection({
      adapterId: "adp_1",
      conversationKey: "telegram:adp_1:chat_999",
      sessionId: "sess_999",
      section: "responder",
      patch: { workflowId: "wf_prod", squadDisabled: true },
    })
    expect(row).toMatchObject({ workflowId: "wf_prod", squadDisabled: true })
    const audit = await getDb()
      .connectorAudit.where("adapterId")
      .equals("adp_1")
      .filter((entry) => entry.conversationKey === "telegram:adp_1:chat_999")
      .first()
    expect(audit).toMatchObject({
      adapterId: "adp_1",
      kind: "override.config_changed",
      fields: {
        scope: "conversation",
        section: "responder",
        changedKeys: ["squadDisabled", "workflowId"],
        source: "inbox",
      },
    })
  })

  it("setPinned sets pinned=true and bumps updatedAt", async () => {
    const row = await upsertByConversationKey(baseInput())
    await new Promise((r) => setTimeout(r, 2))
    await setPinned(row.id, true)
    const updated = await getDb().conversationOverrides.get(row.id)
    expect(updated?.pinned).toBe(true)
    expect(updated?.updatedAt).toBeGreaterThan(row.updatedAt)
  })

  it("setPinned sets pinned=false (unpin)", async () => {
    const row = await upsertByConversationKey(baseInput())
    await setPinned(row.id, true)
    await setPinned(row.id, false)
    const updated = await getDb().conversationOverrides.get(row.id)
    expect(updated?.pinned).toBe(false)
  })

  it("setArchived sets archived=true", async () => {
    const row = await upsertByConversationKey(baseInput())
    await setArchived(row.id, true)
    const updated = await getDb().conversationOverrides.get(row.id)
    expect(updated?.archived).toBe(true)
  })

  it("setArchived sets archived=false", async () => {
    const row = await upsertByConversationKey(baseInput())
    await setArchived(row.id, true)
    await setArchived(row.id, false)
    const updated = await getDb().conversationOverrides.get(row.id)
    expect(updated?.archived).toBe(false)
  })

  it("optional fields (characterId, trigger, lastReadAt) round-trip", async () => {
    const row = await upsertByConversationKey({
      ...baseInput(),
      characterId: "char_1",
      lastReadAt: 12345,
    })
    expect(row.characterId).toBe("char_1")
    expect(row.lastReadAt).toBe(12345)
  })

  // ── v43 / ADR-0026 — built-in skill gating fields ─────────────────
  it("allowedBuiltInSkillIds: string[] round-trips", async () => {
    const row = await upsertByConversationKey({
      ...baseInput(),
      allowedBuiltInSkillIds: ["lark.calendar.list_events", "lark.doc.search"],
    })
    expect(row.allowedBuiltInSkillIds).toEqual(["lark.calendar.list_events", "lark.doc.search"])
  })

  it("allowedBuiltInSkillIds: 'all' sentinel round-trips", async () => {
    const row = await upsertByConversationKey({
      ...baseInput(),
      allowedBuiltInSkillIds: "all",
    })
    expect(row.allowedBuiltInSkillIds).toBe("all")
  })

  it("allowedBuiltInSkillIds: [] (block-all) round-trips", async () => {
    const row = await upsertByConversationKey({
      ...baseInput(),
      allowedBuiltInSkillIds: [],
    })
    expect(row.allowedBuiltInSkillIds).toEqual([])
  })

  it("requireHitlForWrites: false round-trips (default-allow channel)", async () => {
    const row = await upsertByConversationKey({
      ...baseInput(),
      requireHitlForWrites: false,
    })
    expect(row.requireHitlForWrites).toBe(false)
  })

  it("requireHitlForWrites: true round-trips", async () => {
    const row = await upsertByConversationKey({
      ...baseInput(),
      requireHitlForWrites: true,
    })
    expect(row.requireHitlForWrites).toBe(true)
  })

  it("v43 gate fields preserved across upsert that touches unrelated fields", async () => {
    const first = await upsertByConversationKey({
      ...baseInput(),
      allowedBuiltInSkillIds: ["lark.task.list"],
      requireHitlForWrites: false,
    })
    const second = await upsertByConversationKey({
      ...baseInput(),
      mode: "manual",
      allowedBuiltInSkillIds: first.allowedBuiltInSkillIds,
      requireHitlForWrites: first.requireHitlForWrites,
    })
    expect(second.id).toBe(first.id)
    expect(second.allowedBuiltInSkillIds).toEqual(["lark.task.list"])
    expect(second.requireHitlForWrites).toBe(false)
  })
})

describe("conversation-overrides — CRM (v83)", () => {
  const KEY = "discord:adp_1:ch_crm"

  it("effectiveStatus defaults a missing/absent status to open", async () => {
    expect(effectiveStatus(undefined)).toBe("open")
    const row = await upsertByConversationKey({ conversationKey: KEY, sessionId: "s1" })
    expect(effectiveStatus(row)).toBe("open")
  })

  it("setStatus auto-creates the row, persists status, and emits a trail entry", async () => {
    await setStatus(KEY, "resolved", { sessionId: "s1" })
    const row = await readForResolution(KEY)
    expect(row?.status).toBe("resolved")
    const trail = await listAssignmentEvents(KEY)
    expect(trail.at(-1)).toMatchObject({ kind: "status.resolved" })
  })

  it("setStatus throws when the row is absent and no sessionId is given", async () => {
    await expect(setStatus("never:seen", "pending")).rejects.toThrow(/sessionId/)
  })

  it("setStatus does not emit a trail entry when the status is unchanged", async () => {
    await upsertByConversationKey({ conversationKey: KEY, sessionId: "s1", status: "open" })
    await setStatus(KEY, "open", { sessionId: "s1" })
    expect(await listAssignmentEvents(KEY)).toHaveLength(0)
  })

  it("snooze stores snoozeUntil and wakeSnoozedConversations reopens elapsed ones", async () => {
    await setStatus(KEY, "snoozed", { sessionId: "s1", snoozeUntil: 1000 })
    expect((await readForResolution(KEY))?.snoozeUntil).toBe(1000)

    const wokeNone = await wakeSnoozedConversations(500)
    expect(wokeNone).toBe(0)
    expect((await readForResolution(KEY))?.status).toBe("snoozed")

    const woke = await wakeSnoozedConversations(2000)
    expect(woke).toBe(1)
    const row = await readForResolution(KEY)
    expect(row?.status).toBe("open")
    expect(row?.snoozeUntil).toBeUndefined()
  })

  it.each([
    {
      name: "a newer Resolve",
      interleaved: { status: "resolved" as const, snoozeUntil: undefined },
      expected: { status: "resolved", snoozeUntil: undefined },
    },
    {
      name: "an extended Snooze",
      interleaved: { status: "snoozed" as const, snoozeUntil: 5000 },
      expected: { status: "snoozed", snoozeUntil: 5000 },
    },
  ])(
    "wakeSnoozedConversations preserves $name written between its scan and its update (F07)",
    async ({ interleaved, expected }) => {
      const seeded = await upsertByConversationKey({
        conversationKey: KEY,
        sessionId: "s1",
        status: "snoozed",
        snoozeUntil: 1000,
      })
      const table = getDb().conversationOverrides
      type OverrideWhereClause = import("dexie").WhereClause<
        import("./connector-types").ConversationOverrideRow,
        string,
        import("./connector-types").ConversationOverrideRow
      >
      const origWhere = table.where.bind(table) as unknown as (index: string) => OverrideWhereClause
      let injected = false
      jest
        .spyOn(table as unknown as { where: (index: string) => OverrideWhereClause }, "where")
        .mockImplementation((indexName: string) => {
          const clause = origWhere(indexName)
          if (indexName === "status" && !injected) {
            injected = true
            const origEquals = clause.equals.bind(clause)
            clause.equals = (val: import("dexie").IndexableType) => {
              const coll = origEquals(val)
              // Bind the collection's own method BEFORE replacing it; a closure
              // over `coll.toArray` would call the replacement and recurse.
              const origToArray = coll.toArray.bind(coll)
              const mutable = coll as unknown as { toArray: typeof origToArray }
              // The scan returns the expired snapshot; the competing write lands
              // inside the sweep's transaction before the compare-and-swap.
              mutable.toArray = (() =>
                origToArray().then((rows) =>
                  table.update(seeded.id, interleaved).then(() => rows)
                )) as typeof origToArray
              return coll
            }
          }
          return clause
        })
      try {
        const woke = await wakeSnoozedConversations(2000)
        expect(injected).toBe(true)
        expect(woke).toBe(0)
        const row = await readForResolution(KEY)
        expect(row?.status).toBe(expected.status)
        expect(row?.snoozeUntil).toBe(expected.snoozeUntil)
      } finally {
        jest.restoreAllMocks()
      }
    }
  )

  it("setStatus enforces expectedStatus so a stale Undo cannot overwrite a reopened conversation (F10)", async () => {
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      status: "snoozed",
      snoozeUntil: 10_000,
    })
    await setStatus(KEY, "resolved")
    // Inbound bus reopens the conversation on fresh message.
    await setStatus(KEY, "open")
    await expect(
      setStatus(KEY, "snoozed", { snoozeUntil: 10_000, expectedStatus: "resolved" })
    ).rejects.toMatchObject({ code: "conversation_state_conflict" })
    expect((await readForResolution(KEY))?.status).toBe("open")
  })

  it("setStatus refuses an Undo whose Resolve was followed by a reopen and a second Resolve (F10)", async () => {
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      status: "snoozed",
      snoozeUntil: 10_000,
    })
    await setStatus(KEY, "resolved", { operationId: "op-first" })
    await setStatus(KEY, "open") // fresh inbound reopens, naming no operation
    await setStatus(KEY, "resolved", { operationId: "op-second" })

    // `expectedStatus` alone would pass: the value is `resolved` again.
    await expect(
      setStatus(KEY, "snoozed", {
        snoozeUntil: 10_000,
        expectedStatus: "resolved",
        expectedOperationId: "op-first",
      })
    ).rejects.toMatchObject({ code: "conversation_state_conflict" })
    const row = await readForResolution(KEY)
    expect(row?.status).toBe("resolved")
    expect(row?.statusOperationId).toBe("op-second")
  })

  // D07: a second message arrived, and the first one's "resolved" closed it unseen.
  it("setStatus refuses once something else waits than the person was shown", async () => {
    const shown = { nextResponseDueAt: 60_000, slaInboundMessageId: "m1" }
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      status: "open",
      nextResponseDueAt: 90_000,
      slaInboundMessageId: "m2",
    })
    await expect(setStatus(KEY, "resolved", { expectedWait: shown })).rejects.toMatchObject({
      code: "conversation_state_conflict",
    })
    expect((await readForResolution(KEY))?.status).toBe("open")

    await patchConversationOverride(KEY, { ...shown, escalatedAt: 61_000 })
    await setStatus(KEY, "resolved", { expectedWait: shown })
    expect((await readForResolution(KEY))?.status).toBe("resolved")
  })

  it("every status write that names no operation ends the previous one's claim (F10)", async () => {
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      status: "snoozed",
      snoozeUntil: 1000,
      statusOperationId: "op-snooze",
    })
    expect(await wakeSnoozedConversations(2000)).toBe(1)
    expect((await readForResolution(KEY))?.statusOperationId).toBeUndefined()

    await setStatus(KEY, "resolved", { operationId: "op-resolve" })
    await patchConversationOverride(KEY, { status: "open" })
    expect((await readForResolution(KEY))?.statusOperationId).toBeUndefined()

    await setStatus(KEY, "resolved", { operationId: "op-resolve-2" })
    await upsertByConversationKey({ conversationKey: KEY, sessionId: "s1", status: "pending" })
    expect((await readForResolution(KEY))?.statusOperationId).toBeUndefined()

    // A write that does not touch `status` keeps the operation's claim.
    await setStatus(KEY, "resolved", { operationId: "op-resolve-3" })
    await patchConversationOverride(KEY, { pinned: true })
    expect((await readForResolution(KEY))?.statusOperationId).toBe("op-resolve-3")
  })

  it("setAssignee emits assigned → reassigned → unassigned and mirrors assigneeKind", async () => {
    await setAssignee(KEY, { kind: "character", id: "char-1" }, { sessionId: "s1" })
    let row = await readForResolution(KEY)
    expect(row?.assigneeKind).toBe("character")

    await setAssignee(KEY, { kind: "team", id: "team-1" }, { sessionId: "s1" })
    await setAssignee(KEY, null, { sessionId: "s1" })
    row = await readForResolution(KEY)
    expect(row?.assignee).toBeUndefined()
    expect(row?.assigneeKind).toBeUndefined()

    const kinds = (await listAssignmentEvents(KEY)).map((e) => e.kind)
    expect(kinds).toEqual(["assigned", "reassigned", "unassigned"])
  })

  it("addLabel / removeLabel are idempotent and emit label events", async () => {
    await addLabel(KEY, "lbl-1", "s1")
    await addLabel(KEY, "lbl-1", "s1") // no-op
    await addLabel(KEY, "lbl-2", "s1")
    expect((await readForResolution(KEY))?.labelIds).toEqual(["lbl-1", "lbl-2"])

    await removeLabel(KEY, "lbl-1", "s1")
    await removeLabel(KEY, "lbl-1", "s1") // no-op
    expect((await readForResolution(KEY))?.labelIds).toEqual(["lbl-2"])

    const kinds = (await listAssignmentEvents(KEY)).map((e) => e.kind)
    expect(kinds).toEqual(["label.added", "label.added", "label.removed"])
  })

  it("preserves both labels and exact audit parity under concurrent addLabel / removeLabel calls (F06)", async () => {
    const CKEY = "discord:adp_1:ch_concurrent_labels"
    await Promise.all([addLabel(CKEY, "alpha", "s1"), addLabel(CKEY, "beta", "s1")])
    expect((await readForResolution(CKEY))?.labelIds?.toSorted()).toEqual(["alpha", "beta"])
    const addedEvents = (await listAssignmentEvents(CKEY)).filter((e) => e.kind === "label.added")
    expect(addedEvents).toHaveLength(2)

    await Promise.all([addLabel(CKEY, "gamma", "s1"), removeLabel(CKEY, "alpha", "s1")])
    expect((await readForResolution(CKEY))?.labelIds?.toSorted()).toEqual(["beta", "gamma"])
  })

  it("only settles the currently outstanding occurrence", async () => {
    await setSlaDue(KEY, { nextResponseDueAt: 20, slaInboundMessageId: "B" }, "s1")
    await markResponded(KEY, 10, "A")
    expect((await readForResolution(KEY))?.nextResponseDueAt).toBe(20)
    await markResponded(KEY, 11, "B")
    expect((await readForResolution(KEY))?.nextResponseDueAt).toBeUndefined()
  })

  it("setSlaDue sets timers and markResponded clears next + stamps first response once", async () => {
    await setSlaDue(KEY, { firstResponseDueAt: 100, nextResponseDueAt: 200 }, "s1")
    let row = await readForResolution(KEY)
    expect(row).toMatchObject({ firstResponseDueAt: 100, nextResponseDueAt: 200 })

    await markResponded(KEY, 150)
    row = await readForResolution(KEY)
    expect(row?.nextResponseDueAt).toBeUndefined()
    expect(row?.firstRespondedAt).toBe(150)

    // A later response does not overwrite firstRespondedAt.
    await setSlaDue(KEY, { nextResponseDueAt: 300 }, "s1")
    await markResponded(KEY, 400)
    expect((await readForResolution(KEY))?.firstRespondedAt).toBe(150)
  })

  it("times the earliest unanswered message, however often the customer asks again", async () => {
    const waiting = async () => unansweredMessages(await readForResolution(KEY))
    await setSlaDue(KEY, { nextResponseDueAt: 100, slaInboundMessageId: "A" }, "s1")
    await setSlaDue(KEY, { nextResponseDueAt: 200, slaInboundMessageId: "B" })
    await setSlaDue(KEY, { nextResponseDueAt: 300, slaInboundMessageId: "C" })
    // Taken up again after a restart: it waits already.
    await setSlaDue(KEY, { nextResponseDueAt: 400, slaInboundMessageId: "B" })
    expect(await readForResolution(KEY)).toMatchObject({
      nextResponseDueAt: 100,
      slaInboundMessageId: "A",
    })
    expect((await waiting()).map((message) => message.messageId)).toEqual(["A", "B", "C"])

    // A late receipt for the first says nothing about the ones after it.
    await markResponded(KEY, 150, "A")
    expect(await readForResolution(KEY)).toMatchObject({
      nextResponseDueAt: 200,
      slaInboundMessageId: "B",
    })
    await markResponded(KEY, 160, "A")
    expect(await waiting()).toHaveLength(2)
    // An answer to the last one answers what was asked before it.
    await markResponded(KEY, 170, "C")
    const row = await readForResolution(KEY)
    expect(await waiting()).toEqual([])
    expect(row?.nextResponseDueAt).toBeUndefined()
    expect(row?.slaFollowUps).toBeUndefined()
    expect(row?.firstRespondedAt).toBe(150)
  })

  it("keeps the first and the latest of a very long wait", async () => {
    await setSlaDue(KEY, { nextResponseDueAt: 1, slaInboundMessageId: "m1" }, "s1")
    for (let n = 2; n <= 130; n++)
      await setSlaDue(KEY, { nextResponseDueAt: n, slaInboundMessageId: `m${n}` })
    const waiting = unansweredMessages(await readForResolution(KEY))
    expect(waiting).toHaveLength(101)
    expect([waiting[0]!.messageId, waiting.at(-1)!.messageId]).toEqual(["m1", "m130"])
  })

  it("starts a new wait for the message that reopens a resolved conversation only", async () => {
    await setSlaDue(KEY, { nextResponseDueAt: 100, slaInboundMessageId: "A" }, "s1")
    await setStatus(KEY, "resolved")
    // Undo: the old wait goes on.
    await setStatus(KEY, "open")
    expect((await readForResolution(KEY))?.nextResponseDueAt).toBe(100)
    await setStatus(KEY, "resolved")
    await setStatus(KEY, "open", { newMessage: true })
    await setSlaDue(KEY, { nextResponseDueAt: 900, slaInboundMessageId: "B" })
    expect(await readForResolution(KEY)).toMatchObject({
      nextResponseDueAt: 900,
      slaInboundMessageId: "B",
    })
    // Snoozed is put off, not answered.
    await setStatus(KEY, "snoozed")
    await setStatus(KEY, "open", { newMessage: true })
    expect((await readForResolution(KEY))?.nextResponseDueAt).toBe(900)
  })

  it("restarts the escalation chain for the next unanswered message only", async () => {
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      nextResponseDueAt: 100,
      slaInboundMessageId: "A",
      escalatedStep: 1,
      escalatedAt: 90,
    })
    await setSlaDue(KEY, { nextResponseDueAt: 100, slaInboundMessageId: "A" })
    expect(await readForResolution(KEY)).toMatchObject({ escalatedStep: 1, escalatedAt: 90 })
    await setSlaDue(KEY, { nextResponseDueAt: 200, slaInboundMessageId: "B" })
    expect(await readForResolution(KEY)).toMatchObject({ escalatedStep: 1, escalatedAt: 90 })
    await markResponded(KEY, 150, "A")
    const row = await readForResolution(KEY)
    expect(row).toMatchObject({ nextResponseDueAt: 200, slaInboundMessageId: "B" })
    expect(row?.escalatedStep).toBeUndefined()
    expect(row?.escalatedAt).toBeUndefined()
  })

  describe("writes bound to one overdue wait", () => {
    const seed = () =>
      upsertByConversationKey({
        conversationKey: KEY,
        sessionId: "s1",
        mode: "auto",
        nextResponseDueAt: 100,
        slaInboundMessageId: "A",
        escalatedStep: 0,
      })
    const writes: Array<[string, (wait: SlaWait) => Promise<unknown>]> = [
      [
        "setAssignee",
        (expectedSlaWait) =>
          setAssignee(KEY, { kind: "human" }, { sessionId: "s1", expectedSlaWait }),
      ],
      [
        "updateConversationConfigSection",
        (expectedSlaWait) =>
          updateConversationConfigSection({
            adapterId: "adp",
            conversationKey: KEY,
            sessionId: "s1",
            section: "behavior",
            patch: { mode: "manual" },
            expectedSlaWait,
          }),
      ],
    ]

    it.each(writes)("%s applies while the wait is open", async (_name, write) => {
      await write(slaWaitOf(await seed()))
      expect(await readForResolution(KEY)).toMatchObject({ mode: "manual" })
    })

    it.each(writes)("%s writes nothing for a wait that ended", async (_name, write) => {
      const wait = slaWaitOf(await seed())
      const endings = [
        () => markResponded(KEY, 150, "A"),
        () => setStatus(KEY, "resolved"),
        () => setStatus(KEY, "snoozed"),
        () => getDb().conversationOverrides.clear(),
      ]
      for (const end of endings) {
        await getDb().conversationOverrides.clear()
        await seed()
        await end()
        const before = await readForResolution(KEY)
        await expect(write(wait)).rejects.toThrow(ConversationStateConflictError)
        expect(await readForResolution(KEY)).toEqual(before)
      }
      expect(await getDb().connectorAudit.count()).toBe(0)
    })

    it("recordEscalation counts a step once, and only for the open wait", async () => {
      const wait = slaWaitOf(await seed())
      const action = { step: 1, index: 0, type: "notify" as const, attempts: 1, at: 500 }
      const failed = { ...action, index: 1, type: "urgent" as const, failure: "adapter_offline" }
      const fired = { step: 1, actions: [action, failed] }
      expect(await recordEscalation(KEY, wait, fired, 500)).toBe(true)
      expect(await readForResolution(KEY)).toMatchObject({
        escalatedStep: 1,
        escalatedAt: 500,
        escalationActions: [action, failed],
      })
      // The same chain read before that step no longer matches.
      expect(await recordEscalation(KEY, wait, fired, 600)).toBe(false)

      // Another try replaces what the action came to, and nothing else.
      const now = { ...wait, escalatedStep: 1 }
      const done = { ...failed, attempts: 2, at: 700, failure: undefined }
      expect(await recordEscalation(KEY, now, { actions: [done] }, 700)).toBe(true)
      expect(await readForResolution(KEY)).toMatchObject({
        escalatedStep: 1,
        escalatedAt: 500,
        escalationActions: [action, done],
      })

      await markResponded(KEY, 700, "A")
      expect(await recordEscalation(KEY, now, { step: 2, actions: [] }, 800)).toBe(false)
      const row = await readForResolution(KEY)
      expect(row?.escalatedStep).toBeUndefined()
      expect(row?.escalationActions).toBeUndefined()
      expect(await recordEscalation("absent:key", wait, fired)).toBe(false)
    })
  })

  describe("a mirror of a paired Host's rows", () => {
    it("lets the Host's row take the place of a local one under another id", async () => {
      const local = await upsertByConversationKey({
        conversationKey: KEY,
        sessionId: "s1",
        mode: "manual",
      })
      const other = await upsertByConversationKey({ conversationKey: "k:other", sessionId: "s2" })
      const host = { ...local, id: "cov_host", mode: "draft" as const }
      await putMirroredConversationOverrides([host])
      await putMirroredConversationOverrides([host])
      expect(await getDb().conversationOverrides.toArray()).toEqual(
        expect.arrayContaining([host, other])
      )
      expect(await getDb().conversationOverrides.count()).toBe(2)
    })

    it("removes by id, and by key only a local row that is not kept", async () => {
      const table = getDb().conversationOverrides
      const row = (id: string, conversationKey: string, extra: object = {}) => ({
        id,
        conversationKey,
        sessionId: "s1",
        createdAt: 1,
        updatedAt: 1,
        ...extra,
      })
      await table.bulkAdd([
        row("cov_gone", "k:gone", { syncedFromHostAt: 1 }),
        row("cov_new", "k:remade", { syncedFromHostAt: 1 }),
        row("cov_local", "k:local"),
        row("cov_sending", "k:sending"),
      ])
      await deleteMirroredConversationOverrides(
        ["cov_gone", "k:gone", "cov_old", "k:remade", "k:local", "cov_sending", "k:sending"],
        new Set(["k:sending"])
      )
      expect(await table.toCollection().primaryKeys()).toEqual(["cov_new", "cov_sending"])
    })
  })

  it("markResponded is a no-op when no override row exists", async () => {
    await expect(markResponded("absent:key")).resolves.toBeUndefined()
  })

  it("markResponded and setStatus(resolved) reset the SLA escalation chain", async () => {
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      nextResponseDueAt: 100,
      escalatedStep: 1,
      escalatedAt: 90,
    })
    await markResponded(KEY, 150)
    let row = await readForResolution(KEY)
    expect(row?.escalatedStep).toBeUndefined()
    expect(row?.escalatedAt).toBeUndefined()

    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      escalatedStep: 0,
      escalatedAt: 90,
    })
    await setStatus(KEY, "resolved", { sessionId: "s1" })
    row = await readForResolution(KEY)
    expect(row?.escalatedStep).toBeUndefined()
    expect(row?.escalatedAt).toBeUndefined()
    // Non-resolved transitions leave the chain alone.
    await upsertByConversationKey({ conversationKey: KEY, sessionId: "s1", escalatedStep: 2 })
    await setStatus(KEY, "pending", { sessionId: "s1" })
    expect((await readForResolution(KEY))?.escalatedStep).toBe(2)
  })

  describe("assignment ↔ routing sync (slice 1A)", () => {
    const AKEY = "telegram:adp_a:chat_assign"
    const auditRows = () =>
      getDb()
        .connectorAudit.filter((r) => r.conversationKey === AKEY)
        .toArray()

    it("keeps an operator's explicit /workflow off across an escalation and an unassign", async () => {
      // The walk that used to lose the operator's choice:
      //   reassign(team) -> switchMode(manual) -> /workflow off -> unassign
      // `/workflow` was the one arm that did not clear the assignment marker,
      // and `workflowDisabled` IS a ROUTING_SNAPSHOT_KEYS member — so unassign
      // ran `restoreRouting` and silently reinstated the pre-assignment value.
      const WKEY = "telegram:adp_a:chat_workflow_walk"
      await upsertByConversationKey({
        conversationKey: WKEY,
        sessionId: "s1",
        workflowId: "wf-old",
      })
      await setAssignee(WKEY, { kind: "team", id: "team-1" }, { via: "manual" })
      await updateConversationConfigSection({
        adapterId: "adp_a",
        conversationKey: WKEY,
        section: "behavior",
        patch: { mode: "manual", autonomy: "observe", modeForcedBy: "escalation" },
        source: "sla-escalation",
      })

      // The operator takes over explicitly — this is what must survive.
      await patchConversationOverride(WKEY, {
        workflowId: undefined,
        workflowDisabled: true,
        ...ASSIGNMENT_ROUTING_MARKER_CLEAR,
      })
      await setAssignee(WKEY, null, { via: "manual" })

      const row = await readForResolution(WKEY)
      expect(row?.workflowDisabled).toBe(true)
      expect(row?.workflowId).toBeUndefined()
      expect(row?.routingSource).toBeUndefined()
      // The escalation label goes with the explicit edit: attributing the
      // operator's own choice to the ladder would be worse than no label.
      expect(row?.modeForcedBy).toBeUndefined()
    })

    it("restores autonomy and engagement alongside the mode on unassign", async () => {
      const RKEY = "telegram:adp_a:chat_axis_restore"
      await upsertByConversationKey({
        conversationKey: RKEY,
        sessionId: "s1",
        mode: "auto",
        autonomy: "act",
        engagement: "inline",
      })
      await setAssignee(RKEY, { kind: "human", id: "u1" }, { via: "manual" })

      const assigned = await readForResolution(RKEY)
      expect(assigned?.mode).toBe("manual")
      expect(assigned?.engagement).toBe("human")
      expect(assigned?.autonomy).toBe("observe")

      await setAssignee(RKEY, null, { via: "manual" })
      const restored = await readForResolution(RKEY)
      expect(restored?.mode).toBe("auto")
      expect(restored?.autonomy).toBe("act")
      expect(restored?.engagement).toBe("inline")
    })

    it("assigning a character writes characterId + marker, snapshots the previous routing, and audits", async () => {
      await upsertByConversationKey({
        conversationKey: AKEY,
        sessionId: "s1",
        characterId: "char-old",
        squadDisabled: true,
      })
      await setAssignee(AKEY, { kind: "character", id: "char-new" }, { via: "manual" })
      const row = await readForResolution(AKEY)
      expect(row?.characterId).toBe("char-new")
      expect(row?.characterDisabled).toBeUndefined()
      expect(row?.routingSource).toBe("assignment")
      expect(row?.assignmentPreviousRouting).toEqual({
        characterId: "char-old",
        squadDisabled: true,
      })
      const audits = await auditRows()
      expect(audits).toHaveLength(1)
      expect(audits[0]).toMatchObject({
        adapterId: "adp_a",
        kind: "override.config_changed",
        fields: {
          source: "assignment",
          via: "manual",
          changedKeys: ["assignmentPreviousRouting", "characterId", "routingSource"],
        },
      })
      const trail = await listAssignmentEvents(AKEY)
      expect(trail.at(-1)?.fields?.routing).toEqual({ kind: "character", characterId: "char-new" })
    })

    it("assigning a character clears the characterDisabled sentinel and restores it on unassign", async () => {
      await upsertByConversationKey({
        conversationKey: AKEY,
        sessionId: "s1",
        characterDisabled: true,
      })
      await setAssignee(AKEY, { kind: "character", id: "char-1" })
      expect((await readForResolution(AKEY))?.characterDisabled).toBeUndefined()
      await setAssignee(AKEY, null)
      const row = await readForResolution(AKEY)
      expect(row?.characterDisabled).toBe(true)
      expect(row?.characterId).toBeUndefined()
      expect(row?.routingSource).toBeUndefined()
      expect(row?.assignmentPreviousRouting).toBeUndefined()
    })

    it("assigning a Squad writes squadId, clears squadDisabled, and character ⇄ Squad reassignment re-applies the snapshot", async () => {
      await upsertByConversationKey({
        conversationKey: AKEY,
        sessionId: "s1",
        squadDisabled: true,
      })
      await setAssignee(AKEY, { kind: "team", id: "team-1" })
      let row = await readForResolution(AKEY)
      expect(row?.squadId).toBe("team-1")
      expect(row?.squadDisabled).toBeUndefined()
      expect(row?.assignmentPreviousRouting).toEqual({ squadDisabled: true })

      // Reassign to a character: the assignment-written squadId must NOT keep
      // winning the routing — the snapshot is re-applied first.
      await setAssignee(AKEY, { kind: "character", id: "char-2" })
      row = await readForResolution(AKEY)
      expect(row?.squadId).toBeUndefined()
      expect(row?.squadDisabled).toBe(true)
      expect(row?.characterId).toBe("char-2")
      // Snapshot is taken once and preserved across reassignment.
      expect(row?.assignmentPreviousRouting).toEqual({ squadDisabled: true })

      await setAssignee(AKEY, null)
      row = await readForResolution(AKEY)
      expect(row?.characterId).toBeUndefined()
      expect(row?.squadDisabled).toBe(true)
      expect(row?.assignee).toBeUndefined()
    })

    it("assigning a human forces manual mode, records the previous mode, and unassign restores it", async () => {
      await upsertByConversationKey({ conversationKey: AKEY, sessionId: "s1", mode: "auto" })
      await setAssignee(AKEY, { kind: "human" }, { adapterId: "adp_explicit" })
      let row = await readForResolution(AKEY)
      expect(row?.mode).toBe("manual")
      expect(row?.assignmentPreviousMode).toBe("auto")
      const audits = await auditRows()
      expect(audits[0]?.adapterId).toBe("adp_explicit")
      // The axis fields are snapshotted and written alongside their legacy
      // mirror, so `human` becomes a visible engagement rather than an
      // unexplained Manual chip.
      expect(audits[0]?.fields?.changedKeys).toEqual([
        "assignmentPreviousAutonomy",
        "assignmentPreviousEngagement",
        "assignmentPreviousMode",
        "autonomy",
        "engagement",
        "mode",
      ])
      const trail = await listAssignmentEvents(AKEY)
      expect(trail.at(-1)?.fields?.routing).toEqual({ kind: "manual-mode", mode: "manual" })

      await setAssignee(AKEY, null)
      row = await readForResolution(AKEY)
      expect(row?.mode).toBe("auto")
      expect(row?.assignmentPreviousMode).toBeUndefined()
      const restored = (await listAssignmentEvents(AKEY)).at(-1)
      expect(restored?.kind).toBe("unassigned")
      expect(restored?.fields?.routing).toMatchObject({ kind: "restored", mode: "auto" })
    })

    it("human assignment on a row without an explicit mode records null and restores inherit", async () => {
      await upsertByConversationKey({ conversationKey: AKEY, sessionId: "s1" })
      await setAssignee(AKEY, { kind: "human" })
      let row = await readForResolution(AKEY)
      expect(row?.mode).toBe("manual")
      expect(row?.assignmentPreviousMode).toBeNull()
      // Reassigning to a character hands the mode back (AI target replies).
      await setAssignee(AKEY, { kind: "character", id: "char-3" })
      row = await readForResolution(AKEY)
      expect(row?.mode).toBeUndefined()
      expect(row?.assignmentPreviousMode).toBeUndefined()
      expect(row?.characterId).toBe("char-3")
      const trail = await listAssignmentEvents(AKEY)
      expect(trail.at(-1)?.fields?.routing).toEqual({
        kind: "character",
        characterId: "char-3",
        mode: null,
      })
    })

    it("unassign after an explicit routing edit (marker cleared) does NOT restore the snapshot", async () => {
      await upsertByConversationKey({
        conversationKey: AKEY,
        sessionId: "s1",
        characterId: "char-old",
      })
      await setAssignee(AKEY, { kind: "character", id: "char-assigned" })
      // Operator edits routing by hand → the form / command clears the marker.
      await patchConversationOverride(AKEY, {
        characterId: "char-manual",
        ...ASSIGNMENT_ROUTING_MARKER_CLEAR,
      })
      await setAssignee(AKEY, null)
      const row = await readForResolution(AKEY)
      expect(row?.characterId).toBe("char-manual")
      expect(row?.assignee).toBeUndefined()
      const trail = await listAssignmentEvents(AKEY)
      expect(trail.at(-1)?.kind).toBe("unassigned")
      expect(trail.at(-1)?.fields?.routing).toBeUndefined()
    })

    it("clearAssignmentRoutingMarker drops the marker but keeps the assignee (no-op without marker / row)", async () => {
      await expect(clearAssignmentRoutingMarker("never:seen:key")).resolves.toBeUndefined()
      await upsertByConversationKey({ conversationKey: AKEY, sessionId: "s1" })
      const before = await readForResolution(AKEY)
      await clearAssignmentRoutingMarker(AKEY)
      expect((await readForResolution(AKEY))?.updatedAt).toBe(before?.updatedAt)

      await setAssignee(AKEY, { kind: "human" })
      await clearAssignmentRoutingMarker(AKEY)
      const row = await readForResolution(AKEY)
      expect(row?.assignee).toEqual({ kind: "human" })
      expect(row?.mode).toBe("manual")
      expect(row?.assignmentPreviousMode).toBeUndefined()
      expect(row?.routingSource).toBeUndefined()
    })

    it("skips the audit row (but still syncs) when the adapter id cannot be resolved", async () => {
      await upsertByConversationKey({ conversationKey: "opaque-key", sessionId: "s1" })
      await setAssignee("opaque-key", { kind: "character", id: "char-9" })
      const row = await readForResolution("opaque-key")
      expect(row?.characterId).toBe("char-9")
      expect(
        await getDb()
          .connectorAudit.filter((r) => r.conversationKey === "opaque-key")
          .count()
      ).toBe(0)
    })

    it("no routing/mode change → no audit row and no routing field on the trail", async () => {
      await upsertByConversationKey({ conversationKey: AKEY, sessionId: "s1" })
      await setAssignee(AKEY, null)
      expect(await auditRows()).toHaveLength(0)
      const trail = await listAssignmentEvents(AKEY)
      expect(trail).toHaveLength(1)
      expect(trail[0].fields?.routing).toBeUndefined()
    })
  })

  describe("workspace (project) scoping", () => {
    it("stamps a new override row with the session's projectId", async () => {
      await getDb().sessions.put({
        id: "ses_ov",
        projectId: "proj-A",
        title: "a",
        updatedAt: 1,
        createdAt: 1,
      } as never)
      const row = await upsertByConversationKey({
        conversationKey: "slack:c:u",
        sessionId: "ses_ov",
      })
      expect(row.projectId).toBe("proj-A")
    })
  })
})

/**
 * A row created before the workspace column carries no `projectId`, and a
 * caller editing an existing row has no reason to re-supply `sessionId` — which
 * together reached `resolveSessionProjectId(undefined)` and threw
 * `Invalid argument to Table.get()`. The in-chat media-consent card is exactly
 * such a caller.
 */
describe("updateConversationConfigSection without a sessionId", () => {
  it("edits an existing row that has no projectId", async () => {
    const conversationKey = "telegram:adp_1:c_legacy"
    await getDb().conversationOverrides.put({
      id: "co_legacy",
      conversationKey,
      sessionId: "ses_legacy",
      createdAt: 0,
      updatedAt: 0,
    })
    await expect(
      updateConversationConfigSection({
        adapterId: "adp_1",
        conversationKey,
        section: "permissions",
        patch: { allowOcr: false },
      })
    ).resolves.toMatchObject({ allowOcr: false })
  })

  it("still refuses to invent a row it has no session for", async () => {
    await expect(
      updateConversationConfigSection({
        adapterId: "adp_1",
        conversationKey: "telegram:adp_1:c_absent",
        section: "permissions",
        patch: { allowOcr: false },
      })
    ).rejects.toThrow(/no row/)
  })
})

describe("setQQDeveloperAdminGroup (QQ-02)", () => {
  it("persists and clears the per-group 50-reply opt-in flag", async () => {
    const key = "qq-official:qq-1:group-admin"
    const enabled = await setQQDeveloperAdminGroup(key, true, "ses-qq-1")
    expect(enabled.qqDeveloperAdminGroup).toBe(true)
    expect((await readForResolution(key))?.qqDeveloperAdminGroup).toBe(true)

    const disabled = await setQQDeveloperAdminGroup(key, false)
    expect(disabled.qqDeveloperAdminGroup).toBe(false)
    expect((await readForResolution(key))?.qqDeveloperAdminGroup).toBe(false)
  })
})

describe("setGroupAutoSpeakPolicy (QQ-08)", () => {
  it("persists and clears per-group auto-speak policy fields", async () => {
    const key = "qq-official:qq-1:group-auto"
    const saved = await setGroupAutoSpeakPolicy(
      key,
      {
        enabled: true,
        minChars: 8,
        allowKeywords: ["deploy"],
        blockKeywords: ["spam"],
        cooldownSecs: 30,
        maxPerMinute: 2,
        selectiveAbstention: true,
      },
      "ses-auto"
    )
    expect(saved.groupAutoSpeak).toEqual({
      enabled: true,
      minChars: 8,
      allowKeywords: ["deploy"],
      blockKeywords: ["spam"],
      cooldownSecs: 30,
      maxPerMinute: 2,
      selectiveAbstention: true,
    })

    await setGroupAutoSpeakPolicy(key, undefined)
    expect((await readForResolution(key))?.groupAutoSpeak).toBeUndefined()
  })
})

describe("isOverdue", () => {
  const BASE = Date.UTC(2026, 5, 10, 8, 0, 0)

  it("is false when there is no row or no due time", () => {
    expect(isOverdue(undefined, BASE)).toBe(false)
    expect(isOverdue({ status: "open" }, BASE)).toBe(false)
  })

  it("is true when the next-response due time is in the past and not resolved", () => {
    expect(isOverdue({ nextResponseDueAt: BASE - 1, status: "open" }, BASE)).toBe(true)
    expect(isOverdue({ nextResponseDueAt: BASE - 1, status: "pending" }, BASE)).toBe(true)
  })

  it("is false at exactly the due time and false once resolved", () => {
    expect(isOverdue({ nextResponseDueAt: BASE, status: "open" }, BASE)).toBe(false)
    expect(isOverdue({ nextResponseDueAt: BASE - 10_000, status: "resolved" }, BASE)).toBe(false)
  })
})
