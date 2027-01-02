/** @jest-environment jsdom */

import "fake-indexeddb/auto"
import {
  forgetRemoteApprovalContext,
  rememberRemoteApprovalContext,
} from "@/lib/ai/agent/execution/sidecar-client"

import { AccountContentCipher, activateAccountContentCipher } from "@/lib/accounts/content-cipher"
import { LEGACY_MIXED_TARGET_ID } from "@/lib/runtime/target-registry"
import {
  CLAIM_ABANDONED_AFTER_MS,
  captureOutboundQueueScope,
  claimNext,
  enqueueOnChannel,
  markSent,
  deleteRow,
  discardCollabConflict,
  enqueue,
  enqueueInScope,
  enqueueOnceInScope,
  enqueueCollabMutation,
  enqueueHostStateAction,
  enqueueHostStateIntentIfAvailable,
  enqueueHostStateIntentWhenAvailable,
  enqueueUnlessQueued,
  HostStateChannelUnavailableError,
  awaitHostStateIntentSettlement,
  watchHostStateIntentSettlement,
  hasOutboundRows,
  hostOwnsSessionState,
  hostStateEnqueueAfterTurnNegotiatedIn,
  hostStateMessageBranchNegotiatedIn,
  hostStateSessionIntentAvailable,
  isAbandonedClaim,
  listByStatus,
  markHostStateResult,
  markCollabConflict,
  nextQueueWakeAt,
  offerHostStateRow,
  recordFailure,
  releaseClaim,
  releaseStaleClaims,
  rebaseCollabConflict,
  renewClaim,
  retryDeadletter,
  supersededHostStateDraftIds,
  vacuumSent,
  withdrawQueuedAction,
  withdrawUnsentHostStateMessages,
} from "./mobile-outbound-queue"
import {
  HostStateActionNotOfferedError,
  publishOfferedHostStateActions,
  retractOfferedHostStateActions,
} from "@/lib/sync/host-state-offered-actions"
import type { MobileOutboundJobRow } from "./mobile-outbound-types"
import { __resetDbForTesting, activateAccountDatabase, getDb } from "./schema"
import {
  __resetRuntimeSnapshotForTesting,
  getRuntimeSnapshot,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import {
  clearActiveRuntimeTargetContext,
  getActiveRuntimeTargetContext,
  LOCAL_HOST_TARGET_ID,
  setActiveRuntimeTargetContext,
  UNNAMED_PHONE_TARGET_ID,
} from "@/lib/runtime/runtime-target-context"
import {
  HOST_STATE_ENQUEUE_AFTER_TURN_OPERATION,
  HOST_STATE_MESSAGE_BRANCH_OPERATION,
  HOST_STATE_TURN_FENCE_OPERATION,
  createEmptyHostStateSession,
  sessionIndexChannel,
  sessionStateChannel,
} from "@cognia/agent-config-types/host-state"

const scope = { accountId: "acct_queue", targetId: "desktop-studio", routingGeneration: 1 }
// Every current Host declares the namespace it writes HostState under; an
// intent is never addressed without it (ADR-0253 §9).
const hostStateScope = { accountId: scope.accountId, runtimeTargetId: scope.targetId }

describe("mobile outbound queue target isolation", () => {
  beforeEach(async () => {
    activateAccountDatabase(scope.accountId, scope.targetId)
    await getDb().delete()
    __resetDbForTesting()
    activateAccountDatabase(scope.accountId, scope.targetId)
    setActiveRuntimeTargetContext(scope.accountId, scope.targetId)
    __resetRuntimeSnapshotForTesting()
    localStorage.clear()
  })

  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
    __resetRuntimeSnapshotForTesting()
  })

  it("keeps a sent-only queue eligible for receipt cleanup", async () => {
    expect(await hasOutboundRows()).toBe(false)
    await enqueue({ command: "connector_send", payload: {}, id: "old", nowMs: 1 })
    await markSent("old")
    expect(await hasOutboundRows()).toBe(true)
    expect(await vacuumSent(0)).toBe(1)
    expect(await hasOutboundRows()).toBe(false)
  })

  it("does not restore another discarded reply after the last relay is withdrawn", async () => {
    activateAccountContentCipher(
      await AccountContentCipher.createForTesting(scope.accountId, getDb().name)
    )
    const db = getDb()
    await db.sessions.add({
      id: "s",
      title: "chat",
      createdAt: 1,
      updatedAt: 1,
      lastMessageAt: 3,
      lastMessagePreview: "newest",
    } as never)
    await db.messages.bulkAdd(
      ["previous", "discarded", "newest"].map((id, index) => ({
        id,
        sessionId: "s",
        role: "user" as const,
        createdAt: index + 1,
        parts: [{ type: "text" as const, text: id }],
        metadata:
          index === 0
            ? {}
            : {
                relayIdempotencyKey: id,
                relayState: index === 1 ? "discarded" : "pending",
              },
      }))
    )
    const row = await enqueue({
      command: "connector_enqueue_outbound",
      payload: { clientMessageId: "newest", sessionId: "s" },
      idempotencyKey: "newest",
    })
    await withdrawQueuedAction(row.id)
    expect(await db.sessions.get("s")).toMatchObject({
      lastMessageAt: 1,
      lastMessagePreview: "previous",
    })
  })

  it("settles an Inbox relay alongside the queue without touching authoritative copies", async () => {
    activateAccountContentCipher(
      await AccountContentCipher.createForTesting(scope.accountId, getDb().name)
    )
    async function seed(id: string) {
      await getDb().messages.put({
        id,
        sessionId: "s",
        role: "user",
        createdAt: 1,
        parts: [],
        metadata: { relayIdempotencyKey: id, relayState: "pending" },
      })
      return enqueue({
        command: "connector_enqueue_outbound",
        payload: { clientMessageId: id, sessionId: "s" },
        idempotencyKey: id,
      })
    }
    const state = async (id: string) => (await getDb().messages.get(id))?.metadata?.relayState
    const first = await seed("first")
    await recordFailure({
      id: first.id,
      error: Object.assign(new Error("denied"), { retryable: false }),
    })
    expect(await state("first")).toBe("failed")
    await retryDeadletter(first.id)
    expect(await state("first")).toBe("pending")
    await markSent(first.id)
    expect(await state("first")).toBe("accepted")

    const second = await seed("second")
    await withdrawQueuedAction(second.id)
    expect(await state("second")).toBe("discarded")
    const third = await seed("third")
    await recordFailure({
      id: third.id,
      error: Object.assign(new Error("denied"), { retryable: false }),
    })
    await deleteRow(third.id)
    expect(await state("third")).toBe("discarded")

    const fourth = await seed("fourth")
    await getDb().messages.update("fourth", { metadata: { outboundJobId: "host-job" } })
    await withdrawQueuedAction(fourth.id)
    expect((await getDb().messages.get("fourth"))?.metadata).toEqual({ outboundJobId: "host-job" })
  })

  it.each([
    { bound: "matching", offered: true, direct: true },
    { bound: "matching", offered: false, direct: true },
    { bound: "other-session", offered: true, direct: false },
    { bound: "other-request", offered: true, direct: false },
    { bound: "none", offered: true, direct: false },
  ])(
    "keeps device-bound approvals on their original RPC ($bound, offered=$offered)",
    async ({ bound, offered, direct }) => {
      await getDb().hostStateChannels.put({
        channel: sessionStateChannel(scope.targetId, "s1"),
        hostId: "host-authority",
        hostGeneration: 7,
        hostSeq: 11,
        revision: 3,
        digest: "digest",
        state: createEmptyHostStateSession(scope.targetId, "s1"),
        updatedAt: 100,
      })
      setRuntimeSnapshot({
        target: { id: scope.targetId, kind: "companion", platform: "web", hostKind: "desktop" },
        vaultState: "unlocked",
        connectionState: "online",
        host: { compatible: true, operations: ["host_state_submit"], grants: [], hostStateScope },
      })
      publishOfferedHostStateActions(scope.targetId, offered ? ["approval.respond"] : [])
      const sessionId = bound === "other-session" ? "s2" : "s1"
      const requestId = bound === "other-request" ? "other-approval" : "approval-a"
      if (bound !== "none") {
        rememberRemoteApprovalContext(sessionId, requestId, {
          hostId: "host-authority",
          originDeviceId: "device-owner",
          sessionId,
          generation: 7,
          requestId: "turn-1",
          issuedAt: 100,
          expiresAt: 100000,
        })
      }
      try {
        const row = await enqueueHostStateIntentIfAvailable({
          sessionId: "s1",
          action: { kind: "approval.respond", requestId: "approval-a", decision: "allow" },
        })
        if (direct) {
          expect(row).toBeNull()
          expect(await getDb().mobileOutboundQueue.count()).toBe(0)
        } else {
          expect(row).toMatchObject({ protocol: "host-state", status: "pending" })
          expect(await getDb().mobileOutboundQueue.count()).toBe(1)
        }
      } finally {
        forgetRemoteApprovalContext(sessionId, requestId)
        retractOfferedHostStateActions(scope.targetId)
      }
    }
  )

  it("rejects an eligibility check overtaken by a routing generation instead of falling back", async () => {
    const pending = enqueueHostStateIntentIfAvailable({
      sessionId: "s1",
      action: { kind: "session.delete" },
    })
    setActiveRuntimeTargetContext(
      scope.accountId,
      scope.targetId,
      getActiveRuntimeTargetContext()!.routingGeneration + 1
    )
    await expect(pending).rejects.toThrow("scope changed")
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
  })

  it("never files an old Host intent in a new Host database with matching channel IDs", async () => {
    activateAccountDatabase(scope.accountId, "host-other")
    await getDb().delete()
    __resetDbForTesting()
    activateAccountDatabase(scope.accountId, "host-other")
    await getDb().hostStateChannels.put({
      channel: sessionStateChannel(scope.targetId, "s1"),
      hostId: "host-authority",
      hostGeneration: 1,
      hostSeq: 1,
      revision: 1,
      digest: "digest",
      state: createEmptyHostStateSession(scope.targetId, "s1"),
      updatedAt: 1,
    })
    activateAccountDatabase(scope.accountId, scope.targetId)
    setRuntimeSnapshot({
      target: { id: scope.targetId, kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations: ["host_state_submit"], grants: [], hostStateScope },
    })
    const pending = enqueueHostStateIntentIfAvailable({
      sessionId: "s1",
      action: { kind: "session.delete" },
    })
    activateAccountDatabase(scope.accountId, "host-other")
    setActiveRuntimeTargetContext(scope.accountId, "host-other")
    await expect(pending).rejects.toThrow("scope changed")
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
  })

  it("persists the account and runtime target that owned an enqueued action", async () => {
    const row = await enqueue({
      command: "connector_send",
      payload: { text: "hello" },
      ...scope,
    })

    await expect(getDb().mobileOutboundQueue.get(row.id)).resolves.toMatchObject({
      accountId: scope.accountId,
      targetId: scope.targetId,
    })
  })

  describe("explicit scope enqueue", () => {
    const input = {
      command: "plugin_set_enabled" as const,
      payload: { id: "p1", enabled: true },
    }

    it("persists the captured scope in the captured database", async () => {
      const captured = captureOutboundQueueScope()
      const row = await enqueueInScope(captured, input)

      expect(captured.db).toBe(getDb())
      expect(await captured.db.mobileOutboundQueue.get(row.id)).toMatchObject({
        accountId: scope.accountId,
        targetId: scope.targetId,
        ...input,
      })
    })

    it("keeps the captured destination even when an input object carries scope fields", async () => {
      const captured = captureOutboundQueueScope()
      const inputWithScope = { ...input, accountId: "acct_other", targetId: "host-other" }
      const row = await enqueueInScope(captured, inputWithScope)

      expect(await captured.db.mobileOutboundQueue.get(row.id)).toMatchObject({
        accountId: scope.accountId,
        targetId: scope.targetId,
      })
    })

    it("refuses a new route until its own database is active", () => {
      setActiveRuntimeTargetContext(scope.accountId, "host-other")
      expect(() => captureOutboundQueueScope()).toThrow("outbound_queue_scope_changed")
    })

    it.each([UNNAMED_PHONE_TARGET_ID, LOCAL_HOST_TARGET_ID])(
      "uses the account's own database while no Host is selected (%s)",
      async (targetId) => {
        activateAccountDatabase(scope.accountId)
        setActiveRuntimeTargetContext(scope.accountId, targetId)
        try {
          const captured = captureOutboundQueueScope()
          const row = await enqueueInScope(captured, input)
          expect(await getDb().mobileOutboundQueue.get(row.id)).toMatchObject({
            targetId,
            ...input,
          })

          activateAccountDatabase(scope.accountId, scope.targetId)
          expect(() => captureOutboundQueueScope()).toThrow("outbound_queue_scope_changed")
          activateAccountDatabase(scope.accountId)
        } finally {
          await getDb().delete()
          activateAccountDatabase(scope.accountId, scope.targetId)
          setActiveRuntimeTargetContext(scope.accountId, scope.targetId)
        }
      }
    )

    it("requires a runtime target whose account owns the database", () => {
      clearActiveRuntimeTargetContext()
      expect(() => captureOutboundQueueScope()).toThrow("requires an active account")
      setActiveRuntimeTargetContext("acct_other", scope.targetId)
      expect(() => captureOutboundQueueScope()).toThrow("outbound_queue_scope_changed")
    })

    it.each(["target", "account", "generation", "cleared"])(
      "refuses a captured scope overtaken by a %s change",
      async (change) => {
        const captured = captureOutboundQueueScope()
        if (change === "cleared") {
          clearActiveRuntimeTargetContext()
        } else {
          setActiveRuntimeTargetContext(
            change === "account" ? "acct_other" : scope.accountId,
            change === "target" ? "host-other" : scope.targetId,
            change === "generation" ? captured.routingGeneration + 1 : undefined
          )
        }

        await expect(enqueueInScope(captured, input)).rejects.toThrow(
          "outbound_queue_scope_changed"
        )
        expect(await captured.db.mobileOutboundQueue.count()).toBe(0)
      }
    )

    it("does not write to a new account's database", async () => {
      const captured = captureOutboundQueueScope()
      activateAccountDatabase("acct_other", "host-other")
      setActiveRuntimeTargetContext("acct_other", "host-other")
      try {
        await expect(enqueueInScope(captured, input)).rejects.toThrow(
          "outbound_queue_scope_changed"
        )
        expect(await getDb().mobileOutboundQueue.count()).toBe(0)
      } finally {
        await getDb().delete()
        activateAccountDatabase(scope.accountId, scope.targetId)
        setActiveRuntimeTargetContext(scope.accountId, scope.targetId)
      }
      expect(await getDb().mobileOutboundQueue.count()).toBe(0)
    })

    it("refuses a replaced database handle even for the same account and target", async () => {
      const captured = captureOutboundQueueScope()
      __resetDbForTesting()
      activateAccountDatabase(scope.accountId, scope.targetId)

      expect(getDb().name).toBe(captured.db.name)
      expect(getDb()).not.toBe(captured.db)
      await expect(enqueueInScope(captured, input)).rejects.toThrow("outbound_queue_scope_changed")
      expect(await getDb().mobileOutboundQueue.count()).toBe(0)
    })

    it("rolls back an insert overtaken by a routing change", async () => {
      const captured = captureOutboundQueueScope()
      const queue = captured.db.mobileOutboundQueue
      const put = queue.put.bind(queue)
      const insert = jest.spyOn(queue, "put").mockImplementationOnce((row) =>
        put(row).then((id) => {
          setActiveRuntimeTargetContext(scope.accountId, "host-other")
          return id
        })
      )
      try {
        await expect(enqueueInScope(captured, input)).rejects.toThrow(
          "outbound_queue_scope_changed"
        )
        expect(await queue.count()).toBe(0)
      } finally {
        insert.mockRestore()
      }
    })

    it("joins a caller's transaction so a later failure rolls back the queue insert", async () => {
      const captured = captureOutboundQueueScope()
      const { db } = captured
      await expect(
        db.transaction("rw", db.mobileOutboundQueue, async () => {
          await enqueueInScope(captured, input)
          throw new Error("caller failed")
        })
      ).rejects.toThrow("caller failed")
      expect(await db.mobileOutboundQueue.count()).toBe(0)
    })

    it("writes a receipt-keyed row once and returns the queued row on replay", async () => {
      const captured = captureOutboundQueueScope()
      const first = await enqueueOnceInScope(captured, {
        ...input,
        id: "camera-recovery:r1",
        idempotencyKey: "camera-recovery:r1",
      })
      expect(first.alreadyQueued).toBe(false)
      const replay = await enqueueOnceInScope(captureOutboundQueueScope(), {
        ...input,
        payload: { id: "p1", enabled: false },
        id: "camera-recovery:r1",
        idempotencyKey: "camera-recovery:r1",
      })
      expect(replay.alreadyQueued).toBe(true)
      expect(replay.row).toEqual(first.row)
      expect(await captured.db.mobileOutboundQueue.count()).toBe(1)
      expect(await captured.db.mobileOutboundQueue.get("camera-recovery:r1")).toMatchObject({
        payload: { id: "p1", enabled: true },
        idempotencyKey: "camera-recovery:r1",
        accountId: scope.accountId,
        targetId: scope.targetId,
      })
    })

    it("refuses a receipt-keyed write overtaken by a routing change", async () => {
      const captured = captureOutboundQueueScope()
      setActiveRuntimeTargetContext(scope.accountId, "host-other")
      await expect(
        enqueueOnceInScope(captured, { ...input, id: "camera-recovery:r2" })
      ).rejects.toThrow("outbound_queue_scope_changed")
      expect(await captured.db.mobileOutboundQueue.count()).toBe(0)
    })

    it("refuses a route change before the caller's outer transaction commits", async () => {
      const captured = captureOutboundQueueScope()
      const { db } = captured
      await expect(
        db.transaction("rw", db.mobileOutboundQueue, async () => {
          await enqueueInScope(captured, input)
          setActiveRuntimeTargetContext(scope.accountId, "host-other")
        })
      ).rejects.toThrow()
      expect(await db.mobileOutboundQueue.count()).toBe(0)
    })
  })

  it("mints UUID idempotency keys for paired-host read markers", async () => {
    const first = await enqueue({
      command: "session_mark_read",
      payload: { sessionId: "s1", readThrough: 20 },
    })
    const second = await enqueue({
      command: "session_mark_read",
      payload: { sessionId: "s1", readThrough: 20 },
    })
    expect(first.idempotencyKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    )
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey)
    expect((await getDb().mobileOutboundQueue.get(first.id))?.idempotencyKey).toBe(
      first.idempotencyKey
    )
  })

  it("reuses the durable queue for HostState actions and retains terminal conflicts", async () => {
    const row = await enqueueHostStateAction({
      channel: "cognia://target/desktop-studio/sessions/s1",
      accountId: scope.accountId,
      runtimeTargetId: scope.targetId,
      hostId: scope.targetId,
      hostGeneration: 2,
      sessionId: "s1",
      clientId: "client-a",
      clientSeq: 4,
      actionId: "action-4",
      baseRevision: 1,
      createdAt: 100,
      action: { kind: "draft.replace", text: "draft", attachments: [] },
    })

    expect(row).toMatchObject({
      protocol: "host-state",
      command: "host_state_submit",
      idempotencyKey: "action-4",
      actionId: "action-4",
      clientSeq: 4,
      hostGeneration: 2,
      status: "pending",
    })
    await markHostStateResult(row.id, {
      outcome: "conflicted",
      rejection: { code: "host_state_revision_conflict", currentRevision: 2 },
    })
    await expect(getDb().mobileOutboundQueue.get(row.id)).resolves.toMatchObject({
      status: "conflicted",
      rejectionCode: "host_state_revision_conflict",
      currentRevision: 2,
    })
  })

  describe("mirrored plugin switch order", () => {
    const input = {
      command: "plugin_set_enabled" as const,
      payload: { id: "reader", enabled: true },
    }
    const channel = "plugin-enabled:reader"
    const legacy = (id: string, enabled: boolean, createdAt: number) =>
      enqueue({
        ...scope,
        ...input,
        id,
        nowMs: createdAt,
        payload: { id: "reader", enabled },
      })

    it("allocates scoped sequences in the insert transaction independently of other targets", async () => {
      const captured = captureOutboundQueueScope()
      await enqueue({ ...input, ...scope, targetId: "other", channel, clientSeq: 20 })
      await enqueue({ ...input, ...scope, accountId: "other", channel, clientSeq: 30 })
      const pair = await Promise.all(
        ["z-first", "a-last"].map((id) =>
          enqueueInScope(captured, { ...input, channel, id, nowMs: 10 })
        )
      )
      expect(pair.map((row) => row.clientSeq)).toEqual([1, 2])
      expect(await claimNext(10, scope)).toMatchObject({ id: "z-first", clientSeq: 1 })
      expect(await claimNext(10, scope)).toBeNull()
    })

    it("orders legacy retries before later legacy and newly sequenced toggles", async () => {
      const first = await legacy("old", false, 1)
      await legacy("next", true, 3)
      await getDb().mobileOutboundQueue.update(first.id, { attempts: 1, nextAttemptAt: 100 })
      await enqueueInScope(captureOutboundQueueScope(), {
        ...input,
        id: "current",
        payload: { id: "reader", enabled: false },
        channel,
        nowMs: 4,
      })
      await enqueue({
        ...input,
        ...scope,
        id: "peer",
        payload: { id: "notes", enabled: true },
        nowMs: 6,
      })
      expect(await claimNext(10, scope)).toMatchObject({ id: "peer" })
      await markSent("peer")
      expect(await claimNext(10, scope)).toBeNull()
      for (const id of ["old", "next", "current"]) {
        const row = await claimNext(100, scope)
        expect(row).toMatchObject({ id, channel })
        if (id === "old") expect(row?.idempotencyKey).toBe(first.idempotencyKey)
        expect(await claimNext(100, scope)).toBeNull()
        await markSent(id)
      }
    })

    it("holds a new toggle behind a live legacy claim and a recovered retry", async () => {
      await legacy("claimed", false, 1)
      await getDb().mobileOutboundQueue.update("claimed", { status: "sending", claimedAt: 2 })
      await enqueueInScope(captureOutboundQueueScope(), { ...input, channel, id: "new", nowMs: 3 })
      expect(await claimNext(4, scope)).toBeNull()
      expect(await releaseStaleClaims(scope, 500, 300)).toBe(1)
      expect(await claimNext(500, scope)).toMatchObject({ id: "claimed" })
      await markSent("claimed")
      expect(await claimNext(500, scope)).toMatchObject({ id: "new" })
    })

    it("keeps only the receipts needed to reconcile pre-upgrade toggles across the runner's vacuum", async () => {
      await legacy("older", false, 1)
      await legacy("applied", true, 2)
      await markSent("applied")
      await enqueue({
        ...scope,
        ...input,
        id: "peer",
        payload: { id: "notes", enabled: false },
        nowMs: 3,
      })
      await markSent("peer")
      await enqueue({ ...scope, ...input, targetId: "other", id: "remote", nowMs: 4 })
      await markSent("remote")
      expect(await vacuumSent(0)).toBe(2)
      expect(await claimNext(10, scope)).toBeNull()
      expect(await vacuumSent(0)).toBe(1)
      expect(await getDb().mobileOutboundQueue.count()).toBe(0)
    })

    it("checks the outcome before replaying a retry overtaken by a live pre-upgrade command", async () => {
      await legacy("old", false, 1)
      await legacy("sending", true, 2)
      const queue = getDb().mobileOutboundQueue
      await queue.update("sending", { status: "sending", claimedAt: 3 })
      expect(await claimNext(4, scope)).toBeNull()
      await markSent("sending")
      expect(await claimNext(10, scope)).toBeNull()
    })

    it("does not replay an unslotted retry a newer toggle already delivered", async () => {
      await legacy("old", false, 1)
      await getDb().mobileOutboundQueue.update("old", { attempts: 1, nextAttemptAt: 100 })
      await legacy("applied", true, 2)
      await markSent("applied")
      expect(await claimNext(100, scope)).toBeNull()
      expect(await getDb().mobileOutboundQueue.get("old")).toBeUndefined()
      expect(await getDb().mobileOutboundQueue.get("applied")).toMatchObject({ status: "sent" })
    })

    it("does not let another scope's receipt or an unrelated command retire an old toggle", async () => {
      const old = await legacy("old", false, 1)
      const queue = getDb().mobileOutboundQueue
      for (const [id, patch] of [
        ["other-account", { accountId: "other" }],
        ["other-target", { targetId: "other" }],
        ["other-command", { command: "skill_set_enabled" as const }],
        ["other-plugin", { payload: { id: "editor", enabled: true } }],
      ] as const) {
        await queue.put({ ...old, ...patch, id, status: "sent", createdAt: 2 })
      }
      expect(await claimNext(100, scope)).toMatchObject({ id: "old", channel })
    })

    it("treats a user's retry of an old terminal toggle as a new turn at the tail", async () => {
      await legacy("failed", false, 1)
      await getDb().mobileOutboundQueue.update("failed", { status: "deadlettered" })
      await enqueueInScope(captureOutboundQueueScope(), { ...input, channel, id: "new", nowMs: 3 })
      await retryDeadletter("failed", 8)
      expect(await claimNext(8, scope)).toMatchObject({ id: "new" })
      await markSent("new")
      expect(await claimNext(8, scope)).toMatchObject({ id: "failed", channel, clientSeq: 2 })
    })
  })

  it("keeps a later command on a channel behind an earlier one that is backing off (B17)", async () => {
    // Switch on, a network error backs it off, then switch off. The off must
    // not reach the Host first and then be undone by the on's late retry.
    const on = await enqueueOnChannel({
      command: "bot_trigger_set_armed",
      channel: "bot-trigger:boti_1:nightly",
      payload: { armed: true },
      ...scope,
      nowMs: 1,
    })
    await expect(claimNext(1, scope)).resolves.toMatchObject({ id: on.id })
    await recordFailure({ id: on.id, error: new Error("host unreachable"), nowMs: 2 })
    const off = await enqueueOnChannel({
      command: "bot_trigger_set_armed",
      channel: "bot-trigger:boti_1:nightly",
      payload: { armed: false },
      ...scope,
      nowMs: 3,
    })
    expect([on.clientSeq, off.clientSeq]).toEqual([1, 2])

    // The off is due, but the on is still the channel's head.
    await expect(claimNext(4, scope)).resolves.toBeNull()
    const retried = await claimNext(Number.MAX_SAFE_INTEGER, scope)
    expect(retried).toMatchObject({ id: on.id })
    await markSent(on.id)
    await expect(claimNext(Number.MAX_SAFE_INTEGER, scope)).resolves.toMatchObject({ id: off.id })
  })

  it("does not order unrelated channels against each other", async () => {
    await enqueueOnChannel({
      command: "bot_trigger_set_armed",
      channel: "bot-trigger:boti_1:a",
      payload: {},
      ...scope,
      nowMs: 1,
    })
    const other = await enqueueOnChannel({
      command: "bot_trigger_set_armed",
      channel: "bot-trigger:boti_1:b",
      payload: {},
      ...scope,
      nowMs: 2,
    })
    expect(other.clientSeq).toBe(1)
  })

  it("withdraws a standalone action that has not started sending", async () => {
    const row = await enqueue({ command: "connector_send", payload: {}, ...scope, nowMs: 1 })
    await expect(withdrawQueuedAction(row.id, 2)).resolves.toBe("withdrawn")
    await expect(getDb().mobileOutboundQueue.get(row.id)).resolves.toBeUndefined()
  })

  it("withdraws a row backing off between attempts, but says an attempt may have landed", async () => {
    const row = await enqueue({ command: "connector_send", payload: {}, ...scope, nowMs: 1 })
    await claimNext(1, scope)
    await recordFailure({ id: row.id, error: new Error("host unreachable"), nowMs: 2 })

    await expect(withdrawQueuedAction(row.id, 3)).resolves.toBe("withdrawn-unconfirmed")
    await expect(getDb().mobileOutboundQueue.get(row.id)).resolves.toBeUndefined()
  })

  it("refuses to withdraw a row a live dispatcher is holding", async () => {
    const row = await enqueue({ command: "connector_send", payload: {}, ...scope, nowMs: 1 })
    await claimNext(1, scope)
    await expect(withdrawQueuedAction(row.id, 1 + CLAIM_ABANDONED_AFTER_MS - 1)).resolves.toBe(
      "in-flight"
    )
    await expect(getDb().mobileOutboundQueue.get(row.id)).resolves.toMatchObject({
      status: "sending",
    })
  })

  /**
   * The restart case: the process that claimed it died, so nothing will ever
   * finish the send, and refusing left "Sending" on screen with no way out.
   */
  it("withdraws a sending row whose claim was abandoned", async () => {
    const row = await enqueue({
      command: "workflow_trigger_manual",
      payload: {},
      ...scope,
      nowMs: 1,
    })
    await claimNext(1, scope)
    await expect(withdrawQueuedAction(row.id, 1 + CLAIM_ABANDONED_AFTER_MS)).resolves.toBe(
      "withdrawn-unconfirmed"
    )
    await expect(getDb().mobileOutboundQueue.get(row.id)).resolves.toBeUndefined()
  })

  it("answers gone for a row that is no longer queued, and refuses terminal rows", async () => {
    await expect(withdrawQueuedAction("missing")).resolves.toBe("gone")
    const row = await enqueue({ command: "connector_send", payload: {}, ...scope, nowMs: 1 })
    await getDb().mobileOutboundQueue.update(row.id, { status: "deadlettered" })
    await expect(withdrawQueuedAction(row.id)).resolves.toBe("not-withdrawable")
    await expect(getDb().mobileOutboundQueue.get(row.id)).resolves.toBeDefined()
  })

  it("refuses to withdraw a conversation send, whose copy is already on screen", async () => {
    const row = await enqueueHostStateAction({
      channel: "cognia://target/desktop-studio/sessions/s1",
      accountId: scope.accountId,
      runtimeTargetId: scope.targetId,
      hostId: scope.targetId,
      hostGeneration: 2,
      sessionId: "s1",
      clientId: "client-a",
      clientSeq: 1,
      actionId: "action-1",
      baseRevision: 1,
      createdAt: 100,
      action: { kind: "draft.replace", text: "draft", attachments: [] },
    })
    await expect(withdrawQueuedAction(row.id)).resolves.toBe("not-withdrawable")
    await expect(getDb().mobileOutboundQueue.get(row.id)).resolves.toBeDefined()
  })

  it("renews a live claim, and never resurrects one that has ended", async () => {
    const row = await enqueue({ command: "connector_send", payload: {}, ...scope, nowMs: 1 })
    await claimNext(1, scope)
    await renewClaim(row.id, 500)
    await expect(getDb().mobileOutboundQueue.get(row.id)).resolves.toMatchObject({
      status: "sending",
      claimedAt: 500,
    })
    await releaseClaim(row.id)
    await renewClaim(row.id, 900)
    const released = await getDb().mobileOutboundQueue.get(row.id)
    expect(released?.status).toBe("pending")
    expect(released?.claimedAt).toBeUndefined()
  })

  it("tells an abandoned claim from a live one by its last renewal", () => {
    expect(isAbandonedClaim({ status: "pending" }, 10)).toBe(false)
    expect(isAbandonedClaim({ status: "sending" }, 10)).toBe(true)
    expect(
      isAbandonedClaim({ status: "sending", claimedAt: 10 }, 10 + CLAIM_ABANDONED_AFTER_MS - 1)
    ).toBe(false)
    expect(
      isAbandonedClaim({ status: "sending", claimedAt: 10 }, 10 + CLAIM_ABANDONED_AFTER_MS)
    ).toBe(true)
  })

  it("names the next moment only the clock can move: a backoff expiry or a claim going stale", async () => {
    await expect(nextQueueWakeAt(scope, 1_000)).resolves.toBeNull()
    const ready = await enqueue({
      command: "connector_send",
      payload: { n: 1 },
      ...scope,
      nowMs: 1,
    })
    // Ready now: a write already announced it, so it asks for no timer.
    await expect(nextQueueWakeAt(scope, 1_000)).resolves.toBeNull()
    await getDb().mobileOutboundQueue.update(ready.id, { nextAttemptAt: 9_000 })
    await expect(nextQueueWakeAt(scope, 1_000)).resolves.toBe(9_000)

    const claimed = await enqueue({
      command: "connector_send",
      payload: { n: 2 },
      ...scope,
      nowMs: 1,
    })
    await getDb().mobileOutboundQueue.update(claimed.id, { status: "sending", claimedAt: 500 })
    await expect(nextQueueWakeAt(scope, 1_000)).resolves.toBe(
      Math.min(9_000, 500 + CLAIM_ABANDONED_AFTER_MS)
    )
    // Another target's rows are someone else's runner's business.
    await expect(nextQueueWakeAt({ ...scope, targetId: "other-host" }, 1_000)).resolves.toBeNull()
  })

  describe("enqueueUnlessQueued", () => {
    it("returns the waiting run instead of stacking a second one", async () => {
      const first = await enqueueUnlessQueued({
        command: "workflow_trigger_manual",
        payload: { workflowId: "wf-1", inputs: { a: 1, b: 2 } },
        label: "Daily digest",
        ...scope,
      })
      expect(first.alreadyQueued).toBe(false)
      // Same payload, keys in another order.
      const again = await enqueueUnlessQueued({
        command: "workflow_trigger_manual",
        payload: { inputs: { b: 2, a: 1 }, workflowId: "wf-1" },
        ...scope,
      })
      expect(again).toEqual({
        row: expect.objectContaining({ id: first.row.id }),
        alreadyQueued: true,
      })
      await expect(getDb().mobileOutboundQueue.count()).resolves.toBe(1)
    })

    it("also counts a run that is on the wire right now", async () => {
      const first = await enqueueUnlessQueued({
        command: "workflow_trigger_manual",
        payload: { workflowId: "wf-1" },
        ...scope,
        nowMs: 1,
      })
      await claimNext(1, scope)
      await expect(
        enqueueUnlessQueued({
          command: "workflow_trigger_manual",
          payload: { workflowId: "wf-1" },
          ...scope,
        })
      ).resolves.toMatchObject({
        alreadyQueued: true,
        row: { id: first.row.id, status: "sending" },
      })
    })

    it("queues a new request once the earlier one has left the queue's hands", async () => {
      const first = await enqueueUnlessQueued({
        command: "workflow_trigger_manual",
        payload: { workflowId: "wf-1" },
        ...scope,
      })
      await getDb().mobileOutboundQueue.update(first.row.id, { status: "sent" })
      const second = await enqueueUnlessQueued({
        command: "workflow_trigger_manual",
        payload: { workflowId: "wf-1" },
        ...scope,
      })
      expect(second.alreadyQueued).toBe(false)
      expect(second.row.id).not.toBe(first.row.id)
    })

    it("keeps different workflows, commands and targets apart", async () => {
      await enqueueUnlessQueued({
        command: "workflow_trigger_manual",
        payload: { workflowId: "wf-1" },
        ...scope,
      })
      const results = await Promise.all([
        enqueueUnlessQueued({
          command: "workflow_trigger_manual",
          payload: { workflowId: "wf-2" },
          ...scope,
        }),
        enqueueUnlessQueued({
          command: "bot_run_manual",
          payload: { workflowId: "wf-1" },
          ...scope,
        }),
        enqueueUnlessQueued({
          command: "workflow_trigger_manual",
          payload: { workflowId: "wf-1" },
          ...scope,
          targetId: "other-host",
        }),
      ])
      expect(results.map((result) => result.alreadyQueued)).toEqual([false, false, false])
      await expect(getDb().mobileOutboundQueue.count()).resolves.toBe(4)
    })

    it("lets exactly one of two simultaneous taps through", async () => {
      const [a, b] = await Promise.all([
        enqueueUnlessQueued({
          command: "workflow_trigger_manual",
          payload: { workflowId: "wf-1" },
          ...scope,
        }),
        enqueueUnlessQueued({
          command: "workflow_trigger_manual",
          payload: { workflowId: "wf-1" },
          ...scope,
        }),
      ])
      expect([a.alreadyQueued, b.alreadyQueued].sort()).toEqual([false, true])
      expect(a.row.id).toBe(b.row.id)
      await expect(getDb().mobileOutboundQueue.count()).resolves.toBe(1)
    })

    it("refuses conversation sends, which are ordered and never deduplicated", async () => {
      await expect(
        enqueueUnlessQueued({
          command: "host_state_submit",
          payload: {},
          channel: "cognia://target/desktop-studio/sessions/s1",
          ...scope,
        })
      ).rejects.toThrow(/standalone actions/)
    })
  })

  it("returns a policy-frozen claim to pending without incrementing attempts", async () => {
    const row = await enqueue({ command: "connector_send", payload: {}, ...scope, nowMs: 1 })
    await expect(claimNext(1, scope)).resolves.toMatchObject({ id: row.id, status: "sending" })

    await releaseClaim(row.id)

    await expect(getDb().mobileOutboundQueue.get(row.id)).resolves.toMatchObject({
      status: "pending",
      attempts: 0,
    })
  })

  it("keeps the clashing fields of a field-level conflict on the row", async () => {
    const row = await enqueueCollabMutation({
      ...scope,
      command: "collab_issue_patch",
      orgId: "org_1",
      entityType: "issue",
      entityId: "iss_1",
      payload: { issueId: "iss_1", baseRevision: 1, status: "done" },
      operationId: "op-field",
    })
    const fields = { status: { yours: "done", theirs: "todo", changedAt: 2, changedBy: "usr_b" } }
    await markCollabConflict(row.id, "field conflict", { id: "iss_1", revision: 3 }, fields)
    const stored = await getDb().mobileOutboundQueue.get(row.id)
    expect(stored).toMatchObject({
      status: "conflicted",
      currentRevision: 3,
      conflictFields: fields,
    })
  })

  it("keeps collab conflicts for explicit discard or rebase", async () => {
    const row = await enqueueCollabMutation({
      ...scope,
      command: "collab_issue_patch",
      orgId: "org_1",
      entityType: "issue",
      entityId: "iss_1",
      payload: { issueId: "iss_1", baseRevision: 1, title: "Local title" },
      operationId: "op-stale",
    })
    await markCollabConflict(row.id, "revision conflict", {
      id: "iss_1",
      title: "Server title",
      revision: 4,
    })

    const replacement = await rebaseCollabConflict(row.id)
    expect(replacement).toMatchObject({
      protocol: "collab-v1",
      status: "pending",
      targetId: scope.targetId,
      payload: expect.objectContaining({
        issueId: "iss_1",
        title: "Local title",
        baseRevision: 4,
      }),
    })
    expect(replacement.id).not.toBe(row.id)
    await expect(getDb().mobileOutboundQueue.get(row.id)).resolves.toBeUndefined()

    await markCollabConflict(replacement.id, "revision conflict", { revision: 5 })
    await discardCollabConflict(replacement.id)
    await expect(getDb().mobileOutboundQueue.get(replacement.id)).resolves.toBeUndefined()
  })

  it("tells the user a conflicted create cannot be rebased, rather than calling it corrupt", async () => {
    // A create carries no entity id and has no base revision to move forward,
    // so it fell through to the payload-shape check and reported the row as
    // malformed — a data-corruption message for an ordinary, actionable state.
    const row = await enqueueCollabMutation({
      ...scope,
      command: "collab_plan_create",
      orgId: "org_1",
      entityType: "plan",
      entityId: "plan_1",
      payload: { workspaceId: "ws_1", title: "Local plan" },
      operationId: "op-create",
    })
    await markCollabConflict(row.id, "revision conflict", { id: "plan_1", revision: 2 })

    await expect(rebaseCollabConflict(row.id)).rejects.toThrow(/cannot be rebased/i)
    await expect(rebaseCollabConflict(row.id)).rejects.not.toThrow(/malformed/i)
    // Refused, not consumed — the row is still there to discard.
    await expect(getDb().mobileOutboundQueue.get(row.id)).resolves.toMatchObject({
      status: "conflicted",
    })
  })

  it("atomically builds negotiated HostState intents from the confirmed snapshot", async () => {
    const channel = sessionStateChannel(scope.targetId, "s1")
    await getDb().hostStateChannels.put({
      channel,
      hostId: "host-authority",
      hostGeneration: 7,
      hostSeq: 11,
      revision: 3,
      digest: "digest",
      state: createEmptyHostStateSession(scope.targetId, "s1"),
      updatedAt: 100,
    })
    setRuntimeSnapshot({
      target: {
        id: scope.targetId,
        kind: "companion",
        platform: "web",
        hostKind: "desktop",
      },
      vaultState: "unlocked",
      connectionState: "offline",
      host: {
        compatible: true,
        operations: ["host_state_submit"],
        grants: [],
        hostStateScope,
      },
    })

    const [first, second] = await Promise.all([
      enqueueHostStateIntentIfAvailable({
        sessionId: "s1",
        actionId: "action-a",
        clientId: "client-a",
        nowMs: 101,
        action: { kind: "draft.replace", text: "one", attachments: [] },
      }),
      enqueueHostStateIntentIfAvailable({
        sessionId: "s1",
        actionId: "action-b",
        clientId: "client-a",
        nowMs: 102,
        action: { kind: "message.enqueue", messageId: "message-b", text: "two", attachments: [] },
      }),
    ])

    expect([first?.clientSeq, second?.clientSeq].sort()).toEqual([1, 2])
    const action = (
      second?.payload as {
        actions: Array<Record<string, unknown>>
      }
    ).actions[0]
    expect(action).toMatchObject({
      hostId: "host-authority",
      hostGeneration: 7,
      runtimeTargetId: scope.targetId,
      clientId: "client-a",
    })
    expect(action).not.toHaveProperty("baseRevision")
    expect(
      (first?.payload as { actions: Array<Record<string, unknown>> }).actions[0]
    ).toMatchObject({
      baseRevision: 3,
    })
  })

  it("writes in the Host's namespace but files the row under the local delivery scope", async () => {
    // The Host stores its channels under `local-host`; this client knows the
    // pairing as `desktop-studio`. The action has to be addressed the Host's
    // way, but the row has to stay findable by the runner, which filters on
    // the local pair.
    const hostChannel = sessionStateChannel("local-host", "s1")
    await getDb().hostStateChannels.put({
      channel: hostChannel,
      hostId: "host-authority",
      hostGeneration: 7,
      hostSeq: 11,
      revision: 3,
      digest: "digest",
      state: createEmptyHostStateSession("local-host", "s1"),
      updatedAt: 100,
    })
    setRuntimeSnapshot({
      target: { id: scope.targetId, kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
      host: {
        compatible: true,
        operations: ["host_state_submit"],
        grants: [],
        hostStateScope: { accountId: "local_acct_a", runtimeTargetId: "local-host" },
      },
    })

    const row = await enqueueHostStateIntentIfAvailable({
      sessionId: "s1",
      actionId: "action-scoped",
      clientId: "client-a",
      nowMs: 200,
      action: { kind: "message.enqueue", messageId: "m-scoped", text: "hi", attachments: [] },
    })

    expect(row).not.toBeNull()
    // Wire side — the Host's namespace.
    expect(row?.channel).toBe(hostChannel)
    expect((row?.payload as { actions: Array<Record<string, unknown>> }).actions[0]).toMatchObject({
      accountId: "local_acct_a",
      runtimeTargetId: "local-host",
      channel: hostChannel,
    })
    // Local side — what the outbound runner filters on.
    expect(row?.accountId).toBe(scope.accountId)
    expect(row?.targetId).toBe(scope.targetId)
  })

  it("keeps one queued draft per conversation while the Host has seen none of them", async () => {
    const channel = sessionStateChannel(scope.targetId, "s-drafts")
    await getDb().hostStateChannels.put({
      channel,
      hostId: "host-authority",
      hostGeneration: 4,
      hostSeq: 0,
      revision: 0,
      digest: "digest",
      state: createEmptyHostStateSession(scope.targetId, "s-drafts"),
      updatedAt: 100,
    })
    setRuntimeSnapshot({
      target: { id: scope.targetId, kind: "companion", platform: "mobile", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations: ["host_state_submit"], grants: [], hostStateScope },
    })
    const draft = (actionId: string, text: string) =>
      enqueueHostStateIntentIfAvailable({
        sessionId: "s-drafts",
        actionId,
        clientId: "client-a",
        nowMs: 300,
        action: { kind: "draft.replace", text, attachments: [] },
      })

    await draft("draft-1", "h")
    await enqueueHostStateIntentIfAvailable({
      sessionId: "s-drafts",
      actionId: "send",
      clientId: "client-a",
      nowMs: 300,
      action: { kind: "message.enqueue", messageId: "m1", text: "hi", attachments: [] },
    })
    await draft("draft-2", "he")
    await draft("draft-3", "hello")

    const rows = await getDb().mobileOutboundQueue.toArray()
    // The send is never collapsed; of the drafts only the last survives, and
    // it still sorts after the send.
    expect(rows.map((row) => [row.actionId, row.clientSeq]).sort()).toEqual([
      ["draft-3", 4],
      ["send", 2],
    ])
  })

  it("falls back to the local scope when the Host declares none", async () => {
    const channel = sessionStateChannel(scope.targetId, "s2")
    await getDb().hostStateChannels.put({
      channel,
      hostId: "host-authority",
      hostGeneration: 7,
      hostSeq: 11,
      revision: 3,
      digest: "digest",
      state: createEmptyHostStateSession(scope.targetId, "s2"),
      updatedAt: 100,
    })
    setRuntimeSnapshot({
      target: { id: scope.targetId, kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations: ["host_state_submit"], grants: [], hostStateScope },
    })

    const row = await enqueueHostStateIntentIfAvailable({
      sessionId: "s2",
      actionId: "action-legacy-scope",
      clientId: "client-a",
      nowMs: 201,
      action: { kind: "message.enqueue", messageId: "m-legacy", text: "hi", attachments: [] },
    })

    expect(row?.channel).toBe(channel)
    expect(row?.targetId).toBe(scope.targetId)
  })

  it("says whether a session intent would be queued, without queueing anything", async () => {
    const snapshot = (operations: string[]) =>
      setRuntimeSnapshot({
        target: { id: scope.targetId, kind: "companion", platform: "web", hostKind: "desktop" },
        vaultState: "unlocked",
        connectionState: "online",
        host: { compatible: true, operations, grants: [], hostStateScope },
      })
    snapshot([])
    // Not negotiated.
    await expect(hostStateSessionIntentAvailable("s-avail")).resolves.toBe(false)
    snapshot(["host_state_submit"])
    // Negotiated, but the session has no confirmed Host snapshot yet.
    await expect(hostStateSessionIntentAvailable("s-avail")).resolves.toBe(false)
    await getDb().hostStateChannels.put({
      channel: sessionStateChannel(scope.targetId, "s-avail"),
      hostId: "host-authority",
      hostGeneration: 1,
      hostSeq: 1,
      revision: 1,
      digest: "digest",
      state: createEmptyHostStateSession(scope.targetId, "s-avail"),
      updatedAt: 100,
    })
    await expect(hostStateSessionIntentAvailable("s-avail")).resolves.toBe(true)
    await expect(hostStateSessionIntentAvailable("")).resolves.toBe(false)
    await expect(getDb().mobileOutboundQueue.count()).resolves.toBe(0)
  })

  it("never addresses an intent to a Host that declared no HostState scope", async () => {
    setRuntimeSnapshot({
      target: { id: scope.targetId, kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations: ["host_state_submit"], grants: [] },
    })
    await getDb().hostStateChannels.put({
      channel: sessionStateChannel(scope.targetId, "s-noscope"),
      hostId: "host-authority",
      hostGeneration: 1,
      hostSeq: 1,
      revision: 1,
      digest: "digest",
      state: createEmptyHostStateSession(scope.targetId, "s-noscope"),
      updatedAt: 100,
    })
    // The local target id is what this client calls the pairing, not where the
    // Host writes: without its declaration nothing is sent under a guess.
    await expect(hostStateSessionIntentAvailable("s-noscope")).resolves.toBe(false)
    await expect(
      enqueueHostStateIntentIfAvailable({ sessionId: "s-noscope", action: { kind: "turn.abort" } })
    ).resolves.toBeNull()
    await expect(getDb().mobileOutboundQueue.count()).resolves.toBe(0)
  })

  describe("a member's send waits for its Host's channel (ADR-0253 §9)", () => {
    const message = (messageId: string) => ({
      sessionId: "s-wait",
      action: { kind: "message.enqueue" as const, messageId, text: "hello", attachments: [] },
    })
    const negotiate = () =>
      setRuntimeSnapshot({
        target: { id: scope.targetId, kind: "companion", platform: "web", hostKind: "desktop" },
        vaultState: "unlocked",
        connectionState: "online",
        host: { compatible: true, operations: ["host_state_submit"], grants: [], hostStateScope },
      })
    const confirm = () =>
      getDb().hostStateChannels.put({
        channel: sessionStateChannel(scope.targetId, "s-wait"),
        hostId: "host-authority",
        hostGeneration: 1,
        hostSeq: 1,
        revision: 1,
        digest: "digest",
        state: createEmptyHostStateSession(scope.targetId, "s-wait"),
        updatedAt: 100,
      })

    it("queues the intent once the channel is negotiated and confirmed", async () => {
      const pending = enqueueHostStateIntentWhenAvailable(message("m-wait"), {
        timeoutMs: 5_000,
        pollMs: 5,
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      await expect(getDb().mobileOutboundQueue.count()).resolves.toBe(0)
      negotiate()
      await new Promise((resolve) => setTimeout(resolve, 20))
      // Negotiated, but no confirmed snapshot to stamp the intent against yet.
      await expect(getDb().mobileOutboundQueue.count()).resolves.toBe(0)
      await confirm()
      await expect(pending).resolves.toMatchObject({ protocol: "host-state", status: "pending" })
      await expect(getDb().mobileOutboundQueue.count()).resolves.toBe(1)
    })

    it("gives up with a typed error and writes nothing when the channel never comes", async () => {
      negotiate()
      const refusal = enqueueHostStateIntentWhenAvailable(message("m-never"), {
        timeoutMs: 30,
        pollMs: 5,
      })
      await expect(refusal).rejects.toBeInstanceOf(HostStateChannelUnavailableError)
      await expect(refusal).rejects.toMatchObject({ code: "host_state_channel_unavailable" })
      await expect(getDb().mobileOutboundQueue.count()).resolves.toBe(0)
    })
  })

  it("says the Host owns the session rows exactly when a target negotiated HostState submit", () => {
    const host = (operations: string[]) => ({ compatible: true, operations, grants: [] })
    const companion = {
      id: scope.targetId,
      kind: "companion" as const,
      platform: "web" as const,
      hostKind: "desktop" as const,
    }
    const base = { vaultState: "unlocked" as const, connectionState: "online" as const }

    expect(
      hostOwnsSessionState({ ...base, target: companion, host: host(["host_state_submit"]) })
    ).toBe(true)
    // A native host (no client target) that advertises the operation also routes.
    expect(hostOwnsSessionState({ ...base, target: null, host: host(["host_state_submit"]) })).toBe(
      true
    )
    expect(hostOwnsSessionState({ ...base, target: companion, host: host([]) })).toBe(false)
    expect(
      hostOwnsSessionState({
        ...base,
        target: companion,
        host: { ...host(["host_state_submit"]), compatible: false },
      })
    ).toBe(false)
    expect(hostOwnsSessionState({ ...base, target: companion })).toBe(false)
    expect(
      hostOwnsSessionState({
        ...base,
        target: { ...companion, kind: "standalone" as const },
        host: host(["host_state_submit"]),
      })
    ).toBe(false)
    // No active runtime target context: nothing routes to a Host.
    expect(
      hostOwnsSessionState({ ...base, target: companion, host: host(["host_state_submit"]) }, null)
    ).toBe(false)
  })

  it("keeps legacy writes when HostState was not negotiated or has no confirmed snapshot", async () => {
    setRuntimeSnapshot({
      target: {
        id: scope.targetId,
        kind: "companion",
        platform: "web",
        hostKind: "desktop",
      },
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations: [], grants: [], hostStateScope },
    })

    await expect(
      enqueueHostStateIntentIfAvailable({
        sessionId: "s1",
        action: { kind: "message.enqueue", messageId: "m1", text: "hello", attachments: [] },
      })
    ).resolves.toBeNull()
    await expect(getDb().mobileOutboundQueue.count()).resolves.toBe(0)
  })

  it("addresses a folder intent to the session index, with no session id", async () => {
    const indexChannel = sessionIndexChannel(scope.targetId)
    await getDb().hostStateChannels.put({
      channel: indexChannel,
      hostId: "host-authority",
      hostGeneration: 7,
      hostSeq: 11,
      revision: 4,
      digest: "digest",
      state: { kind: "session-index", channel: indexChannel, revision: 4, sessions: [] },
      updatedAt: 100,
    })
    setRuntimeSnapshot({
      target: { id: scope.targetId, kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations: ["host_state_submit"], grants: [], hostStateScope },
    })

    const row = await enqueueHostStateIntentIfAvailable({
      actionId: "folder-create",
      clientId: "client-a",
      nowMs: 300,
      action: { kind: "folder.create", folderId: "f1", projectId: "p1", name: "Work" },
    })

    expect(row?.channel).toBe(indexChannel)
    const [action] = (row?.payload as { actions: Array<Record<string, unknown>> }).actions
    expect(action).toMatchObject({ channel: indexChannel, hostId: "host-authority" })
    expect(action).not.toHaveProperty("sessionId")
    // Folder intents are last-writer-wins: no base revision rides along.
    expect(action).not.toHaveProperty("baseRevision")
  })

  it("stamps a brand-new conversation's create from the session index", async () => {
    const indexChannel = sessionIndexChannel(scope.targetId)
    await getDb().hostStateChannels.put({
      channel: indexChannel,
      hostId: "host-authority",
      hostGeneration: 7,
      hostSeq: 11,
      revision: 4,
      digest: "digest",
      state: { kind: "session-index", channel: indexChannel, revision: 4, sessions: [] },
      updatedAt: 100,
    })
    setRuntimeSnapshot({
      target: { id: scope.targetId, kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations: ["host_state_submit"], grants: [], hostStateScope },
    })

    const row = await enqueueHostStateIntentIfAvailable({
      sessionId: "session-new",
      actionId: "create-1",
      clientId: "client-a",
      nowMs: 300,
      action: { kind: "session.create", seed: { projectId: "p1", model: "m" } },
    })

    // Addressed to the conversation, stamped with the index's Host and generation.
    const channel = sessionStateChannel(scope.targetId, "session-new")
    expect(row?.channel).toBe(channel)
    const [action] = (row?.payload as { actions: Array<Record<string, unknown>> }).actions
    expect(action).toMatchObject({
      channel,
      sessionId: "session-new",
      hostId: "host-authority",
      hostGeneration: 7,
      action: { kind: "session.create", seed: { projectId: "p1", model: "m" } },
    })
    expect(action).not.toHaveProperty("baseRevision")

    // Any other intent for an unconfirmed conversation still waits for its snapshot.
    await expect(
      enqueueHostStateIntentIfAvailable({
        sessionId: "session-new",
        action: { kind: "session.rename", title: "x" },
      })
    ).resolves.toBeNull()
  })

  it("watches only the named job until a late Host rejection", async () => {
    const queue = getDb().mobileOutboundQueue
    await queue.bulkPut([
      { id: "older", status: "pending" },
      { id: "later", status: "pending" },
    ] as never)
    let stop!: () => void
    const result = new Promise((resolve) => {
      stop = watchHostStateIntentSettlement("later", resolve)
    })
    try {
      await queue.update("older", { status: "sent" })
      await queue.update("later", { status: "rejected", rejectionCode: "unsupported" })
      await expect(result).resolves.toEqual({ outcome: "rejected", code: "unsupported" })
    } finally {
      stop?.()
    }
  })
  it("reports a queued row's Host answer, or that it is still pending", async () => {
    await getDb().mobileOutboundQueue.bulkPut([
      { id: "r-sent", status: "sent" },
      { id: "r-refused", status: "rejected", rejectionCode: "host_state_project_not_found" },
      { id: "r-dead", status: "deadlettered" },
      { id: "r-pending", status: "pending" },
    ] as never)
    await expect(awaitHostStateIntentSettlement("r-sent", { timeoutMs: 0 })).resolves.toEqual({
      outcome: "applied",
    })
    await expect(awaitHostStateIntentSettlement("r-refused", { timeoutMs: 0 })).resolves.toEqual({
      outcome: "rejected",
      code: "host_state_project_not_found",
    })
    await expect(awaitHostStateIntentSettlement("r-dead", { timeoutMs: 0 })).resolves.toEqual({
      outcome: "rejected",
      code: "host_state_deadlettered",
    })
    await expect(
      awaitHostStateIntentSettlement("r-pending", { timeoutMs: 30, pollMs: 5 })
    ).resolves.toEqual({ outcome: "pending" })

    // A row that settles while the caller waits is reported as soon as it lands.
    const waiting = awaitHostStateIntentSettlement("r-pending", { timeoutMs: 2_000, pollMs: 5 })
    await getDb().mobileOutboundQueue.update("r-pending", { status: "sent" })
    await expect(waiting).resolves.toEqual({ outcome: "applied" })
  })

  it("refuses to address a folder intent to a session, or a session intent to nothing", async () => {
    setRuntimeSnapshot({
      target: { id: scope.targetId, kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations: ["host_state_submit"], grants: [], hostStateScope },
    })
    await expect(
      enqueueHostStateIntentIfAvailable({
        sessionId: "s1",
        action: { kind: "folder.delete", folderId: "f1" },
      })
    ).rejects.toThrow("host_state_index_intent_names_session")
    await expect(
      enqueueHostStateIntentIfAvailable({ action: { kind: "session.pin", pinned: true } })
    ).rejects.toThrow("host_state_session_id_required")
    await expect(getDb().mobileOutboundQueue.count()).resolves.toBe(0)
  })

  it("preserves stable timestamp ties and scope boundaries in status listings", async () => {
    const row = (
      id: string,
      overrides: Partial<MobileOutboundJobRow> = {}
    ): MobileOutboundJobRow => ({
      id,
      ...scope,
      command: "connector_send",
      payload: { text: id },
      status: "pending",
      attempts: 0,
      nextAttemptAt: 0,
      createdAt: 20,
      idempotencyKey: id,
      ...overrides,
    })
    await getDb().mobileOutboundQueue.bulkPut([
      row("z-tie"),
      row("a-tie"),
      row("old", { createdAt: 10 }),
      row("foreign-account", { accountId: "acct_other" }),
      row("foreign-target", { targetId: "other-host" }),
      row("legacy-pending", { targetId: LEGACY_MIXED_TARGET_ID }),
      row("other-status", { status: "sending" }),
    ])

    expect((await listByStatus("pending", scope)).map((job) => job.id)).toEqual([
      "old",
      "a-tie",
      "z-tie",
    ])
    expect((await listByStatus("pending", null)).map((job) => job.id)).toEqual([
      "old",
      "a-tie",
      "foreign-account",
      "foreign-target",
      "legacy-pending",
      "z-tie",
    ])
    expect((await listByStatus("sending", scope)).map((job) => job.id)).toEqual(["other-status"])
    expect(await getDb().mobileOutboundQueue.count()).toBe(7)
  })

  it("excludes another account's legacy deadletters from status listings", async () => {
    for (const accountId of [scope.accountId, "acct_other"]) {
      await getDb().mobileOutboundQueue.put({
        id: accountId,
        accountId,
        targetId: LEGACY_MIXED_TARGET_ID,
        command: "connector_send",
        payload: { text: accountId },
        status: "deadlettered",
        attempts: 1,
        nextAttemptAt: 0,
        createdAt: 10,
        idempotencyKey: accountId,
      })
    }
    expect((await listByStatus("deadlettered", scope)).map((job) => job.id)).toEqual([
      scope.accountId,
    ])
    await expect(listByStatus("rejected", scope)).resolves.toEqual([])
  })

  it("shows quarantined legacy actions to their account without dispatching them", async () => {
    await getDb().mobileOutboundQueue.put({
      id: "legacy-action",
      accountId: scope.accountId,
      targetId: LEGACY_MIXED_TARGET_ID,
      command: "workflow_trigger_manual",
      payload: { workflowId: "wf-1" },
      status: "deadlettered",
      attempts: 0,
      createdAt: 100,
      nextAttemptAt: 100,
      idempotencyKey: "legacy-key",
      lastError: "Legacy outbound action could not be safely attributed to a runtime target.",
    })

    await expect(listByStatus("deadlettered", scope)).resolves.toEqual([
      expect.objectContaining({ id: "legacy-action" }),
    ])

    await expect(retryDeadletter("legacy-action", 200)).rejects.toThrow(/cannot be retried/i)
    await expect(claimNext(200, scope)).resolves.toBeNull()
  })
})

/**
 * Head-of-line ordering. The Host applies actions in the order they arrive,
 * while the client's own optimistic projection sorts by `clientSeq` — so a row
 * that overtook its predecessor made the two silently disagree until a resync.
 */
describe("per-channel dispatch order", () => {
  const channel = sessionStateChannel(scope.targetId, "s-order")
  const other = sessionStateChannel(scope.targetId, "s-other")

  beforeEach(async () => {
    activateAccountDatabase(scope.accountId, scope.targetId)
    await getDb().delete()
    __resetDbForTesting()
    activateAccountDatabase(scope.accountId, scope.targetId)
    setActiveRuntimeTargetContext(scope.accountId, scope.targetId)
  })

  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
  })

  async function seed(
    id: string,
    clientSeq: number,
    overrides: Partial<{
      status: "pending" | "sending" | "failed" | "deadlettered" | "rejected"
      nextAttemptAt: number
      channel: string
      createdAt: number
    }> = {}
  ) {
    await getDb().mobileOutboundQueue.put({
      id,
      accountId: scope.accountId,
      targetId: scope.targetId,
      command: "host_state_submit",
      payload: { actions: [] },
      status: overrides.status ?? "pending",
      attempts: 0,
      createdAt: overrides.createdAt ?? clientSeq,
      nextAttemptAt: overrides.nextAttemptAt ?? 0,
      idempotencyKey: id,
      protocol: "host-state",
      channel: overrides.channel ?? channel,
      hostGeneration: 1,
      clientId: "client-a",
      clientSeq,
      actionId: id,
    })
  }

  it("holds a channel's successors behind a row that is backing off", async () => {
    await seed("first", 1, { nextAttemptAt: 5_000 })
    await seed("second", 2)

    await expect(claimNext(1_000, scope)).resolves.toBeNull()
    await expect(claimNext(5_000, scope)).resolves.toMatchObject({ id: "first" })
  })

  it("holds them behind one that is already in flight", async () => {
    await seed("first", 1, { status: "sending" })
    await seed("second", 2)
    await expect(claimNext(1_000, scope)).resolves.toBeNull()
  })

  /**
   * A retry is `pending` with a future `nextAttemptAt`, never `failed`:
   * `recordFailure` stores `decideNextAttempt`'s verdict, which is `pending` or
   * `deadlettered`. This pins the shape a real retry has, so the backoff case
   * above is exercised against a status the queue can actually reach.
   */
  it("puts a retry back to pending rather than to a status nothing claims", async () => {
    await seed("first", 1)
    const status = await recordFailure({
      id: "first",
      error: new Error("flaky link"),
      nowMs: 1_000,
    })
    expect(status).toBe("pending")
    expect((await getDb().mobileOutboundQueue.get("first"))?.status).toBe("pending")
  })

  /**
   * The reclaim exists for a claim whose process died. A second runner for the
   * same scope can start while the first is still awaiting its dispatch, and a
   * blanket reclaim handed that row to both at once.
   */
  it("leaves a claim young enough to still be in flight alone", async () => {
    await seed("first", 1, { status: "sending" })
    await getDb().mobileOutboundQueue.update("first", { claimedAt: 900 })

    await expect(releaseStaleClaims(scope, 1_000)).resolves.toBe(0)
    expect((await getDb().mobileOutboundQueue.get("first"))?.status).toBe("sending")

    await expect(releaseStaleClaims(scope, 900 + CLAIM_ABANDONED_AFTER_MS)).resolves.toBe(1)
    expect((await getDb().mobileOutboundQueue.get("first"))?.status).toBe("pending")
  })

  it("reclaims a claim that carries no stamp at all", async () => {
    await seed("first", 1, { status: "sending" })

    await expect(releaseStaleClaims(scope, 1_000)).resolves.toBe(1)
    expect((await getDb().mobileOutboundQueue.get("first"))?.status).toBe("pending")
  })

  it("never lets one stalled session block another", async () => {
    await seed("blocked", 1, { nextAttemptAt: 5_000 })
    await seed("blocked-next", 2)
    await seed("free", 1, { channel: other, createdAt: 10 })

    await expect(claimNext(1_000, scope)).resolves.toMatchObject({ id: "free" })
  })

  /**
   * A terminal row has already been surfaced for the user to decide on.
   * Blocking the session behind it would freeze every future action on a row
   * nothing is going to move on its own.
   */
  it("does not block behind a row that reached a terminal state", async () => {
    await seed("dead", 1, { status: "deadlettered" })
    await seed("refused", 2, { status: "rejected" })
    await seed("next", 3)

    await expect(claimNext(1_000, scope)).resolves.toMatchObject({ id: "next" })
  })

  it("leaves legacy rows with no channel unordered, as they always were", async () => {
    await getDb().mobileOutboundQueue.put({
      id: "legacy",
      accountId: scope.accountId,
      targetId: scope.targetId,
      command: "connector_send",
      payload: {},
      status: "pending",
      attempts: 0,
      createdAt: 99,
      nextAttemptAt: 0,
      idempotencyKey: "legacy",
    })
    await seed("blocked", 1, { nextAttemptAt: 5_000 })
    await seed("blocked-next", 2)

    await expect(claimNext(1_000, scope)).resolves.toMatchObject({ id: "legacy" })
  })

  /**
   * The retry keeps its `actionId` — a dispatch that reached the Host before
   * the client gave up is recognised as a duplicate rather than applied twice —
   * but takes a fresh sequence. Re-entering at the old one would park it
   * permanently at the head of a channel whose work is already done.
   *
   * The tail is measured against what is still OUTSTANDING, not against every
   * row the table has ever held: nothing waits behind a `sent` row, and reading
   * them all meant walking the whole table inside the retry's write
   * transaction.
   */
  it("re-stamps a manual retry behind everything still outstanding on its channel", async () => {
    await seed("dead", 1, { status: "deadlettered" })
    await seed("later", 2)

    await retryDeadletter("dead", 7_000)

    const row = await getDb().mobileOutboundQueue.get("dead")
    expect(row).toMatchObject({
      status: "pending",
      attempts: 0,
      nextAttemptAt: 7_000,
      clientSeq: 3,
      actionId: "dead",
    })
    // A fresh wire key: the retry may be re-based (a changed body), and the
    // Host's RPC refuses a changed body under a key it already answered. The
    // action id is what keeps the intent deduplicated.
    expect(row?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/)
    expect(row?.idempotencyKey).not.toBe("dead")
    // `later` is now the channel head; the retry waits its turn behind it.
    await expect(claimNext(7_000, scope)).resolves.toMatchObject({ id: "later" })
  })

  it("makes a retry claimable again once its channel has drained", async () => {
    await seed("dead", 1, { status: "deadlettered" })
    await seed("later", 2, { status: "sent" as never })

    await retryDeadletter("dead", 7_000)

    expect((await getDb().mobileOutboundQueue.get("dead"))?.clientSeq).toBe(2)
    await expect(claimNext(7_000, scope)).resolves.toMatchObject({ id: "dead" })
  })

  it("keeps the idempotency key of a retried row whose Host arm deduplicates on it", async () => {
    await getDb().mobileOutboundQueue.put({
      id: "relay",
      accountId: scope.accountId,
      targetId: scope.targetId,
      command: "connector_send",
      payload: {},
      status: "deadlettered",
      attempts: 5,
      createdAt: 1,
      nextAttemptAt: 0,
      idempotencyKey: "relay-key",
    })
    await retryDeadletter("relay", 7_000)
    expect((await getDb().mobileOutboundQueue.get("relay"))?.idempotencyKey).toBe("relay-key")
  })

  it("clears the previous refusal when a rejected row is retried", async () => {
    await seed("refused", 1, { status: "rejected" })
    await getDb().mobileOutboundQueue.update("refused", {
      rejectionCode: "host_state_revision_conflict",
      currentRevision: 4,
    })

    await retryDeadletter("refused", 7_000)

    const row = await getDb().mobileOutboundQueue.get("refused")
    expect(row?.rejectionCode).toBeUndefined()
    expect(row?.currentRevision).toBeUndefined()
  })
})

describe("HostState rows across Host restarts and draft bursts", () => {
  const channel = sessionStateChannel(scope.targetId, "s-restart")

  beforeEach(async () => {
    activateAccountDatabase(scope.accountId, scope.targetId)
    await getDb().delete()
    __resetDbForTesting()
    activateAccountDatabase(scope.accountId, scope.targetId)
    setActiveRuntimeTargetContext(scope.accountId, scope.targetId)
  })

  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
  })

  function hostStateRow(
    id: string,
    clientSeq: number,
    overrides: Partial<MobileOutboundJobRow> & { kind?: "draft.replace" | "turn.abort" } = {}
  ): MobileOutboundJobRow {
    const { kind = "turn.abort", ...rest } = overrides
    const action = {
      channel: rest.channel ?? channel,
      accountId: scope.accountId,
      runtimeTargetId: scope.targetId,
      hostId: "host-authority",
      hostGeneration: 3,
      sessionId: "s-restart",
      clientId: rest.clientId ?? "client-a",
      clientSeq,
      actionId: id,
      ...(kind === "draft.replace" ? { baseRevision: 0 } : {}),
      createdAt: 1,
      action:
        kind === "draft.replace"
          ? { kind: "draft.replace" as const, text: id, attachments: [] }
          : { kind: "turn.abort" as const },
    }
    return {
      id,
      accountId: scope.accountId,
      targetId: scope.targetId,
      command: "host_state_submit",
      payload: { accountId: scope.accountId, runtimeTargetId: scope.targetId, actions: [action] },
      status: "pending",
      attempts: 0,
      createdAt: clientSeq,
      nextAttemptAt: 0,
      idempotencyKey: id,
      protocol: "host-state",
      channel: action.channel,
      hostGeneration: 3,
      clientId: action.clientId,
      clientSeq,
      actionId: id,
      ...rest,
    }
  }

  async function confirm(hostGeneration: number, hostId = "host-authority") {
    await getDb().hostStateChannels.put({
      channel,
      hostId,
      hostGeneration,
      hostSeq: 0,
      revision: 0,
      digest: "digest",
      state: createEmptyHostStateSession(scope.targetId, "s-restart"),
      updatedAt: 1,
    })
  }

  const offeredGeneration = (row: MobileOutboundJobRow | undefined) =>
    (row?.payload as { actions: Array<{ hostGeneration: number }> }).actions[0]!.hostGeneration

  describe("offerHostStateRow", () => {
    it("re-stamps a never-offered row onto the generation the same Host published", async () => {
      await getDb().mobileOutboundQueue.put(hostStateRow("a", 1))
      await confirm(5)

      const offer = await offerHostStateRow("a")

      expect(offer?.firstOffer).toBe(true)
      expect(offeredGeneration(offer?.row)).toBe(5)
      const stored = await getDb().mobileOutboundQueue.get("a")
      expect(stored).toMatchObject({ hostGeneration: 5, offeredHostGeneration: 5 })
      expect(offeredGeneration(stored)).toBe(5)
    })

    it("leaves an already-offered row on the generation it was offered under", async () => {
      await getDb().mobileOutboundQueue.put(hostStateRow("a", 1, { offeredHostGeneration: 3 }))
      await confirm(5)

      const offer = await offerHostStateRow("a")

      expect(offer?.firstOffer).toBe(false)
      expect(offeredGeneration(offer?.row)).toBe(3)
    })

    it("does not re-stamp onto another Host, or backwards", async () => {
      await getDb().mobileOutboundQueue.put(hostStateRow("a", 1))
      await confirm(5, "another-host")
      expect(offeredGeneration((await offerHostStateRow("a"))?.row)).toBe(3)

      await getDb().mobileOutboundQueue.put(hostStateRow("b", 2))
      await confirm(2)
      expect(offeredGeneration((await offerHostStateRow("b"))?.row)).toBe(3)
    })

    it("still records the offer when there is nothing to re-base", async () => {
      await getDb().mobileOutboundQueue.put(hostStateRow("a", 1))

      const offer = await offerHostStateRow("a")

      expect(offer?.firstOffer).toBe(true)
      expect(await getDb().mobileOutboundQueue.get("a")).toMatchObject({
        offeredHostGeneration: 3,
      })
    })

    it("answers null for a row that is gone", async () => {
      await expect(offerHostStateRow("missing")).resolves.toBeNull()
    })
  })

  it("forgets the offer on a failure the Host proved unapplied, and on a manual retry", async () => {
    await getDb().mobileOutboundQueue.put(hostStateRow("a", 1, { offeredHostGeneration: 3 }))
    await recordFailure({ id: "a", error: new Error("network"), nowMs: 10, random: () => 0 })
    expect((await getDb().mobileOutboundQueue.get("a"))?.offeredHostGeneration).toBe(3)

    await recordFailure({
      id: "a",
      error: new Error("stale_host_generation"),
      nowMs: 20,
      random: () => 0,
      forgetOffer: true,
    })
    expect(await getDb().mobileOutboundQueue.get("a")).not.toHaveProperty("offeredHostGeneration")

    await getDb().mobileOutboundQueue.update("a", {
      status: "rejected",
      offeredHostGeneration: 3,
      rejectionCode: "stale_host_generation",
    })
    await retryDeadletter("a", 30)
    expect(await getDb().mobileOutboundQueue.get("a")).not.toHaveProperty("offeredHostGeneration")
  })

  describe("supersededHostStateDraftIds", () => {
    it("keeps the latest never-offered draft per conversation and client", () => {
      const rows = [
        hostStateRow("d1", 1, { kind: "draft.replace" }),
        hostStateRow("abort", 2),
        hostStateRow("d3", 3, { kind: "draft.replace" }),
        hostStateRow("d4", 4, { kind: "draft.replace" }),
        hostStateRow("other-client", 1, { kind: "draft.replace", clientId: "client-b" }),
        hostStateRow("other-channel", 1, {
          kind: "draft.replace",
          channel: sessionStateChannel(scope.targetId, "s-elsewhere"),
        }),
      ]
      expect(supersededHostStateDraftIds(rows).sort()).toEqual(["d1", "d3"])
    })

    it("never collapses a draft a Host may hold or one on the wire", () => {
      const rows = [
        hostStateRow("offered", 1, { kind: "draft.replace", offeredHostGeneration: 3 }),
        hostStateRow("sending", 2, { kind: "draft.replace", status: "sending" }),
        hostStateRow("latest", 3, { kind: "draft.replace" }),
      ]
      expect(supersededHostStateDraftIds(rows)).toEqual([])
    })
  })

  it("drops superseded drafts at claim time, for a backlog queued before they were collapsed", async () => {
    await getDb().mobileOutboundQueue.bulkPut([
      hostStateRow("d1", 1, { kind: "draft.replace" }),
      hostStateRow("d2", 2, { kind: "draft.replace" }),
      hostStateRow("d3", 3, { kind: "draft.replace" }),
    ])

    await expect(claimNext(1_000, scope)).resolves.toMatchObject({ id: "d3" })
    expect((await getDb().mobileOutboundQueue.toArray()).map((row) => row.id)).toEqual(["d3"])
  })
})

describe("Stop: turn fence, priority and withdrawal", () => {
  const channel = sessionStateChannel(scope.targetId, "s-stop")

  beforeEach(async () => {
    activateAccountDatabase(scope.accountId, scope.targetId)
    await getDb().delete()
    __resetDbForTesting()
    activateAccountDatabase(scope.accountId, scope.targetId)
    setActiveRuntimeTargetContext(scope.accountId, scope.targetId)
    __resetRuntimeSnapshotForTesting()
    localStorage.clear()
    // `messages` is an encrypted table; the bubbles below need an open cipher.
    activateAccountContentCipher(
      await AccountContentCipher.createForTesting(scope.accountId, getDb().name)
    )
    await getDb().hostStateChannels.put({
      channel,
      hostId: "host-authority",
      hostGeneration: 2,
      hostSeq: 5,
      revision: 4,
      digest: "digest",
      state: {
        ...createEmptyHostStateSession(scope.targetId, "s-stop"),
        turn: "running",
        activeTurn: { turnId: "turn-1", startedAt: 50 },
      },
      updatedAt: 100,
    })
  })

  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
    __resetRuntimeSnapshotForTesting()
  })

  function negotiate(operations: string[]) {
    setRuntimeSnapshot({
      target: { id: scope.targetId, kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations, grants: [], hostStateScope },
    })
  }

  function intentOf(row: MobileOutboundJobRow | null): Record<string, unknown> {
    return (row?.payload as { actions: Array<{ action: Record<string, unknown> }> }).actions[0]
      .action
  }

  async function send(messageId: string, nowMs: number, attachments: string[] = []) {
    return enqueueHostStateIntentIfAvailable({
      sessionId: "s-stop",
      actionId: `action-${messageId}`,
      nowMs,
      action: {
        kind: "message.enqueue",
        messageId,
        text: `text of ${messageId}`,
        attachments: attachments.map((name) => ({ name, mediaType: "image/png", size: 3 })),
      },
    })
  }

  it("stamps live controls with the turn the replica shows running once the Host understands it", async () => {
    negotiate(["host_state_submit", HOST_STATE_TURN_FENCE_OPERATION])
    const abort = await enqueueHostStateIntentIfAvailable({
      sessionId: "s-stop",
      action: { kind: "turn.abort" },
    })
    const steer = await enqueueHostStateIntentIfAvailable({
      sessionId: "s-stop",
      action: { kind: "turn.steer", text: "also" },
    })
    const message = await send("m1", 10)
    expect(intentOf(abort)).toEqual({ kind: "turn.abort", expectedTurnId: "turn-1" })
    expect(intentOf(steer)).toMatchObject({ expectedTurnId: "turn-1" })
    expect(intentOf(message)).not.toHaveProperty("expectedTurnId")
  })

  it("refuses up front an intent the Host's supportedActions leaves out, queueing nothing", async () => {
    negotiate(["host_state_submit"])
    publishOfferedHostStateActions(scope.targetId, ["message.enqueue", "turn.abort"])
    try {
      await expect(
        enqueueHostStateIntentIfAvailable({
          sessionId: "s-stop",
          action: { kind: "turn.steer", text: "also" },
        })
      ).rejects.toBeInstanceOf(HostStateActionNotOfferedError)
      expect(await getDb().mobileOutboundQueue.count()).toBe(0)
      // What it does offer still goes through.
      expect(await send("m1", 10)).not.toBeNull()
    } finally {
      retractOfferedHostStateActions(scope.targetId)
    }
  })

  it("leaves controls unstamped for a Host that did not advertise the fence", async () => {
    negotiate(["host_state_submit"])
    const abort = await enqueueHostStateIntentIfAvailable({
      sessionId: "s-stop",
      action: { kind: "turn.abort" },
    })
    expect(intentOf(abort)).toEqual({ kind: "turn.abort" })
  })

  it("leaves a control unstamped when the replica shows no running turn", async () => {
    negotiate(["host_state_submit", HOST_STATE_TURN_FENCE_OPERATION])
    await getDb().hostStateChannels.update(channel, {
      state: createEmptyHostStateSession(scope.targetId, "s-stop"),
    })
    const abort = await enqueueHostStateIntentIfAvailable({
      sessionId: "s-stop",
      action: { kind: "turn.abort" },
    })
    expect(intentOf(abort)).toEqual({ kind: "turn.abort" })
  })

  it("claims a Stop ahead of the sends queued before it, but never beside one on the wire", async () => {
    negotiate(["host_state_submit"])
    const first = await send("m1", 10)
    await getDb().mobileOutboundQueue.update(first!.id, { nextAttemptAt: 50_000 })
    await send("m2", 11)
    const stop = await enqueueHostStateIntentIfAvailable({
      sessionId: "s-stop",
      nowMs: 12,
      action: { kind: "turn.abort" },
    })

    // The head is backing off; Stop goes anyway.
    await expect(claimNext(1_000, scope)).resolves.toMatchObject({ id: stop!.id })
    // While Stop is on the wire nothing else on its channel goes beside it.
    await getDb().mobileOutboundQueue.update(first!.id, { nextAttemptAt: 0 })
    await expect(claimNext(1_000, scope)).resolves.toBeNull()
    await releaseClaim(stop!.id)

    // A send already on the wire holds Stop back until it comes home.
    await getDb().mobileOutboundQueue.update(first!.id, { status: "sending", claimedAt: 1_000 })
    await expect(claimNext(1_000, scope)).resolves.toBeNull()
  })

  it("takes back only the sends no Host can have seen, with their optimistic bubbles", async () => {
    negotiate(["host_state_submit"])
    const unsent = await send("m1", 10, ["shot.png"])
    const offered = await send("m2", 11)
    await offerHostStateRow(offered!.id)
    const later = await send("m3", 12)
    await getDb().messages.bulkPut(
      ["m1", "m2", "m3"].map((id) => ({
        id,
        sessionId: "s-stop",
        role: "user" as const,
        parts: [{ type: "text" as const, text: id }],
        metadata: { hostState: { actionId: `action-${id}`, optimistic: true } },
        createdAt: 1,
      }))
    )
    await getDb().chatSearchText.bulkPut(
      ["m1", "m2", "m3"].map((messageId) => ({ messageId, sessionId: "s-stop" })) as never
    )

    await expect(withdrawUnsentHostStateMessages("s-stop")).resolves.toEqual([
      {
        actionId: "action-m1",
        messageId: "m1",
        text: "text of m1",
        attachmentNames: ["shot.png"],
      },
      { actionId: "action-m3", messageId: "m3", text: "text of m3", attachmentNames: [] },
    ])
    const left = await getDb().mobileOutboundQueue.toArray()
    expect(left.map((row) => row.id)).toEqual([offered!.id])
    expect(left.some((row) => row.id === unsent!.id || row.id === later!.id)).toBe(false)
    expect((await getDb().messages.toArray()).map((message) => message.id)).toEqual(["m2"])
    expect(await getDb().chatSearchText.toCollection().primaryKeys()).toEqual(["m2"])
  })

  it("never queues minimal for a Host whose closed validator rejects it", async () => {
    const input = {
      sessionId: "s-stop",
      action: { kind: "session.runtime", engineMode: "minimal" },
    } as const
    negotiate(["host_state_submit"])
    await expect(enqueueHostStateIntentIfAvailable(input)).rejects.toMatchObject({
      code: "host_state_action_not_offered",
    })
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
    negotiate(["host_state_submit", "host_state_ai_sdk_minimal"])
    expect(intentOf(await enqueueHostStateIntentIfAvailable(input))).toEqual(input.action)
  })

  it("offers a branch only to a Host that submits HostState and takes the field", () => {
    negotiate(["host_state_submit", HOST_STATE_MESSAGE_BRANCH_OPERATION])
    expect(hostStateMessageBranchNegotiatedIn(getRuntimeSnapshot())).toBe(true)
    negotiate(["host_state_submit"])
    expect(hostStateMessageBranchNegotiatedIn(getRuntimeSnapshot())).toBe(false)
    negotiate([HOST_STATE_MESSAGE_BRANCH_OPERATION])
    expect(hostStateMessageBranchNegotiatedIn(getRuntimeSnapshot())).toBe(false)
  })

  it("sends a next-turn message mid-turn only to a Host that holds it until the turn ends", () => {
    negotiate(["host_state_submit", HOST_STATE_ENQUEUE_AFTER_TURN_OPERATION])
    expect(hostStateEnqueueAfterTurnNegotiatedIn(getRuntimeSnapshot())).toBe(true)
    negotiate(["host_state_submit"])
    expect(hostStateEnqueueAfterTurnNegotiatedIn(getRuntimeSnapshot())).toBe(false)
    negotiate([HOST_STATE_ENQUEUE_AFTER_TURN_OPERATION])
    expect(hostStateEnqueueAfterTurnNegotiatedIn(getRuntimeSnapshot())).toBe(false)
  })

  it("withdraws a regenerate Stop overtakes without handing its question back", async () => {
    negotiate(["host_state_submit"])
    await getDb().messages.put({
      id: "anchor",
      sessionId: "s-stop",
      role: "user",
      parts: [{ type: "text", text: "the question" }],
      createdAt: 1,
    })
    await enqueueHostStateIntentIfAvailable({
      sessionId: "s-stop",
      actionId: "action-regenerate",
      nowMs: 10,
      action: {
        kind: "message.enqueue",
        messageId: "anchor",
        text: "the question",
        attachments: [],
        branch: { kind: "regenerate" },
      },
    })
    await expect(withdrawUnsentHostStateMessages("s-stop")).resolves.toEqual([])
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
    expect(await getDb().messages.get("anchor")).toBeDefined()
  })

  it("keeps a bubble the Host already confirmed, and withdraws nothing off HostState", async () => {
    negotiate(["host_state_submit"])
    await send("m1", 10)
    await getDb().messages.put({
      id: "m1",
      sessionId: "s-stop",
      role: "user",
      parts: [{ type: "text", text: "m1" }],
      metadata: { hostState: { actionId: "action-m1" } },
      createdAt: 1,
    })
    await expect(withdrawUnsentHostStateMessages("s-stop")).resolves.toHaveLength(1)
    expect(await getDb().messages.get("m1")).toBeDefined()

    negotiate([])
    await send("m2", 11)
    await expect(withdrawUnsentHostStateMessages("s-stop")).resolves.toEqual([])
  })
})
