/** @jest-environment jsdom */

import "fake-indexeddb/auto"
import { fenceWorkspaceForRemoval } from "@/lib/workspace/workspace-removal-fence"
import { invalidateTranscriptRuntime } from "@/lib/chat/transcript/revision-events"

const headless = jest.fn(() => false)
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isHeadlessHost: () => headless(),
}))
jest.mock("@/lib/chat/transcript/revision-events", () => ({
  ...jest.requireActual("@/lib/chat/transcript/revision-events"),
  invalidateTranscriptRuntime: jest.fn(async () => undefined),
}))

const archiveScratchMock = jest.fn()
// fake-indexeddb under jsdom does not keep Blobs, so media matching is pinned
// in `lib/db/message-media-versions.test.ts`; here only its use is checked.
const mockResolveCanonicalRefs = jest.fn()
jest.mock("@/lib/db/message-media-versions", () => ({
  ...jest.requireActual("@/lib/db/message-media-versions"),
  resolveCanonicalRefs: (...args: unknown[]) => mockResolveCanonicalRefs(...args),
}))
jest.mock("@/lib/task-workspace/managed-workspace", () => ({
  archiveSessionScratchWorkspace: (session: unknown) => archiveScratchMock(session),
}))

import { AccountContentCipher, activateAccountContentCipher } from "@/lib/accounts/content-cipher"

import { computeSequenceDigest } from "@cognia/agent-config-types/canonical-session"
import {
  createEmptyHostStateSession,
  hostStateDigest,
  isHostStateSnapshot,
  sessionIndexChannel,
  sessionStateChannel,
  type AllowedHostStateIntent,
  type HostStateAction,
  type HostStateMutation,
} from "@cognia/agent-config-types/host-state"
import { reprojectMessages } from "@/lib/db/chat-search-text"
import { activateAccountDatabase, __resetDbForTesting, getDb } from "@/lib/db/schema"
import { composeTurnText } from "@/lib/chat/prompt-preamble"
import {
  acquireHostStateLease,
  releaseHostStateLease,
  commitHostStateAction,
  commitHostStateRuntimeProjection,
  drainHostStateAsideContextRetirement,
  getHostStateAction,
  getHostStateMeta,
  getHostStateSnapshot,
  HOST_STATE_ENDED_TURN_MEMORY,
  markHostStateBroadcast,
  markHostStateDispatch,
  HOST_STATE_LEASE_TTL_MS,
  markHostStateSummary,
  nextEndedTurns,
  ownedSessionSeed,
  renewHostStateLease,
  validateHostStateBusinessAction,
} from "./host-state-store"
import { SessionHandoffLockedError } from "@/lib/chat/session-write-guard"
import { mediaRef } from "@/lib/db/message-media"
import type { EnvironmentChoice } from "@cognia/plugin-contract/types/project-environment"
import type { ContextSelectionRef } from "@cognia/plugin-contract/types/artifact/artifact"
import { getExecutionBroker } from "@/lib/execution/broker"

const scope = { accountId: "acct-host-state", targetId: "desktop-a", hostId: "host-opaque-a" }
const channel = sessionStateChannel(scope.targetId, "session-1")

function draftAction(overrides: Partial<HostStateAction> = {}): HostStateAction {
  return {
    channel,
    accountId: scope.accountId,
    runtimeTargetId: scope.targetId,
    hostId: scope.hostId,
    hostGeneration: 1,
    sessionId: "session-1",
    clientId: "client-a",
    clientSeq: 1,
    actionId: "action-1",
    baseRevision: 0,
    createdAt: 100,
    action: { kind: "draft.replace", text: "hello", attachments: [] },
    ...overrides,
  }
}

async function acquireWritableLease(): Promise<Awaited<ReturnType<typeof acquireHostStateLease>>> {
  const lease = await acquireHostStateLease({ hostId: scope.hostId, ownerId: "brain-a", now: 0 })
  return lease
}

describe("HostState durable store", () => {
  beforeEach(async () => {
    mockResolveCanonicalRefs
      .mockReset()
      .mockImplementation(
        jest.requireActual("@/lib/db/message-media-versions").resolveCanonicalRefs
      )
    jest.mocked(invalidateTranscriptRuntime).mockReset().mockResolvedValue(undefined)
    archiveScratchMock.mockReset().mockResolvedValue(undefined)
    activateAccountDatabase(scope.accountId, scope.targetId)
    await getDb().delete()
    __resetDbForTesting()
    activateAccountDatabase(scope.accountId, scope.targetId)
    activateAccountContentCipher(
      await AccountContentCipher.createForTesting(scope.accountId, getDb().name)
    )
    await getDb().sessions.put({
      id: "session-1",
      title: "Session",
      transcriptRevision: 0,
      createdAt: 1,
      updatedAt: 1,
    })
  }, 30_000)

  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
  })

  it("strips provenance from citation-free draft snapshot references", async () => {
    await getDb().chatDrafts.put({
      sessionId: "session-1",
      text: "draft",
      updatedAt: 1,
      attachmentRefs: [
        {
          name: "Plan.md",
          mediaType: "text/markdown",
          size: 4,
          remoteDocument: {
            v: 1,
            accountId: "private-account",
            authorizationEpoch: "epoch",
            accountBinding: { accountId: "private-account" },
          },
        },
      ],
    } as never)
    await acquireWritableLease()
    const snapshot = await getHostStateSnapshot(channel)
    expect(snapshot.state).toMatchObject({
      draft: { attachments: [{ name: "Plan.md", mediaType: "text/markdown", size: 4 }] },
    })
    expect(JSON.stringify(snapshot.state)).not.toMatch(
      /remoteDocument|private-account|authorizationEpoch|accountBinding/
    )
    expect(snapshot.digest).toBe(hostStateDigest(snapshot.state))
  })
  it("archives scratch once, keeps the transaction alive, and skips cleanup on unarchive", async () => {
    await acquireWritableLease()
    archiveScratchMock.mockImplementation(async (session: { id: string; archivedAt?: number }) => {
      expect(session.id).toBe("session-1")
      expect(session.archivedAt).toBeUndefined()
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    const input = {
      action: draftAction({ action: { kind: "session.archive" as const, archived: true } }),
      mutation: {
        kind: "conversation.changed" as const,
        conversation: "archived" as const,
        revision: 1,
      },
      now: 100,
    }
    await commitHostStateAction(input)
    expect((await getDb().sessions.get("session-1"))?.archivedAt).toBe(100)
    await commitHostStateAction(input)
    expect(archiveScratchMock).toHaveBeenCalledTimes(1)
    await commitHostStateAction({
      action: draftAction({
        actionId: "restore",
        baseRevision: 1,
        action: { kind: "session.archive", archived: false },
      }),
      mutation: { kind: "conversation.changed", conversation: "present", revision: 2 },
      now: 101,
    })
    expect((await getDb().sessions.get("session-1"))?.archivedAt).toBeUndefined()
    expect(archiveScratchMock).toHaveBeenCalledTimes(1)
  })

  it("rolls back archive and ledger on scratch failure and allows retry", async () => {
    await acquireWritableLease()
    archiveScratchMock.mockRejectedValueOnce(new Error("snapshot failed"))
    const input = {
      action: draftAction({ action: { kind: "session.archive" as const, archived: true } }),
      mutation: {
        kind: "conversation.changed" as const,
        conversation: "archived" as const,
        revision: 1,
      },
      now: 100,
    }
    await expect(commitHostStateAction(input)).rejects.toThrow("snapshot failed")
    expect((await getDb().sessions.get("session-1"))?.archivedAt).toBeUndefined()
    expect(await getDb().hostStateActions.count()).toBe(0)
    await commitHostStateAction(input)
    expect((await getDb().sessions.get("session-1"))?.archivedAt).toBe(100)
  })

  it("preserves structured handoff content and pins media references on the host", async () => {
    await acquireWritableLease()
    const turns = [
      {
        turnId: "turn",
        role: "assistant" as const,
        text: "Result",
        reasoning: "Reason",
        metadata: {
          personalMarks: [{ person: { kind: "local-person" }, source: "google-docs", markedAt: 8 }],
          personalMarkVersion: 1,
        },
        parts: [
          {
            type: "file" as const,
            uri: "cognia-media:hash",
            name: "image.png",
            mediaType: "image/png",
          },
        ],
        toolCalls: [
          { callId: "call", toolName: "read", status: "completed" as const, resultText: "found" },
        ],
      },
    ]
    await getDb().threadHandoffTickets.put({
      ticketVersion: 1,
      ticketId: "imported-ticket",
      role: "target",
      state: "preparing",
      source: {
        hostRef: "source-host",
        kind: "desktop",
        sessionId: "source-session",
        title: "Thread",
        messageCount: 1,
      },
      target: { hostRef: "target", kind: "cloud", sessionId: "imported" },
      transport: "remote-host",
      project: {},
      requirements: {
        capabilities: [],
        hostOperations: [],
        providerRefs: [],
        models: [],
        credentialProfileRefs: [],
      },
      continuation: {
        sourceRuntime: "cognia",
        fidelity: "contextual",
        sequenceDigest: computeSequenceDigest(turns),
      },
      attachments: [],
      pendingApprovals: [],
      history: [{ state: "preparing", at: 1 }],
      createdAt: 1,
      updatedAt: 1,
      expiresAt: 1000,
    })
    await commitHostStateAction({
      action: draftAction({
        actionId: "thread-handoff:imported-ticket:import",
        channel: sessionStateChannel(scope.targetId, "imported"),
        sessionId: "imported",
        action: {
          kind: "session.import",
          envelope: {
            header: {
              canonicalVersion: 1,
              canonicalSessionId: "canonical",
              sourceRuntime: "cognia",
              importFidelity: "structured",
              createdAt: new Date(0).toISOString(),
              updatedAt: new Date(0).toISOString(),
              turnCount: 1,
              sequenceDigest: computeSequenceDigest(turns),
            },
            turns,
          },
        },
      }),
      now: 1,
    })
    const message = await getDb().messages.get("imported:turn")
    expect(message?.metadata).toMatchObject({
      personalMarks: [{ person: { kind: "local-person" }, source: "google-docs", markedAt: 8 }],
      personalMarkVersion: 1,
    })
    expect(message?.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "reasoning", text: "Reason" }),
        expect.objectContaining({ type: "file", url: "cognia-media:hash" }),
        expect.objectContaining({ toolCallId: "call", output: "found" }),
      ])
    )
    expect(await getDb().messageMediaRefs.get(["imported:turn", "hash"])).toMatchObject({
      sessionId: "imported",
    })
    expect((await getDb().sessions.get("imported"))?.handoffLock).toMatchObject({
      state: "frozen",
      ticketId: "imported-ticket",
    })
    expect((await getDb().sessions.get("imported"))?.engineSession?.nativeId).toBeUndefined()
  })

  describe("thread-handoff import media (ADR-0262 S2, audit F03)", () => {
    const sourceHash = "a".repeat(64)
    const handoffTurns = () => [
      {
        turnId: "turn",
        role: "user" as const,
        text: "See image",
        parts: [
          {
            type: "file" as const,
            uri: mediaRef(sourceHash),
            name: "image.png",
            mediaType: "image/png",
          },
        ],
      },
    ]
    const putTicket = async (ticketId: string, sessionId: string, digest: string) =>
      getDb().threadHandoffTickets.put({
        ticketVersion: 1,
        ticketId,
        role: "target",
        state: "preparing",
        source: {
          hostRef: "source-host",
          kind: "desktop",
          sessionId: "source-session",
          title: "Thread",
          messageCount: 1,
        },
        target: { hostRef: "target", kind: "cloud", sessionId },
        transport: "remote-host",
        project: {},
        requirements: {
          capabilities: [],
          hostOperations: [],
          providerRefs: [],
          models: [],
          credentialProfileRefs: [],
        },
        continuation: {
          sourceRuntime: "cognia",
          fidelity: "contextual",
          sequenceDigest: computeSequenceDigest(handoffTurns()),
        },
        attachments: [
          {
            attachmentId: mediaRef(sourceHash),
            ref: "cognia-upload:staged",
            filename: "image.png",
            mediaType: "image/png",
            byteLength: 3,
            digest,
            carriage: "by-ref",
          },
        ],
        pendingApprovals: [],
        history: [{ state: "preparing", at: 1 }],
        createdAt: 1,
        updatedAt: 1,
        expiresAt: 1000,
      })
    const importAction = (ticketId: string, sessionId: string) =>
      draftAction({
        actionId: `thread-handoff:${ticketId}:import`,
        channel: sessionStateChannel(scope.targetId, sessionId),
        sessionId,
        action: {
          kind: "session.import",
          envelope: {
            header: {
              canonicalVersion: 1,
              canonicalSessionId: `canonical-${ticketId}`,
              sourceRuntime: "cognia",
              importFidelity: "structured",
              createdAt: new Date(0).toISOString(),
              updatedAt: new Date(0).toISOString(),
              turnCount: 1,
              sequenceDigest: computeSequenceDigest(handoffTurns()),
            },
            turns: handoffTurns(),
          },
        },
      })
    const versionRef = mediaRef("b".repeat(64))

    it("points imported file parts at the local copy the handoff verified", async () => {
      await acquireWritableLease()
      await putTicket("versioned", "imported-versioned", "d".repeat(64))
      mockResolveCanonicalRefs.mockResolvedValueOnce(new Map([[mediaRef(sourceHash), versionRef]]))
      await commitHostStateAction({
        action: importAction("versioned", "imported-versioned"),
        now: 1,
      })
      expect(mockResolveCanonicalRefs).toHaveBeenCalledWith([
        expect.objectContaining({ attachmentId: mediaRef(sourceHash), digest: "d".repeat(64) }),
      ])
      const message = await getDb().messages.get("imported-versioned:turn")
      expect(message?.parts).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "file", url: versionRef })])
      )
      expect(
        await getDb().messageMediaRefs.get(["imported-versioned:turn", "b".repeat(64)])
      ).toMatchObject({ sessionId: "imported-versioned" })
      expect(
        await getDb().messageMediaRefs.get(["imported-versioned:turn", sourceHash])
      ).toBeUndefined()
    })

    it("refuses the import when an attachment has no verified local copy", async () => {
      await acquireWritableLease()
      await putTicket("unverified", "imported-unverified", "d".repeat(64))
      mockResolveCanonicalRefs.mockResolvedValueOnce(null)
      await expect(
        commitHostStateAction({ action: importAction("unverified", "imported-unverified"), now: 1 })
      ).rejects.toMatchObject({ code: "host_state_attachment_unresolvable" })
      expect(await getDb().sessions.get("imported-unverified")).toBeUndefined()
      expect(await getDb().messages.get("imported-unverified:turn")).toBeUndefined()
    })

    it("does not resolve media for an import that is not a handoff", async () => {
      await acquireWritableLease()
      await commitHostStateAction({
        action: { ...importAction("plain", "imported-plain"), actionId: "plain-import" },
        now: 1,
      })
      expect(mockResolveCanonicalRefs).not.toHaveBeenCalled()
      expect((await getDb().messages.get("imported-plain:turn"))?.parts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "file", url: mediaRef(sourceHash) }),
        ])
      )
    })
  })

  it("commits state and the semantic receipt in one ordered transaction", async () => {
    await expect(acquireWritableLease()).resolves.toMatchObject({ hostGeneration: 1, hostSeq: 0 })

    const first = await commitHostStateAction({
      action: draftAction(),
      mutation: {
        kind: "draft.replaced",
        text: "hello",
        attachments: [],
        draftRevision: 1,
        revision: 1,
      },
      now: 101,
    })
    const duplicate = await commitHostStateAction({
      action: draftAction(),
      mutation: {
        kind: "draft.replaced",
        text: "ignored duplicate",
        attachments: [],
        draftRevision: 2,
        revision: 2,
      },
      now: 102,
    })

    expect(first.event).toMatchObject({ outcome: "applied", hostSeq: 1 })
    expect(duplicate).toEqual({ ...first, duplicate: true })
    await expect(getHostStateSnapshot(channel)).resolves.toMatchObject({
      cutHostSeq: 1,
      hostGeneration: 1,
      state: { revision: 1, draft: { text: "hello", revision: 1 } },
    })
    await expect(getDb().hostStateActions.count()).resolves.toBe(1)
  })

  it("refuses a different payload redelivered under a known action id", async () => {
    await acquireWritableLease()
    await commitHostStateAction({
      action: draftAction(),
      mutation: {
        kind: "draft.replaced",
        text: "hello",
        attachments: [],
        draftRevision: 1,
        revision: 1,
      },
      now: 101,
    })
    await expect(
      commitHostStateAction({
        action: draftAction({
          action: { kind: "draft.replace", text: "something else", attachments: [] },
        }),
        now: 102,
      })
    ).rejects.toMatchObject({ code: "host_state_action_conflict" })
    await expect(getDb().hostStateActions.count()).resolves.toBe(1)
  })

  it("drops a row's retained intent once nothing is left to do, keeping the receipt", async () => {
    await acquireWritableLease()
    await commitHostStateAction({
      action: draftAction({ action: { kind: "turn.abort" } }),
      runtimeDispatchRequired: true,
      now: 101,
    })
    await markHostStateDispatch(1, "action-1", { state: "completed" }, 102)
    // Still owes a broadcast and a summary: the intent stays for recovery.
    await expect(getHostStateAction(1, "action-1")).resolves.toHaveProperty("action")
    await markHostStateBroadcast(1, "action-1", 103)
    await markHostStateSummary(1, "action-1", 104)
    const settled = await getHostStateAction(1, "action-1")
    expect(settled).not.toHaveProperty("action")
    expect(settled).toMatchObject({ dispatchState: "completed", outcome: "applied" })
    // A redelivery is still answered from the receipt.
    await expect(
      commitHostStateAction({
        action: draftAction({ action: { kind: "turn.abort" } }),
        runtimeDispatchRequired: true,
        now: 105,
      })
    ).resolves.toMatchObject({ duplicate: true })
  })

  it("persists a visible conflict without changing confirmed state", async () => {
    await acquireWritableLease()
    await commitHostStateAction({
      action: draftAction(),
      mutation: {
        kind: "draft.replaced",
        text: "hello",
        attachments: [],
        draftRevision: 1,
        revision: 1,
      },
      now: 1,
    })

    const conflict = await commitHostStateAction({
      action: draftAction({ actionId: "action-2", clientSeq: 2, baseRevision: 0 }),
      mutation: {
        kind: "draft.replaced",
        text: "stale",
        attachments: [],
        draftRevision: 2,
        revision: 2,
      },
      now: 2,
    })

    expect(conflict.event).toMatchObject({
      outcome: "conflicted",
      hostSeq: 2,
      rejection: { code: "host_state_revision_conflict", currentRevision: 1 },
    })
    await expect(getHostStateSnapshot(channel)).resolves.toMatchObject({
      cutHostSeq: 2,
      state: { revision: 1, draft: { text: "hello" } },
    })
  })

  it("fences a second brain until lease expiry and rejects stale generations", async () => {
    await acquireWritableLease()
    await expect(
      acquireHostStateLease({ hostId: scope.hostId, ownerId: "brain-b", now: 20_000 })
    ).rejects.toThrow("host_state_lease_held")
    await renewHostStateLease({ ownerId: "brain-a", hostGeneration: 1, now: 20_000 })

    const next = await acquireHostStateLease({
      hostId: scope.hostId,
      ownerId: "brain-b",
      now: 51_000,
    })
    expect(next).toMatchObject({ hostGeneration: 2, hostSeq: 0 })
    await expect(
      commitHostStateAction({
        action: draftAction(),
        mutation: {
          kind: "draft.replaced",
          text: "stale host",
          attachments: [],
          draftRevision: 1,
          revision: 1,
        },
        now: 51_001,
      })
    ).rejects.toThrow("stale_host_generation")
  })

  it("hands a released lease on at once, and only the owner's own", async () => {
    await acquireWritableLease()
    // Neither another owner nor an older generation can give it away.
    await releaseHostStateLease({ ownerId: "brain-b", hostGeneration: 1, now: 100 })
    await releaseHostStateLease({ ownerId: "brain-a", hostGeneration: 0, now: 100 })
    await expect(
      acquireHostStateLease({ hostId: scope.hostId, ownerId: "brain-b", now: 101 })
    ).rejects.toThrow("host_state_lease_held")

    await releaseHostStateLease({ ownerId: "brain-a", hostGeneration: 1, now: 200 })
    // Who gave it up writes no more, even before anyone else has it.
    await expect(
      commitHostStateAction({
        action: draftAction(),
        mutation: {
          kind: "draft.replaced",
          text: "after the stop",
          attachments: [],
          draftRevision: 1,
          revision: 1,
        },
        now: 201,
      })
    ).rejects.toThrow("host_state_lease_expired")
    await expect(
      acquireHostStateLease({ hostId: scope.hostId, ownerId: "brain-b", now: 201 })
    ).resolves.toMatchObject({ hostGeneration: 2, leaseOwnerId: "brain-b" })

    // A late release of the old owner leaves the new one alone.
    await releaseHostStateLease({ ownerId: "brain-a", hostGeneration: 1, now: 202 })
    await expect(getHostStateMeta()).resolves.toMatchObject({
      leaseOwnerId: "brain-b",
      leaseExpiresAt: 201 + HOST_STATE_LEASE_TTL_MS,
    })
  })

  it("takes over the lease of an owner known to be gone, and of no other", async () => {
    await acquireHostStateLease({ hostId: scope.hostId, ownerId: "brain-a", now: 100 })
    await expect(
      acquireHostStateLease({
        hostId: scope.hostId,
        ownerId: "brain-c",
        goneOwnerId: "brain-b",
        now: 101,
      })
    ).rejects.toThrow("host_state_lease_held")
    const takeOver = (ownerId: string, now: number) =>
      acquireHostStateLease({ hostId: scope.hostId, ownerId, goneOwnerId: "brain-a", now })
    await expect(takeOver("brain-b", 102)).resolves.toMatchObject({
      hostGeneration: 2,
      leaseOwnerId: "brain-b",
    })
    // Two windows saw the same owner gone: the second finds the first there.
    await expect(takeOver("brain-c", 103)).rejects.toThrow("host_state_lease_held")
  })

  it("renews a lease that lapsed while the computer slept, unless another owner took over", async () => {
    await acquireHostStateLease({ hostId: scope.hostId, ownerId: "brain-a", now: 0 })
    const woken = 3_600_000
    await expect(
      renewHostStateLease({ ownerId: "brain-a", hostGeneration: 1, now: woken })
    ).resolves.toMatchObject({ hostGeneration: 1, leaseExpiresAt: woken + HOST_STATE_LEASE_TTL_MS })

    const taken = woken + HOST_STATE_LEASE_TTL_MS
    await acquireHostStateLease({ hostId: scope.hostId, ownerId: "brain-b", now: taken })
    await expect(
      renewHostStateLease({ ownerId: "brain-a", hostGeneration: 1, now: taken })
    ).rejects.toThrow("stale_host_generation")
  })

  it("commits nothing for a projection that no longer applies to the state it finds", async () => {
    await acquireWritableLease()
    const before = await getHostStateSnapshot(channel)
    const seqBefore = (await getHostStateMeta()).hostSeq
    const seen: unknown[] = []
    const committed = await commitHostStateRuntimeProjection({
      hostId: scope.hostId,
      hostGeneration: 1,
      ownerId: "brain-a",
      channel,
      envelopeId: "instant-title:never",
      envelopeDigest: "never",
      mutation: (state) => {
        seen.push(state)
        return null
      },
      now: 2,
    })
    expect(committed).toEqual({ event: null, duplicate: false })
    expect(seen).toHaveLength(1)
    // No ledger row, no sequence, no revision: as if never asked.
    await expect(getHostStateAction(1, "runtime:instant-title:never")).resolves.toBeUndefined()
    expect(await getHostStateSnapshot(channel)).toMatchObject({
      revision: before.revision,
      state: before.state,
    })
    expect((await getHostStateMeta()).hostSeq).toBe(seqBefore)
  })

  it("keeps the runtime's ended turns on the Host only, across a client action", async () => {
    await acquireWritableLease()
    const project = (
      envelopeId: string,
      mutation: HostStateMutation,
      ended?: { turnId: string; at: number }[]
    ) =>
      commitHostStateRuntimeProjection({
        hostId: scope.hostId,
        hostGeneration: 1,
        ownerId: "brain-a",
        channel,
        envelopeId,
        envelopeDigest: envelopeId,
        mutation: () => mutation,
        ...(ended ? { turnMemory: () => ({ ended }) } : {}),
        now: 2,
      })
    const seen: unknown[] = []
    await project("start-1", { kind: "turn.started", turnId: "turn-1", startedAt: 2, revision: 1 })
    await project("end-1", { kind: "turn.settled", turn: "completed", revision: 2 }, [
      { turnId: "turn-1", at: 9 },
    ])
    await commitHostStateAction({
      action: draftAction({ baseRevision: 2 }),
      mutation: {
        kind: "draft.replaced",
        text: "next",
        attachments: [],
        draftRevision: 1,
        revision: 3,
      },
      now: 3,
    })
    await commitHostStateRuntimeProjection({
      hostId: scope.hostId,
      hostGeneration: 1,
      ownerId: "brain-a",
      channel,
      envelopeId: "probe",
      envelopeDigest: "probe",
      mutation: (_state, memory) => {
        seen.push(memory)
        return null
      },
      now: 4,
    })
    expect(seen).toEqual([{ endedTurns: [{ turnId: "turn-1", at: 9 }] }])
    // Never part of the published snapshot or its digest.
    const snapshot = await getHostStateSnapshot(channel)
    expect(JSON.stringify(snapshot)).not.toContain("endedTurns")
    expect(isHostStateSnapshot(snapshot)).toBe(true)
  })

  it("bounds the ended-turn memory, newest last, and forgets a turn that runs again", () => {
    const many = Array.from({ length: HOST_STATE_ENDED_TURN_MEMORY + 3 }, (_, index) => ({
      turnId: `t${index}`,
      at: index,
    }))
    const kept = nextEndedTurns([], { ended: many })
    expect(kept).toHaveLength(HOST_STATE_ENDED_TURN_MEMORY)
    expect(kept.at(-1)).toEqual({
      turnId: `t${HOST_STATE_ENDED_TURN_MEMORY + 2}`,
      at: HOST_STATE_ENDED_TURN_MEMORY + 2,
    })
    expect(kept[0].turnId).toBe("t3")
    // Ending one again moves it to the newest end, with its newer time.
    expect(
      nextEndedTurns(
        [
          { turnId: "a", at: 1 },
          { turnId: "b", at: 2 },
        ],
        { ended: [{ turnId: "a", at: 5 }] }
      )
    ).toEqual([
      { turnId: "b", at: 2 },
      { turnId: "a", at: 5 },
    ])
    expect(nextEndedTurns([{ turnId: "a", at: 1 }], { resumed: "a" })).toEqual([])
    expect(nextEndedTurns(undefined, null)).toEqual([])
    // Preserves optional attemptId and endSequence without polluting entries that omit them.
    expect(
      nextEndedTurns([], {
        ended: [{ turnId: "a", at: 10, attemptId: "attempt-a", endSequence: 2 }],
      })
    ).toEqual([{ turnId: "a", at: 10, attemptId: "attempt-a", endSequence: 2 }])
  })

  it("refreshes restarted projections from session rows while retaining live channel state", async () => {
    await acquireWritableLease()
    await commitHostStateAction({
      action: draftAction(),
      mutation: {
        kind: "draft.replaced",
        text: "saved draft",
        attachments: [],
        draftRevision: 1,
        revision: 1,
      },
      now: 1,
    })
    await commitHostStateRuntimeProjection({
      hostId: scope.hostId,
      hostGeneration: 1,
      ownerId: "brain-a",
      channel,
      envelopeId: "running",
      envelopeDigest: "running",
      mutation: () => ({ kind: "turn.started", turnId: "turn-1", startedAt: 2, revision: 2 }),
      now: 2,
    })
    const before = await getHostStateSnapshot(channel)
    const indexChannel = sessionIndexChannel(scope.targetId)
    await getHostStateSnapshot(indexChannel)
    await getDb().sessions.update("session-1", {
      title: "Account sync title",
      archivedAt: 3,
      transcriptRevision: 7,
      updatedAt: 3,
    })
    await getDb().sessions.put({
      id: "synced-session",
      title: "New synced session",
      transcriptRevision: 4,
      createdAt: 3,
      updatedAt: 3,
    })

    // A lease renewal must not silently rewrite the current ordered stream.
    await acquireHostStateLease({ hostId: scope.hostId, ownerId: "brain-a", now: 10 })
    expect((await getHostStateSnapshot(channel)).state).toEqual(before.state)
    await acquireHostStateLease({ hostId: scope.hostId, ownerId: "brain-b", now: 31_000 })

    const refreshed = await getHostStateSnapshot(channel)
    expect(refreshed).toMatchObject({
      hostGeneration: 2,
      cutHostSeq: 0,
      revision: before.revision,
      state: {
        ...before.state,
        title: "Account sync title",
        conversation: "archived",
        transcriptRevision: 7,
      },
    })
    expect(refreshed.digest).toBe(hostStateDigest(refreshed.state))
    expect((await getHostStateSnapshot(indexChannel)).state).toMatchObject({
      sessions: expect.arrayContaining([
        {
          sessionId: "session-1",
          title: "Account sync title",
          conversation: "archived",
          turn: "running",
          revision: 2,
          transcriptRevision: 7,
        },
        {
          sessionId: "synced-session",
          title: "New synced session",
          conversation: "present",
          turn: "idle",
          revision: 0,
          transcriptRevision: 4,
        },
      ]),
    })
  })

  it("tombstones sessions removed while the host was stopped instead of restoring them from its index", async () => {
    await acquireWritableLease()
    await getHostStateSnapshot(channel)
    const indexChannel = sessionIndexChannel(scope.targetId)
    await getHostStateSnapshot(indexChannel)
    await getDb().sessions.delete("session-1")
    await acquireHostStateLease({ hostId: scope.hostId, ownerId: "brain-b", now: 31_000 })
    const deleted = await getHostStateSnapshot(channel)
    expect(deleted.state).toMatchObject({
      conversation: "tombstoned",
      tombstone: { deletedAt: 31_000, hostSeq: 0 },
    })
    expect((await getHostStateSnapshot(indexChannel)).state).toMatchObject({
      sessions: [
        expect.objectContaining({
          sessionId: "session-1",
          conversation: "tombstoned",
          tombstone: { deletedAt: 31_000, hostSeq: 0 },
        }),
      ],
    })
    expect(deleted.digest).toBe(hostStateDigest(deleted.state))
    expect(await getDb().sessions.get("session-1")).toBeUndefined()

    // A stale replicated row must not undo an already durable deletion.
    await getDb().sessions.put({
      id: "session-1",
      title: "Stale sync copy",
      transcriptRevision: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    await acquireHostStateLease({ hostId: scope.hostId, ownerId: "brain-c", now: 62_000 })
    expect((await getHostStateSnapshot(channel)).state).toEqual(deleted.state)
    expect((await getHostStateSnapshot(indexChannel)).state).toMatchObject({
      sessions: [expect.objectContaining({ conversation: "tombstoned" })],
    })
  })

  describe("session.create seed", () => {
    const createChannel = sessionStateChannel(scope.targetId, "session-new")
    function createAction(
      intent: Extract<AllowedHostStateIntent, { kind: "session.create" }>
    ): HostStateAction {
      return draftAction({
        channel: createChannel,
        sessionId: "session-new",
        actionId: "create-action",
        baseRevision: undefined,
        action: intent,
      })
    }

    beforeEach(async () => {
      await getDb().projects.put({
        id: "project-host",
        name: "Host workspace",
        roots: [],
        createdAt: 1,
        updatedAt: 1,
        lastAccessedAt: 1,
      } as never)
      await getDb().characters.put({
        id: "agent-host",
        name: "Host agent",
        isBuiltIn: false,
        updatedAt: 1,
      } as never)
    })

    it("keeps only the workspace and agent this Host owns, and still admits the create", async () => {
      await expect(
        ownedSessionSeed({
          projectId: "project-browser-only",
          characterId: "agent-elsewhere",
          model: "m",
          provider: "openai",
        })
      ).resolves.toEqual({ model: "m", provider: "openai" })
      await expect(
        ownedSessionSeed({ projectId: "project-host", characterId: "agent-host" })
      ).resolves.toEqual({ projectId: "project-host", characterId: "agent-host" })
      // Nothing the Host owns and no picks: no seed at all, a bare row.
      await expect(ownedSessionSeed({ projectId: "project-browser-only" })).resolves.toBeUndefined()
      await expect(ownedSessionSeed(undefined)).resolves.toBeUndefined()
      // A paired client's own workspace is normal, so it is never a refusal.
      await expect(
        validateHostStateBusinessAction(
          createAction({ kind: "session.create", seed: { projectId: "project-browser-only" } })
        )
      ).resolves.toBeUndefined()
    })

    it("P5d drops even an owned workspace and keeps only a partition-owned character", async () => {
      await expect(
        ownedSessionSeed(
          { projectId: "project-host", characterId: "agent-host", model: "m" },
          { partition: true }
        )
      ).resolves.toEqual({ characterId: "agent-host", model: "m" })
      await expect(
        ownedSessionSeed(
          { projectId: "project-host", characterId: "agent-elsewhere" },
          { partition: true }
        )
      ).resolves.toBeUndefined()
    })

    it("p6e keeps a catalogued agent runtime only for a partition", async () => {
      await expect(
        ownedSessionSeed({ agentRuntimeId: "claude-agent-acp", model: "m" }, { partition: true })
      ).resolves.toEqual({ agentRuntimeId: "claude-agent-acp", model: "m" })
      // The operator profile picks runtimes through its own composer, not the seed.
      await expect(
        ownedSessionSeed({ agentRuntimeId: "claude-agent-acp", model: "m" })
      ).resolves.toEqual({ model: "m" })
      // An id the bundled catalog does not know is never stored.
      await expect(
        ownedSessionSeed({ agentRuntimeId: "rogue-agent" }, { partition: true })
      ).resolves.toBeUndefined()
    })

    it("p6e writes the seeded agent runtime onto the session row", async () => {
      await acquireWritableLease()
      await commitHostStateAction({
        action: createAction({
          kind: "session.create",
          seed: { agentRuntimeId: "claude-agent-acp" },
        }),
        sessionSeed: { agentRuntimeId: "claude-agent-acp" },
        mutation: { kind: "session.renamed", title: "New conversation", revision: 1 },
        now: 23,
      })
      await expect(getDb().sessions.get("session-new")).resolves.toMatchObject({
        programmaticCreator: "host-state",
        agentRuntimeId: "claude-agent-acp",
      })
    })

    it("writes the seeded choices onto the Host's session row", async () => {
      await acquireWritableLease()
      await commitHostStateAction({
        action: createAction({
          kind: "session.create",
          title: "Plan the launch",
          seed: {
            projectId: "project-host",
            characterId: "agent-host",
            model: "gpt-test",
            provider: "openai",
          },
        }),
        sessionSeed: {
          projectId: "project-host",
          characterId: "agent-host",
          model: "gpt-test",
          provider: "openai",
        },
        mutation: { kind: "session.renamed", title: "Plan the launch", revision: 1 },
        now: 20,
      })
      await expect(getDb().sessions.get("session-new")).resolves.toMatchObject({
        title: "Plan the launch",
        titleAuto: false,
        projectId: "project-host",
        characterId: "agent-host",
        model: "gpt-test",
        providerOverride: "openai",
        createdAt: 20,
      })
    })

    it("never writes a seed straight from the wire", async () => {
      await acquireWritableLease()
      await commitHostStateAction({
        action: createAction({
          kind: "session.create",
          seed: { projectId: "project-browser-only", model: "m" },
        }),
        mutation: { kind: "session.renamed", title: "New conversation", revision: 1 },
        now: 22,
      })
      const row = await getDb().sessions.get("session-new")
      expect(row).not.toHaveProperty("projectId")
      expect(row).not.toHaveProperty("model")
    })

    it.each([
      ["project-browser-only", "root", "host_state_project_not_found"],
      ["project-host", "deleted", "host_state_root_not_found"],
    ])(
      "rejects an unfulfillable placement for %s in the creation receipt",
      async (projectId, rootId, code) => {
        await acquireWritableLease()
        const seed = { projectId, execution: { location: "local" as const, rootId } }
        const result = await commitHostStateAction({
          action: createAction({ kind: "session.create", seed }),
          sessionSeed: await ownedSessionSeed(seed),
          mutation: { kind: "session.renamed", title: "Do not misplace", revision: 1 },
          now: 30,
        })
        expect(result.event).toMatchObject({ outcome: "rejected", rejection: { code } })
        expect(await getDb().sessions.get("session-new")).toBeUndefined()
      }
    )

    it("refuses stale environments instead of running with project defaults", async () => {
      await getDb().projects.update("project-host", {
        roots: [{ id: "root", path: "/host/root", isPrimary: true } as never],
      })
      await acquireWritableLease()
      const seed = {
        projectId: "project-host",
        execution: {
          location: "local" as const,
          rootId: "root",
          environment: { kind: "environment" as const, environmentId: "removed" },
        },
      }
      const result = await commitHostStateAction({
        action: createAction({ kind: "session.create", seed }),
        sessionSeed: await ownedSessionSeed(seed),
        mutation: { kind: "session.renamed", title: "Invalid environment", revision: 1 },
        now: 30,
      })
      expect(result.event).toMatchObject({
        outcome: "rejected",
        rejection: { code: "host_state_environment_unavailable" },
      })
      expect(await getDb().sessions.get("session-new")).toBeUndefined()
    })

    it("refuses another workspace's environment, and makes none up for one it does not have", async () => {
      await getDb().projects.update("project-host", {
        roots: [{ id: "root", path: "/host/root", isPrimary: true } as never],
      })
      await getDb().projectEnvironments.put({
        id: "theirs",
        projectId: "elsewhere",
        isEnabled: true,
      } as never)
      await acquireWritableLease()
      headless.mockReturnValue(true)
      try {
        for (const environmentId of ["theirs", "env-of-the-phone"]) {
          const seed = {
            projectId: "project-host",
            execution: {
              location: "local" as const,
              rootId: "root",
              environment: { kind: "environment" as const, environmentId },
            },
          }
          const { event } = await commitHostStateAction({
            action: {
              ...createAction({ kind: "session.create", seed }),
              actionId: `create-${environmentId}`,
            },
            sessionSeed: await ownedSessionSeed(seed),
            mutation: { kind: "session.renamed", title: "From the phone", revision: 1 },
            now: 30,
          })
          expect(event).toMatchObject({
            outcome: "rejected",
            rejection: { code: "host_state_environment_unavailable" },
          })
        }
        expect(await getDb().projectEnvironments.get("env-of-the-phone")).toBeUndefined()
      } finally {
        headless.mockReturnValue(false)
      }
    })

    it("persists executionContext from a validated execution seed on session.create (F2)", async () => {
      await getDb().projects.put({
        id: "project-exec",
        name: "Exec Project",
        roots: [
          { id: "r-primary", path: "/host/primary", isPrimary: true },
          { id: "r-secondary", path: "/host/secondary", isPrimary: false },
        ],
        createdAt: 1,
        updatedAt: 1,
      } as never)

      await getDb().projectEnvironments.put({
        id: "env-py",
        projectId: "project-exec",
        isEnabled: true,
      } as never)
      const seed = await ownedSessionSeed({
        projectId: "project-exec",
        execution: {
          location: "managedWorktree",
          mode: "managed",
          rootId: "r-secondary",
          environment: { kind: "environment", environmentId: "env-py" },
          worktreeName: "feat/ref-check",
          base: { kind: "gitRef", gitRef: "origin/release" },
        },
      })
      expect(seed).toEqual({
        projectId: "project-exec",
        execution: {
          location: "managedWorktree",
          mode: "managed",
          rootId: "r-secondary",
          environment: { kind: "environment", environmentId: "env-py" },
          worktreeName: "feat/ref-check",
          base: { kind: "gitRef", gitRef: "origin/release" },
        },
      })

      // Unknown rootId is dropped rather than trusted.
      await expect(
        ownedSessionSeed({
          projectId: "project-exec",
          execution: {
            location: "local",
            rootId: "r-unknown",
            environment: { kind: "environment", environmentId: "env-py" },
          },
        })
      ).resolves.toEqual({
        projectId: "project-exec",
        execution: {
          location: "local",
          environment: { kind: "environment", environmentId: "env-py" },
        },
      })

      // Unowned project drops execution too so Host never synthesizes an empty
      // executionContext (`projectId: ""`) that would clobber mobile on sync.
      await expect(
        ownedSessionSeed({
          projectId: "project-not-on-host",
          model: "gpt-test",
          execution: { location: "managedWorktree", base: { kind: "gitRef", gitRef: "main" } },
        })
      ).resolves.toEqual({ model: "gpt-test" })

      await acquireWritableLease()
      await commitHostStateAction({
        action: createAction({
          kind: "session.create",
          title: "Branch task",
          seed,
        }),
        sessionSeed: seed,
        mutation: { kind: "session.renamed", title: "Branch task", revision: 1 },
        now: 30,
      })

      const row = await getDb().sessions.get("session-new")
      expect(row?.executionContext).toMatchObject({
        location: "managedWorktree",
        projectId: "project-exec",
        projectRoot: "/host/secondary",
        rootId: "r-secondary",
        environment: { kind: "environment", environmentId: "env-py" },
        requestedWorktreeName: "feat/ref-check",
        execution: {
          mode: "managed",
          base: { kind: "gitRef", gitRef: "origin/release" },
        },
      })
    })

    it("keeps a title-only create to the bare row it always wrote", async () => {
      await acquireWritableLease()
      await commitHostStateAction({
        action: createAction({ kind: "session.create" }),
        mutation: { kind: "session.renamed", title: "New conversation", revision: 1 },
        now: 21,
      })
      const row = await getDb().sessions.get("session-new")
      expect(row).toMatchObject({ title: "New conversation", titleAuto: true })
      expect(row).not.toHaveProperty("projectId")
      expect(row).not.toHaveProperty("characterId")
      expect(row).not.toHaveProperty("model")
      expect(row).not.toHaveProperty("providerOverride")
    })
  })

  it("persists queued messages and transcript edits in the ledger transaction", async () => {
    await getDb().sessions.update("session-1", { title: "New conversation", titleAuto: true })
    await acquireWritableLease()
    const messageAction = draftAction({
      actionId: "message-action",
      baseRevision: undefined,
      action: {
        kind: "message.enqueue",
        messageId: "message-1",
        text: "original",
        attachments: [],
      },
    })
    await commitHostStateAction({
      action: messageAction,
      mutation: {
        kind: "message.queued",
        message: {
          actionId: "message-action",
          messageId: "message-1",
          text: "original",
          attachments: [],
          clientId: "client-a",
        },
        operation: {
          actionId: "message-action",
          kind: "message.enqueue",
          status: "accepted",
          clientId: "client-a",
          createdAt: 10,
          updatedAt: 10,
        },
        draftRevision: 1,
        revision: 1,
      },
      now: 10,
    })
    expect(await getDb().messages.get("message-1")).toMatchObject({
      sessionId: "session-1",
      role: "user",
      parts: [{ type: "text", text: "original" }],
    })
    await expect(getDb().sessions.get("session-1")).resolves.toMatchObject({
      title: "original",
      titleAuto: true,
      // Queueing writes the message row but does NOT advance the transcript
      // revision — the key clients reconcile on. A send whose dispatch later
      // fails must not have invited every replica to refetch.
      transcriptRevision: 0,
      lastMessagePreview: "original",
    })

    await commitHostStateAction({
      action: draftAction({
        actionId: "edit-action",
        clientSeq: 2,
        baseRevision: 1,
        action: { kind: "transcript.edit", messageId: "message-1", text: "edited" },
      }),
      mutation: { kind: "transcript.revised", transcriptRevision: 2, revision: 2 },
      now: 11,
    })
    await expect(getDb().messages.get("message-1")).resolves.toMatchObject({
      parts: [{ type: "text", text: "edited" }],
    })
  })

  it("keeps the references a queued message was sent with on its stored row", async () => {
    await acquireWritableLease()
    const mentions = [{ kind: "entity" as const, id: "session:s9", label: "Sprint planning" }]
    const promptPreamble = {
      sections: ["references" as const],
      references: [{ kind: "entity" as const, entityKind: "session" as const, title: "Sprint" }],
    }
    await commitHostStateAction({
      action: draftAction({
        actionId: "cited-action",
        baseRevision: undefined,
        action: {
          kind: "message.enqueue",
          messageId: "cited-1",
          text: "compare",
          attachments: [],
          mentions,
          promptPreamble,
        },
      }),
      mutation: {
        kind: "message.queued",
        message: {
          actionId: "cited-action",
          messageId: "cited-1",
          text: "compare",
          attachments: [],
          clientId: "client-a",
          mentions,
          promptPreamble,
        },
        operation: {
          actionId: "cited-action",
          kind: "message.enqueue",
          status: "accepted",
          clientId: "client-a",
          createdAt: 10,
          updatedAt: 10,
        },
        draftRevision: 1,
        revision: 1,
      },
      now: 10,
    })
    const stored = await getDb().messages.get("cited-1")
    // The row the backlink index walks, not only the queue copy.
    expect(stored?.metadata).toMatchObject({ mentions, promptPreamble })
  })

  it("titles and previews a queued message by the person's words, not its envelope", async () => {
    // Audit D02: the title and the list preview opened with "<cognia_context_…".
    const { text } = composeTurnText("compare these", [{ kind: "references", text: "SNAP" }], {
      nonce: "feedface06",
    })
    await getDb().sessions.update("session-1", { title: "New conversation", titleAuto: true })
    await acquireWritableLease()
    await commitHostStateAction({
      action: draftAction({
        actionId: "enveloped-action",
        baseRevision: undefined,
        action: { kind: "message.enqueue", messageId: "enveloped-1", text, attachments: [] },
      }),
      mutation: {
        kind: "message.queued",
        message: {
          actionId: "enveloped-action",
          messageId: "enveloped-1",
          text,
          attachments: [],
          clientId: "client-a",
        },
        operation: {
          actionId: "enveloped-action",
          kind: "message.enqueue",
          status: "accepted",
          clientId: "client-a",
          createdAt: 10,
          updatedAt: 10,
        },
        draftRevision: 1,
        revision: 1,
      },
      now: 10,
    })
    await expect(getDb().sessions.get("session-1")).resolves.toMatchObject({
      title: "compare these",
      lastMessagePreview: "compare these",
    })
  })

  describe("a branched enqueue (regenerate, edit)", () => {
    async function seedTurn() {
      await getDb().messages.bulkPut([
        {
          id: "u1",
          sessionId: "session-1",
          role: "user",
          parts: [{ type: "text", text: "question" }],
          createdAt: 1,
        },
        {
          id: "a1",
          sessionId: "session-1",
          role: "assistant",
          parts: [{ type: "text", text: "answer" }],
          createdAt: 2,
        },
      ])
      await getDb().sessions.update("session-1", { activeBranchByGroup: { u1: "a1" } })
    }

    function branchAction(
      messageId: string,
      branch: { kind: "regenerate" } | { kind: "edit"; editsMessageId: string }
    ): HostStateAction {
      return draftAction({
        actionId: `branch-${messageId}`,
        baseRevision: undefined,
        action: { kind: "message.enqueue", messageId, text: "question", attachments: [], branch },
      })
    }

    function queued(action: HostStateAction) {
      const intent = action.action as Extract<AllowedHostStateIntent, { kind: "message.enqueue" }>
      return {
        kind: "message.queued" as const,
        message: {
          actionId: action.actionId,
          messageId: intent.messageId,
          text: intent.text,
          attachments: [],
          clientId: "client-a",
        },
        operation: {
          actionId: action.actionId,
          kind: "message.enqueue" as const,
          status: "accepted" as const,
          clientId: "client-a",
          createdAt: 10,
          updatedAt: 10,
        },
        draftRevision: 1,
        revision: 1,
      }
    }

    it("regenerates without adding a question, keeping the reply as a sibling", async () => {
      await seedTurn()
      await acquireWritableLease()
      const action = branchAction("u1", { kind: "regenerate" })
      await expect(validateHostStateBusinessAction(action)).resolves.toBeUndefined()
      await commitHostStateAction({ action, mutation: queued(action), now: 10 })

      const rows = await getDb().messages.where("sessionId").equals("session-1").toArray()
      expect(rows.map((message) => message.id).sort()).toEqual(["a1", "u1"])
      expect(rows.find((message) => message.id === "u1")?.parts).toEqual([
        { type: "text", text: "question" },
      ])
      expect(rows.find((message) => message.id === "a1")?.metadata).toMatchObject({
        branchGroupId: "u1",
        branchIndex: 0,
      })
      // The pick goes, so the reply the turn adds is the one shown.
      expect((await getDb().sessions.get("session-1"))?.activeBranchByGroup).toEqual({})
    })

    it("keeps a follow-up on the version of the question this Host shows", async () => {
      await seedTurn()
      await getDb().messages.update("u1", {
        metadata: { branchGroupId: "edit::u1", branchIndex: 0 },
      })
      await getDb().messages.update("a1", { metadata: { branchOwnerId: "u1" } })
      await getDb().messages.bulkPut([
        {
          id: "u1b",
          sessionId: "session-1",
          role: "user",
          parts: [{ type: "text", text: "reworded" }],
          metadata: { branchGroupId: "edit::u1", branchIndex: 1 },
          createdAt: 3,
        },
        // A notice says nothing about the thread it stands in.
        {
          id: "notice",
          sessionId: "session-1",
          role: "system",
          parts: [{ type: "text", text: "compacted" }],
          createdAt: 4,
        },
      ])
      await acquireWritableLease()
      const action = draftAction({
        actionId: "follow-up",
        baseRevision: undefined,
        action: { kind: "message.enqueue", messageId: "u2", text: "and then?", attachments: [] },
      })
      await commitHostStateAction({ action, mutation: queued(action), now: 10 })
      expect((await getDb().messages.get("u2"))?.metadata).toMatchObject({ branchOwnerId: "u1b" })
    })

    it("keeps a notice under the question, which is no reply to replace", async () => {
      await seedTurn()
      await getDb().messages.put({
        id: "notice",
        sessionId: "session-1",
        role: "system",
        parts: [{ type: "text", text: "compacted" }],
        createdAt: 3,
      })
      await acquireWritableLease()
      const action = branchAction("u1", { kind: "regenerate" })
      await commitHostStateAction({ action, mutation: queued(action), now: 10 })

      expect((await getDb().messages.get("notice"))?.metadata).toBeUndefined()
      expect(await getDb().syncTombstones.get(["messages", "notice"])).toBeUndefined()
    })

    it("edits by adding the replacement as the original's next sibling", async () => {
      await seedTurn()
      await acquireWritableLease()
      const action = branchAction("u1b", { kind: "edit", editsMessageId: "u1" })
      await expect(validateHostStateBusinessAction(action)).resolves.toBeUndefined()
      await commitHostStateAction({ action, mutation: queued(action), now: 10 })

      expect((await getDb().messages.get("u1"))?.metadata).toMatchObject({
        branchGroupId: "edit::u1",
        branchIndex: 0,
      })
      expect((await getDb().messages.get("a1"))?.metadata).toMatchObject({ branchOwnerId: "u1" })
      expect((await getDb().messages.get("u1b"))?.metadata).toMatchObject({
        branchGroupId: "edit::u1",
        branchIndex: 1,
      })
      // Another group's pick stays.
      expect((await getDb().sessions.get("session-1"))?.activeBranchByGroup).toEqual({ u1: "a1" })
    })

    it("carries the original's envelope and references onto an edit's replacement", async () => {
      // A phone edits from the typed text alone (audit D03).
      const original = composeTurnText("compare", [{ kind: "references", text: "A vs B" }], {
        nonce: "feedface03",
      })
      const mentions = [{ kind: "entity" as const, id: "session:s9", label: "Sprint" }]
      const promptPreamble = { sections: ["references" as const], references: [] }
      await seedTurn()
      await getDb().messages.update("u1", {
        parts: [{ type: "text", text: original.text }],
        metadata: { mentions, promptPreamble },
      })
      await acquireWritableLease()
      const action = branchAction("u1b", { kind: "edit", editsMessageId: "u1" })
      await commitHostStateAction({ action, mutation: queued(action), now: 10 })

      const replacement = await getDb().messages.get("u1b")
      expect(replacement?.parts).toEqual([
        { type: "text", text: `${original.preamble}\n\nquestion` },
      ])
      expect(replacement?.metadata).toMatchObject({ mentions, promptPreamble })
    })

    it("refuses a regenerate the conversation moved past, and an edit of a reply", async () => {
      await seedTurn()
      await getDb().messages.put({
        id: "u2",
        sessionId: "session-1",
        role: "user",
        parts: [{ type: "text", text: "later" }],
        createdAt: 3,
      })
      await expect(
        validateHostStateBusinessAction(branchAction("u1", { kind: "regenerate" }))
      ).resolves.toMatchObject({ code: "host_state_regenerate_anchor_moved" })
      await expect(
        validateHostStateBusinessAction(branchAction("u3", { kind: "edit", editsMessageId: "a1" }))
      ).resolves.toMatchObject({ code: "host_state_message_not_found" })
    })
  })

  /**
   * The mutation is broadcast verbatim to every replica, so a malformed one
   * poisons all of them at once. Before this check a missing field surfaced
   * only as a canonical-JSON failure from deep inside the write transaction.
   */
  it("refuses a malformed mutation before it can reach the ledger", async () => {
    await acquireWritableLease()
    await expect(
      commitHostStateAction({
        action: draftAction({ actionId: "bad-mutation" }),
        // A `message.queued` with no operation: type-correct at a glance, and
        // unserializable once the reducer appends `undefined` to the list.
        mutation: {
          kind: "message.queued",
          message: {
            actionId: "bad-mutation",
            messageId: "m",
            text: "t",
            attachments: [],
            clientId: "client-a",
          },
          draftRevision: 1,
          revision: 1,
        } as never,
        now: 10,
      })
    ).rejects.toThrow("host_state_invalid_mutation")
    await expect(getDb().hostStateActions.count()).resolves.toBe(0)
    await expect(getDb().hostStateChannels.count()).resolves.toBe(0)
  })

  it("rolls back the ledger when a transcript target is missing", async () => {
    await acquireWritableLease()
    await expect(
      commitHostStateAction({
        action: draftAction({
          actionId: "missing-edit",
          action: { kind: "transcript.edit", messageId: "missing", text: "edited" },
        }),
        mutation: { kind: "transcript.revised", transcriptRevision: 1, revision: 1 },
        now: 10,
      })
    ).rejects.toThrow("host_state_message_not_found")
    await expect(getDb().hostStateActions.count()).resolves.toBe(0)
  })

  it.each([undefined, "parent-message"])(
    "retires aside memory only for a full transcript truncate (%s)",
    async (afterMessageId) => {
      await acquireWritableLease()
      const aside = (id: string, parentId: string) => ({
        id,
        title: id,
        kind: "resource-workbench" as const,
        surfaceBinding: { kind: "session" as const, sessionId: parentId },
        surfaceBindingKey: `session:${parentId}`,
        engineSession: { engine: "claude-agent-sdk" as const, nativeId: `sdk-${id}` },
        asideContextCursor: {
          sdkSessionId: `sdk-${id}`,
          parentMessageId: "parent-message",
          tailFingerprint: "h",
        },
        createdAt: 1,
        updatedAt: 1,
      })
      await getDb().sessions.bulkPut([
        aside("aside-1", "session-1"),
        aside("aside-2", "session-1"),
        aside("unrelated", "other"),
      ])
      await getDb().messages.bulkPut([
        {
          id: "parent-message",
          sessionId: "session-1",
          role: "user",
          parts: [{ type: "text", text: "Old parent" }],
          createdAt: 5,
        },
        {
          id: "aside-message",
          sessionId: "aside-1",
          role: "user",
          parts: [{ type: "text", text: "Own question" }],
          createdAt: 6,
        },
      ])
      await reprojectMessages(["parent-message", "aside-message"])
      const input = {
        action: draftAction({
          action: {
            kind: "transcript.truncate" as const,
            ...(afterMessageId ? { afterMessageId } : {}),
          },
        }),
        mutation: { kind: "transcript.revised" as const, transcriptRevision: 1, revision: 1 },
        now: 10,
      }
      await commitHostStateAction(input)
      for (const id of ["aside-1", "aside-2"]) {
        const row = await getDb().sessions.get(id)
        if (afterMessageId) {
          expect(row).toEqual(aside(id, "session-1"))
        } else {
          expect(row?.asideParentClearedAt).toEqual(expect.any(Number))
          expect(row?.engineSession?.nativeId).toBeUndefined()
          expect(row?.asideContextCursor).toBeUndefined()
          expect(invalidateTranscriptRuntime).toHaveBeenCalledWith(id)
        }
      }
      expect(await getDb().messages.get("aside-message")).toBeDefined()
      expect(await getDb().sessions.get("unrelated")).toEqual(aside("unrelated", "other"))
      // A truncated message leaves the search index in the same commit.
      expect(Boolean(await getDb().syncTombstones.get(["messages", "parent-message"]))).toBe(
        !afterMessageId
      )
      expect(await getDb().chatSearchText.toCollection().primaryKeys()).toEqual(
        afterMessageId ? ["aside-message", "parent-message"] : ["aside-message"]
      )
      const calls = jest.mocked(invalidateTranscriptRuntime).mock.calls.length
      await commitHostStateAction(input)
      expect(invalidateTranscriptRuntime).toHaveBeenCalledTimes(calls)
    }
  )

  it("recovers failed aside retirement without skipping siblings or resetting a completed aside again", async () => {
    await acquireWritableLease()
    await getDb().sessions.bulkPut(
      ["aside-a", "aside-b"].map((id) => ({
        id,
        title: id,
        kind: "resource-workbench" as const,
        surfaceBinding: { kind: "session" as const, sessionId: "session-1" },
        surfaceBindingKey: "session:session-1",
        engineSession: { engine: "claude-agent-sdk" as const, nativeId: `old-${id}` },
        createdAt: 1,
        updatedAt: 1,
      }))
    )
    jest.mocked(invalidateTranscriptRuntime).mockImplementation(async (id) => {
      if (id === "aside-a") throw new Error("runtime unavailable")
    })
    const input = {
      action: draftAction({ action: { kind: "transcript.truncate" as const } }),
      mutation: { kind: "transcript.revised" as const, transcriptRevision: 1, revision: 1 },
      now: 10,
    }
    expect((await commitHostStateAction(input)).event.outcome).toBe("applied")
    expect((await getDb().sessions.get("aside-a"))?.engineSession?.nativeId).toBe("old-aside-a")
    expect((await getDb().sessions.get("aside-b"))?.engineSession?.nativeId).toBeUndefined()
    expect((await getHostStateAction(1, "action-1"))?.asideContextRetirement?.asideIds).toEqual([
      "aside-a",
    ])
    await getDb().sessions.update("aside-b", {
      engineSession: { engine: "claude-agent-sdk", nativeId: "fresh-b" },
    })
    jest.mocked(invalidateTranscriptRuntime).mockReset().mockResolvedValue(undefined)
    expect((await commitHostStateAction(input)).duplicate).toBe(true)
    expect(invalidateTranscriptRuntime).toHaveBeenCalledTimes(1)
    expect(invalidateTranscriptRuntime).toHaveBeenCalledWith("aside-a")
    expect((await getDb().sessions.get("aside-b"))?.engineSession?.nativeId).toBe("fresh-b")
    expect((await getHostStateAction(1, "action-1"))?.asideContextRetirement).toBeUndefined()
    // A crash after retirement but before its ledger acknowledgement is safe too.
    const clearedAt = (await getDb().sessions.get("aside-a"))!.asideParentClearedAt!
    await getDb().sessions.update("aside-a", {
      engineSession: { engine: "claude-agent-sdk", nativeId: "fresh-a" },
    })
    await getDb().hostStateActions.update([1, "action-1"], {
      asideContextRetirement: { clearedAt, asideIds: ["aside-a"] },
    })
    await drainHostStateAsideContextRetirement(1, "action-1")
    expect((await getDb().sessions.get("aside-a"))?.engineSession?.nativeId).toBe("fresh-a")
  })

  // The kept tail's last row becomes the list preview. A user turn that carried
  // references persists the composer's context envelope in its text; the
  // preview is what the user typed, not the envelope.
  it("previews what the user typed after truncating back to a turn with references", async () => {
    await acquireWritableLease()
    const { text } = composeTurnText("compare these", [{ kind: "references", text: "SNAPSHOT" }], {
      nonce: "abcdef1234",
    })
    await getDb().messages.bulkPut([
      {
        id: "m-user",
        sessionId: "session-1",
        role: "user",
        parts: [{ type: "text", text }],
        createdAt: 5,
      },
      {
        id: "m-assistant",
        sessionId: "session-1",
        role: "assistant",
        parts: [{ type: "text", text: "answer" }],
        createdAt: 6,
      },
    ] as never)
    await commitHostStateAction({
      action: draftAction({
        actionId: "truncate-action",
        action: { kind: "transcript.truncate", afterMessageId: "m-user" },
      }),
      mutation: { kind: "transcript.revised", transcriptRevision: 1, revision: 1 },
      now: 10,
    })
    await expect(getDb().messages.get("m-assistant")).resolves.toBeUndefined()
    const session = await getDb().sessions.get("session-1")
    expect(session?.lastMessagePreview).toBe("compare these")
    expect(session?.lastMessagePreview).not.toContain("SNAPSHOT")
  })

  it("applies pin, filing and rank to the sessions row with no channel mutation", async () => {
    await acquireWritableLease()
    await getDb().sessions.update("session-1", { folderId: "f-old" })

    const pin = await commitHostStateAction({
      action: draftAction({
        baseRevision: undefined,
        action: { kind: "session.pin", pinned: true },
      }),
      now: 500,
    })
    await commitHostStateAction({
      action: draftAction({
        actionId: "action-2",
        clientSeq: 2,
        baseRevision: undefined,
        action: { kind: "session.order", manualOrder: 4, sectionKey: "pinned" },
      }),
      now: 600,
    })

    // Applied, but nothing the channel carries changed — replicas learn the
    // row through `sessions` table sync, which keys on `updatedAt`.
    expect(pin.event).toMatchObject({ outcome: "applied", hostSeq: 1 })
    expect(pin.event.mutation).toBeUndefined()
    await expect(getHostStateSnapshot(channel)).resolves.toMatchObject({ state: { revision: 0 } })
    await expect(getHostStateAction(1, "action-1")).resolves.toMatchObject({
      summaryState: "not-required",
      dispatchState: "not-required",
    })
    expect(await getDb().sessions.get("session-1")).toMatchObject({
      pinned: true,
      manualOrder: 4,
      manualOrderSection: "pinned",
      folderId: "f-old",
      updatedAt: 600,
      // Display recency is pinned to what it was, not to the write.
      lastMessageAt: 1,
    })

    await commitHostStateAction({
      action: draftAction({
        actionId: "action-3",
        clientSeq: 3,
        baseRevision: undefined,
        action: { kind: "session.folder", folderId: null },
      }),
      now: 700,
    })
    const unfiled = await getDb().sessions.get("session-1")
    expect(unfiled).not.toHaveProperty("folderId")
    expect(unfiled?.updatedAt).toBe(700)

    await commitHostStateAction({
      action: draftAction({
        actionId: "action-4",
        clientSeq: 4,
        baseRevision: undefined,
        action: { kind: "session.folder", folderId: "f-new" },
      }),
      now: 800,
    })
    expect((await getDb().sessions.get("session-1"))?.folderId).toBe("f-new")
  })

  it("records a model pick on the sessions row with no channel mutation", async () => {
    await acquireWritableLease()
    const picked = await commitHostStateAction({
      action: draftAction({
        baseRevision: undefined,
        action: { kind: "session.model", provider: "deepseek", model: "ds-flash" },
      }),
      now: 900,
    })

    // The next turn reads the row; replicas learn it through table sync.
    expect(picked.event).toMatchObject({ outcome: "applied", hostSeq: 1 })
    expect(picked.event.mutation).toBeUndefined()
    await expect(getHostStateSnapshot(channel)).resolves.toMatchObject({ state: { revision: 0 } })
    await expect(getHostStateAction(1, "action-1")).resolves.toMatchObject({
      dispatchState: "not-required",
    })
    expect(await getDb().sessions.get("session-1")).toMatchObject({
      model: "ds-flash",
      providerOverride: "deepseek",
      updatedAt: 900,
    })
  })

  it("keeps a paired conversation's executor in sync with a mode change", async () => {
    await acquireWritableLease()
    const apply = (
      composition: {
        presetId: string
        orchestration?: "team" | "direct"
        orchestrationRef?: string
      },
      now: number
    ) =>
      commitHostStateAction({
        action: draftAction({
          actionId: "mode-" + now,
          clientSeq: now - 900,
          baseRevision: undefined,
          action: { kind: "session.runtime", composition },
        }),
        now,
      })
    await apply({ presetId: "standard", orchestration: "team", orchestrationRef: "sq" }, 901)
    expect((await getDb().sessions.get("session-1"))?.squadId).toBe("sq")
    await apply({ presetId: "standard", orchestration: "direct" }, 902)
    expect((await getDb().sessions.get("session-1"))?.squadId).toBeUndefined()
    await apply({ presetId: "standard", orchestration: "team", orchestrationRef: "sq" }, 903)
    await apply({ presetId: "standard" }, 904)
    expect((await getDb().sessions.get("session-1"))?.squadId).toBeUndefined()
  })

  it("records an engine and mode pick on the sessions row with no channel mutation", async () => {
    await acquireWritableLease()
    await getDb().sessions.update("session-1", {
      runtimeRef: { kind: "builtin", engine: "claude-agent-sdk" },
      composition: { presetId: "standard" },
    })
    const picked = await commitHostStateAction({
      action: draftAction({
        baseRevision: undefined,
        action: { kind: "session.runtime", engine: "ai-sdk" },
      }),
      now: 900,
    })

    expect(picked.event).toMatchObject({ outcome: "applied", hostSeq: 1 })
    expect(picked.event.mutation).toBeUndefined()
    // Only what the pick names moves: the composition stays the thread's.
    expect(await getDb().sessions.get("session-1")).toMatchObject({
      runtimeRef: { kind: "builtin", engine: "ai-sdk" },
      composition: { presetId: "standard" },
      updatedAt: 900,
    })

    await commitHostStateAction({
      action: draftAction({
        actionId: "action-2",
        clientSeq: 2,
        baseRevision: undefined,
        action: { kind: "session.runtime", composition: { presetId: "minimal" } },
      }),
      now: 901,
    })
    expect(await getDb().sessions.get("session-1")).toMatchObject({
      runtimeRef: { kind: "builtin", engine: "ai-sdk" },
      composition: { presetId: "minimal" },
      updatedAt: 901,
    })

    // An engine-mode pick (ADR-0268 §2) moves the mode alone.
    await commitHostStateAction({
      action: draftAction({
        actionId: "action-3",
        clientSeq: 3,
        baseRevision: undefined,
        action: { kind: "session.runtime", engineMode: "pure" },
      }),
      now: 902,
    })
    expect(await getDb().sessions.get("session-1")).toMatchObject({
      runtimeRef: { kind: "builtin", engine: "ai-sdk" },
      composition: { presetId: "minimal" },
      engineMode: "pure",
      updatedAt: 902,
    })

    await commitHostStateAction({
      action: draftAction({
        actionId: "action-4",
        clientSeq: 4,
        baseRevision: undefined,
        action: { kind: "session.runtime", engineMode: "minimal" },
      }),
      now: 903,
    })
    expect(await getDb().sessions.get("session-1")).toMatchObject({
      runtimeRef: { kind: "builtin", engine: "ai-sdk" },
      engineMode: "minimal",
      updatedAt: 903,
    })
  })

  describe("session.environment", () => {
    /** What the service does: ask whether it may, then store it. */
    const choose = async (environment: EnvironmentChoice, actionId = "choose") => {
      const action = draftAction({
        actionId,
        baseRevision: undefined,
        action: { kind: "session.environment", environment },
      })
      const refused = await validateHostStateBusinessAction(action)
      if (refused) return { outcome: "rejected", rejection: refused }
      return (await commitHostStateAction({ action, now: 40 })).event
    }
    const stored = async () => (await getDb().sessions.get("session-1"))?.executionContext

    beforeEach(async () => {
      await acquireWritableLease()
      await getDb().projects.put({
        id: "p-env",
        name: "App",
        roots: [{ id: "root", path: "/repo", isPrimary: true }],
      } as never)
      await getDb().projectEnvironments.bulkPut([
        { id: "env-1", projectId: "p-env", name: "Tools", isEnabled: true },
        { id: "off", projectId: "p-env", name: "Old", isEnabled: false },
        { id: "theirs", projectId: "elsewhere", name: "Theirs", isEnabled: true },
      ] as never)
      await getDb().sessions.update("session-1", { projectId: "p-env" })
    })

    it("stores the choice that the next turn reads", async () => {
      const chosen = { kind: "environment" as const, environmentId: "env-1" }
      expect((await choose(chosen, "one")).outcome).toBe("applied")
      expect(await stored()).toMatchObject({ projectRoot: "/repo", environment: chosen })
      expect((await choose({ kind: "none" }, "none")).outcome).toBe("applied")
      expect((await stored())?.environment).toEqual({ kind: "none" })
      // Following the default is no choice, as in a new conversation.
      expect((await choose({ kind: "default" }, "default")).outcome).toBe("applied")
      expect(await stored()).not.toHaveProperty("environment")
    })

    it.each(["off", "theirs", "gone"])("refuses %s and keeps what was chosen", async (id) => {
      await choose({ kind: "none" }, "before")
      expect(await choose({ kind: "environment", environmentId: id })).toMatchObject({
        outcome: "rejected",
        rejection: { code: "host_state_environment_unavailable" },
      })
      expect((await stored())?.environment).toEqual({ kind: "none" })
    })

    it("needs a workspace folder to choose for", async () => {
      await getDb().projects.update("p-env", { roots: [] })
      expect(await choose({ kind: "none" }, "no-folder")).toMatchObject({
        outcome: "rejected",
        rejection: { code: "host_state_workspace_required" },
      })
      await getDb().sessions.update("session-1", { projectId: undefined })
      expect(await choose({ kind: "none" }, "no-workspace")).toMatchObject({
        outcome: "rejected",
        rejection: { code: "host_state_workspace_required" },
      })
    })
  })

  describe("session.workspace", () => {
    const moveAction = (projectId: string, overrides: Partial<HostStateAction> = {}) =>
      draftAction({
        baseRevision: undefined,
        action: { kind: "session.workspace", projectId },
        ...overrides,
      })

    beforeEach(async () => {
      const db = getDb()
      await db.projects.bulkPut([
        {
          id: "p-a",
          name: "Alpha",
          roots: [{ id: "ra", path: "/host/a", isPrimary: true }],
          sessionIds: ["session-1"],
        },
        {
          id: "p-b",
          name: "Beta",
          roots: [{ id: "rb", path: "/host/b", isPrimary: true }],
          defaultExecutionLocation: "local",
          sessionIds: [],
        },
        { id: "p-gone", name: "Gone", roots: [], sessionIds: [], isArchived: true },
      ] as never)
      await db.sessionFolders.bulkPut([
        { id: "f-a", projectId: "p-a", name: "A", order: 0, createdAt: 1, updatedAt: 1 },
        { id: "f-any", name: "Any", order: 1, createdAt: 1, updatedAt: 1 },
      ] as never)
      await db.sessions.update("session-1", { projectId: "p-a", folderId: "f-a" })
    })

    afterEach(() => jest.restoreAllMocks())

    it("re-plans the move against the Host's own rows and writes the row", async () => {
      await acquireWritableLease()
      await expect(validateHostStateBusinessAction(moveAction("p-b"))).resolves.toBeUndefined()

      const moved = await commitHostStateAction({ action: moveAction("p-b"), now: 900 })

      // Applied with no channel mutation: the row travels by `sessions` sync.
      expect(moved.event).toMatchObject({ outcome: "applied", hostSeq: 1 })
      expect(moved.event.mutation).toBeUndefined()
      const row = await getDb().sessions.get("session-1")
      expect(row?.projectId).toBe("p-b")
      expect(row?.updatedAt).toBe(900)
      // The context names the HOST's directory for the destination, and the
      // destination's own execution default.
      expect(row?.executionContext).toMatchObject({
        location: "local",
        workspaceBinding: { kind: "project", projectId: "p-b" },
        execution: { roots: [{ aliasPath: "/host/b" }] },
      })
      // A folder of the old workspace cannot hold it in the new one.
      expect(row?.folderId).toBeUndefined()
    })

    it("re-stamps the conversation's own rows in the same commit (F10)", async () => {
      await acquireWritableLease()
      await getDb().messages.put({
        id: "moved-message",
        sessionId: "session-1",
        projectId: "p-a",
        role: "user",
        content: "x",
        createdAt: 1,
      } as never)
      await commitHostStateAction({ action: moveAction("p-b"), now: 900 })
      expect((await getDb().messages.get("moved-message"))?.projectId).toBe("p-b")
    })

    it("refuses moving a conversation out of a workspace whose removal is running", async () => {
      const release = fenceWorkspaceForRemoval("p-a")
      try {
        await expect(validateHostStateBusinessAction(moveAction("p-b"))).resolves.toMatchObject({
          code: "workspace_removal_in_progress",
        })
      } finally {
        release()
      }
    })

    it("keeps a folder that belongs to no workspace", async () => {
      await acquireWritableLease()
      await getDb().sessions.update("session-1", { folderId: "f-any" })
      await commitHostStateAction({ action: moveAction("p-b"), now: 900 })
      expect((await getDb().sessions.get("session-1"))?.folderId).toBe("f-any")
    })

    it("refuses what a desktop move refuses, with one code per reason", async () => {
      await expect(validateHostStateBusinessAction(moveAction("p-a"))).resolves.toMatchObject({
        code: "host_state_move_same_workspace",
      })
      await expect(validateHostStateBusinessAction(moveAction("p-missing"))).resolves.toMatchObject(
        { code: "host_state_move_unknown_workspace" }
      )
      // No surface offers an archived workspace, so the Host does not take one.
      await expect(validateHostStateBusinessAction(moveAction("p-gone"))).resolves.toMatchObject({
        code: "host_state_move_unknown_workspace",
      })
      await getDb().sessions.update("session-1", { archivedAt: 50 })
      await expect(validateHostStateBusinessAction(moveAction("p-b"))).resolves.toMatchObject({
        code: "host_state_move_session_archived",
      })
      await expect(
        validateHostStateBusinessAction(moveAction("p-b", { sessionId: "missing" }))
      ).resolves.toMatchObject({ code: "session_not_found" })
    })

    it("refuses while a turn is in flight, whoever started it", async () => {
      // A desktop-started turn holds a broker leg.
      const broker = jest.spyOn(getExecutionBroker(), "hasActiveSession").mockReturnValue(true)
      await expect(validateHostStateBusinessAction(moveAction("p-b"))).resolves.toMatchObject({
        code: "host_state_move_session_running",
      })
      broker.mockReturnValue(false)

      // A client-started one is on the channel.
      for (const turn of ["queued", "running", "awaiting-decision", "stopping"] as const) {
        const state = { ...createEmptyHostStateSession(channel, "session-1"), turn }
        await getDb().hostStateChannels.put({
          channel,
          hostId: scope.hostId,
          hostGeneration: 1,
          hostSeq: 0,
          revision: 0,
          digest: hostStateDigest(state),
          state,
          updatedAt: 1,
        })
        await expect(validateHostStateBusinessAction(moveAction("p-b"))).resolves.toMatchObject({
          code: "host_state_move_session_running",
        })
      }
      for (const turn of ["idle", "completed", "aborted", "fatal-error"] as const) {
        const state = { ...createEmptyHostStateSession(channel, "session-1"), turn }
        await getDb().hostStateChannels.update(channel, { state })
        await expect(validateHostStateBusinessAction(moveAction("p-b"))).resolves.toBeUndefined()
      }
    })

    it("rolls the ledger back when the move turns invalid between validation and commit", async () => {
      await acquireWritableLease()
      await expect(validateHostStateBusinessAction(moveAction("p-b"))).resolves.toBeUndefined()
      // The destination is deleted before the commit runs.
      await getDb().projects.delete("p-b")

      await expect(
        commitHostStateAction({ action: moveAction("p-b"), now: 900 })
      ).rejects.toMatchObject({
        code: "host_state_session_move_refused",
        message: "The workspace does not exist on this Host.",
        // What the service commits in its place.
        rejection: {
          code: "host_state_move_unknown_workspace",
          message: "The workspace does not exist on this Host.",
        },
      })
      await expect(getDb().hostStateActions.count()).resolves.toBe(0)
      expect(await getDb().sessions.get("session-1")).toMatchObject({
        projectId: "p-a",
        folderId: "f-a",
      })
    })

    it("rolls back on a lock taken after validation", async () => {
      await acquireWritableLease()
      await getDb().sessions.update("session-1", {
        handoffLock: { ticketId: "ticket-1", state: "frozen", at: 1 },
      })
      await expect(
        commitHostStateAction({ action: moveAction("p-b"), now: 900 })
      ).rejects.toBeInstanceOf(SessionHandoffLockedError)
      expect((await getDb().sessions.get("session-1"))?.projectId).toBe("p-a")
    })
  })

  it("refuses organize and delete intents on a handoff-locked session", async () => {
    await getDb().sessions.update("session-1", {
      handoffLock: { ticketId: "ticket-1", state: "frozen", at: 1 },
    })
    for (const intent of [
      { kind: "session.rename", title: "Renamed" },
      { kind: "session.archive", archived: true },
      { kind: "session.pin", pinned: true },
      { kind: "session.folder", folderId: "f1" },
      { kind: "session.order", manualOrder: 0, sectionKey: "recent" },
      { kind: "session.workspace", projectId: "p-b" },
      { kind: "session.model", provider: "deepseek", model: "ds-flash" },
      { kind: "session.runtime", engine: "ai-sdk" },
      { kind: "session.delete" },
    ] as const) {
      await expect(
        validateHostStateBusinessAction(draftAction({ baseRevision: undefined, action: intent }))
      ).resolves.toEqual({
        code: "session_handoff_locked",
        message: "The session is read-only during a handoff.",
      })
    }
    await expect(
      validateHostStateBusinessAction(
        draftAction({ sessionId: "missing", action: { kind: "session.delete" } })
      )
    ).resolves.toMatchObject({ code: "session_not_found" })
  })

  it("rolls a rename or archive back when a lock lands between validation and commit", async () => {
    await acquireWritableLease()
    await getDb().sessions.update("session-1", {
      handoffLock: { ticketId: "ticket-1", state: "frozen", at: 1 },
    })
    await expect(
      commitHostStateAction({
        action: draftAction({ action: { kind: "session.rename", title: "Renamed" } }),
        mutation: { kind: "session.renamed", title: "Renamed", revision: 1 },
        now: 10,
      })
    ).rejects.toBeInstanceOf(SessionHandoffLockedError)
    await expect(
      commitHostStateAction({
        action: draftAction({
          actionId: "action-2",
          clientSeq: 2,
          action: { kind: "session.archive", archived: true },
        }),
        mutation: { kind: "conversation.changed", conversation: "archived", revision: 1 },
        now: 11,
      })
    ).rejects.toBeInstanceOf(SessionHandoffLockedError)
    await expect(getDb().hostStateActions.count()).resolves.toBe(0)
    expect(await getDb().sessions.get("session-1")).toMatchObject({ title: "Session" })
    expect((await getDb().sessions.get("session-1"))?.archivedAt).toBeUndefined()
    await expect(getHostStateSnapshot(channel)).resolves.toMatchObject({
      state: { revision: 0, conversation: "present" },
    })
  })

  it("rolls the ledger back when a lock lands between validation and commit", async () => {
    await acquireWritableLease()
    await getDb().sessions.update("session-1", {
      handoffLock: { ticketId: "ticket-1", state: "frozen", at: 1 },
    })
    await expect(
      commitHostStateAction({
        action: draftAction({
          baseRevision: undefined,
          action: { kind: "session.pin", pinned: true },
        }),
        now: 10,
      })
    ).rejects.toBeInstanceOf(SessionHandoffLockedError)
    await expect(getDb().hostStateActions.count()).resolves.toBe(0)
    expect((await getDb().sessions.get("session-1"))?.pinned).toBeUndefined()
  })

  it("records a delete's tombstone at the ledger position it was committed at", async () => {
    await acquireWritableLease()
    // An earlier action moves the ledger, so a snapshot-derived position would
    // be stale by the time the delete commits.
    await commitHostStateAction({
      action: draftAction(),
      mutation: {
        kind: "draft.replaced",
        text: "x",
        attachments: [],
        draftRevision: 1,
        revision: 1,
      },
      now: 5,
    })
    // The cascade has already run by the time the ledger commits.
    await getDb().sessions.delete("session-1")

    const deleted = await commitHostStateAction({
      action: draftAction({
        actionId: "delete-1",
        clientSeq: 2,
        baseRevision: undefined,
        action: { kind: "session.delete" },
      }),
      mutation: { kind: "session.tombstoned", deletedAt: 9, hostSeq: 0, revision: 2 },
      now: 9,
    })

    expect(deleted.event).toMatchObject({
      outcome: "applied",
      hostSeq: 2,
      mutation: { kind: "session.tombstoned", deletedAt: 9, hostSeq: 2, revision: 2 },
    })
    await expect(getHostStateSnapshot(channel)).resolves.toMatchObject({
      state: { conversation: "tombstoned", tombstone: { deletedAt: 9, hostSeq: 2 } },
    })
    await expect(getHostStateAction(1, "delete-1")).resolves.toMatchObject({
      summaryState: "pending",
    })
  })

  describe("folder intents", () => {
    const indexChannel = sessionIndexChannel(scope.targetId)
    const folderAction = (
      intent: AllowedHostStateIntent,
      overrides: Partial<HostStateAction> = {}
    ): HostStateAction =>
      draftAction({
        channel: indexChannel,
        sessionId: undefined,
        baseRevision: undefined,
        action: intent,
        ...overrides,
      })

    it("creates, renames, reorders and deletes on the index channel with no mutation", async () => {
      await acquireWritableLease()
      const created = await commitHostStateAction({
        action: folderAction({
          kind: "folder.create",
          folderId: "f1",
          projectId: "p1",
          name: " Work ",
        }),
        now: 10,
      })
      await commitHostStateAction({
        action: folderAction(
          { kind: "folder.create", folderId: "f2", projectId: "p1", name: "Home" },
          { actionId: "a2", clientSeq: 2 }
        ),
        now: 11,
      })
      await commitHostStateAction({
        action: folderAction(
          { kind: "folder.rename", folderId: "f1", name: "Office" },
          { actionId: "a3", clientSeq: 3 }
        ),
        now: 12,
      })
      await commitHostStateAction({
        action: folderAction(
          { kind: "folder.reorder", projectId: "p1", orderedIds: ["f2", "f1"] },
          { actionId: "a4", clientSeq: 4 }
        ),
        now: 13,
      })

      expect(created.event).toMatchObject({ channel: indexChannel, outcome: "applied" })
      expect(created.event.mutation).toBeUndefined()
      // The index summary is not re-projected for a folder: nothing it carries moved.
      await expect(getHostStateAction(1, "action-1")).resolves.toMatchObject({
        summaryState: "not-required",
      })
      expect(await getDb().sessionFolders.get("f1")).toMatchObject({
        name: "Office",
        projectId: "p1",
        order: 1,
        updatedAt: 13,
      })
      expect(await getDb().sessionFolders.get("f2")).toMatchObject({ order: 0 })

      await getDb().sessions.update("session-1", { folderId: "f1" })
      await commitHostStateAction({
        action: folderAction(
          { kind: "folder.delete", folderId: "f1" },
          { actionId: "a5", clientSeq: 5 }
        ),
        now: 20,
      })
      expect(await getDb().sessionFolders.get("f1")).toBeUndefined()
      const member = await getDb().sessions.get("session-1")
      expect(member).not.toHaveProperty("folderId")
      // Unfiled as a sync-visible write, without moving the row.
      expect(member).toMatchObject({ updatedAt: 20, lastMessageAt: 1 })
      expect(
        await getDb()
          .syncTombstones.filter((row) => row.table === "sessionFolders")
          .toArray()
      ).toEqual([expect.objectContaining({ id: "f1", deletedAt: 20 })])
    })

    it("validates what each folder intent needs, and refuses one that names a session", async () => {
      await getDb().sessionFolders.put({
        id: "f1",
        projectId: "p1",
        name: "Work",
        order: 0,
        createdAt: 1,
        updatedAt: 1,
      })
      await expect(
        validateHostStateBusinessAction(
          folderAction({ kind: "folder.create", folderId: "f1", projectId: "p1", name: "Again" })
        )
      ).resolves.toMatchObject({ code: "host_state_folder_exists" })
      await expect(
        validateHostStateBusinessAction(
          folderAction({ kind: "folder.rename", folderId: "gone", name: "x" })
        )
      ).resolves.toMatchObject({ code: "host_state_folder_not_found" })
      await expect(
        validateHostStateBusinessAction(folderAction({ kind: "folder.delete", folderId: "gone" }))
      ).resolves.toMatchObject({ code: "host_state_folder_not_found" })
      await expect(
        validateHostStateBusinessAction(
          folderAction({ kind: "folder.reorder", projectId: "p1", orderedIds: ["unknown"] })
        )
      ).resolves.toBeUndefined()
      await expect(
        validateHostStateBusinessAction(
          folderAction(
            { kind: "folder.rename", folderId: "f1", name: "x" },
            { sessionId: "session-1" }
          )
        )
      ).resolves.toMatchObject({ code: "host_state_session_id_forbidden" })

      // A member frozen for a handoff refuses the unfile, so the delete is refused.
      await getDb().sessions.update("session-1", {
        folderId: "f1",
        handoffLock: { ticketId: "ticket-1", state: "frozen", at: 1 },
      })
      await expect(
        validateHostStateBusinessAction(folderAction({ kind: "folder.delete", folderId: "f1" }))
      ).resolves.toMatchObject({ code: "session_handoff_locked" })
    })

    it("rolls the ledger back when a member is locked between validation and commit", async () => {
      await acquireWritableLease()
      await getDb().sessionFolders.put({
        id: "f1",
        projectId: "p1",
        name: "Work",
        order: 0,
        createdAt: 1,
        updatedAt: 1,
      })
      await getDb().sessions.update("session-1", {
        folderId: "f1",
        handoffLock: { ticketId: "ticket-1", state: "frozen", at: 1 },
      })
      await expect(
        commitHostStateAction({
          action: folderAction({ kind: "folder.delete", folderId: "f1" }),
          now: 5,
        })
      ).rejects.toBeInstanceOf(SessionHandoffLockedError)
      await expect(getDb().hostStateActions.count()).resolves.toBe(0)
      expect(await getDb().sessionFolders.get("f1")).toBeDefined()
    })
  })

  it("commits a client action on the strength of the lease alone", async () => {
    // This used to assert the opposite. A six-stage `migrationStage` ladder sat
    // in front of every write and nothing in production ever advanced it past
    // `legacy-authoritative`, so HostState could never accept an action at all.
    // The lease plus the host generation is the real ownership test.
    await acquireHostStateLease({ hostId: scope.hostId, ownerId: "brain-a", now: 0 })

    await commitHostStateAction({
      action: draftAction(),
      mutation: {
        kind: "draft.replaced",
        text: "commits",
        attachments: [],
        draftRevision: 1,
        revision: 1,
      },
      now: 1,
    })
    await expect(getDb().hostStateActions.count()).resolves.toBe(1)
  })
})

describe("HostState draft replacement and template bindings", () => {
  beforeEach(async () => {
    activateAccountDatabase(scope.accountId, scope.targetId)
    await getDb().delete()
    __resetDbForTesting()
    activateAccountDatabase(scope.accountId, scope.targetId)
    activateAccountContentCipher(
      await AccountContentCipher.createForTesting(scope.accountId, getDb().name)
    )
    await getDb().sessions.put({
      id: "session-1",
      title: "Session",
      transcriptRevision: 0,
      createdAt: 1,
      updatedAt: 1,
    })
  }, 30_000)

  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
  })

  it("keeps this device's parameter values when a remote draft edit lands", async () => {
    // `draft.replace` carries text and attachments only, and the handler writes
    // with `put`, which replaces the whole row. Without an explicit carry-over
    // an incoming edit silently empties a half-filled template — the values are
    // not in the text and nothing else holds them.
    const templateBinding = {
      templateId: "user.chat.review",
      version: "1.0.0",
      params: { module: { kind: "text" as const, value: "login" } },
      insertedAt: 1,
    }
    await getDb().chatDrafts.put({
      sessionId: "session-1",
      text: "review {{module}}",
      updatedAt: 1,
      templateBinding,
    })

    await acquireWritableLease()
    const result = await commitHostStateAction({
      action: draftAction({
        action: { kind: "draft.replace", text: "review {{module}} today", attachments: [] },
      }),
      mutation: {
        kind: "draft.replaced",
        text: "review {{module}} today",
        attachments: [],
        draftRevision: 1,
        revision: 1,
      },
      now: 1,
    })

    expect(result.event.outcome).toBe("applied")
    expect(result.snapshot.state).toMatchObject({
      title: "Session",
      draft: { text: "review {{module}} today", revision: 1 },
    })

    await expect(getDb().chatDrafts.get("session-1")).resolves.toMatchObject({
      text: "review {{module}} today",
      templateBinding,
    })
  })

  it("keeps this device's bytes, links, pastes and chips when a remote draft edit lands (F20, F21)", async () => {
    const file = { name: "report.pdf", mediaType: "application/pdf", size: 4 }
    const selection = {
      kind: "file-excerpt",
      path: "/repo/a.ts",
      startLine: 1,
      endLine: 2,
      snapshot: "const a = 1",
    } as unknown as ContextSelectionRef
    await getDb().chatDrafts.put({
      sessionId: "session-1",
      text: "see svenstaro/genact and [Pasted 6 lines #1] and [Pasted 3 lines #2]",
      updatedAt: 1,
      attachments: [
        { ...file, hash: "aaa", bytes: new Uint8Array([1, 1, 1, 1]) },
        { ...file, hash: "bbb", bytes: new Uint8Array([2, 2, 2, 2]) },
      ],
      foldedLinks: { "svenstaro/genact": "https://github.com/svenstaro/genact" },
      pastedBlocks: { "[Pasted 6 lines #1]": "six", "[Pasted 3 lines #2]": "three" },
      contextSelections: [selection],
    })

    // The remote edit removed the second paste and kept only the second file.
    const text = "see svenstaro/genact and [Pasted 6 lines #1]"
    const attachments = [{ ...file, hash: "bbb" }]
    await acquireWritableLease()
    const result = await commitHostStateAction({
      action: draftAction({ action: { kind: "draft.replace", text, attachments } }),
      mutation: { kind: "draft.replaced", text, attachments, draftRevision: 1, revision: 1 },
      now: 1,
    })
    expect(result.event.outcome).toBe("applied")

    const row = await getDb().chatDrafts.get("session-1")
    expect(row?.attachments?.map((entry) => [entry.hash, entry.bytes?.[0]])).toEqual([["bbb", 2]])
    expect(row?.foldedLinks).toEqual({ "svenstaro/genact": "https://github.com/svenstaro/genact" })
    expect(row?.pastedBlocks).toEqual({ "[Pasted 6 lines #1]": "six" })
    expect(row?.contextSelections).toEqual([selection])
  })

  it("compacts expired and excess session-index tombstones and prunes settled hostStateActions", async () => {
    const {
      compactSessionIndexSummaries,
      pruneSettledHostStateActions,
      refreshHostStateFromRemoteSessions,
      listPendingHostStateActions,
    } = await import("./host-state-store")
    const now = 100 * 24 * 60 * 60 * 1000
    const summaries = [
      {
        sessionId: "live-1",
        title: "Live",
        conversation: "present" as const,
        turn: "idle" as const,
        revision: 1,
        transcriptRevision: 0,
      },
      ...Array.from({ length: 400 }, (_, index) => ({
        sessionId: `dead-${index}`,
        conversation: "tombstoned" as const,
        turn: "idle" as const,
        revision: 1,
        transcriptRevision: 0,
        tombstone: {
          deletedAt: index < 100 ? now - 45 * 24 * 60 * 60 * 1000 : now - index * 1000,
          hostSeq: index,
        },
      })),
    ]
    const compacted = compactSessionIndexSummaries(summaries, now, 64)
    expect(compacted.filter((s) => !s.tombstone).map((s) => s.sessionId)).toEqual(["live-1"])
    expect(compacted.filter((s) => Boolean(s.tombstone))).toHaveLength(64)

    // Settled actions older than retention are pruned while pending actions stay intact.
    const db = getDb()
    await db.hostStateActions.bulkPut([
      {
        hostGeneration: 1,
        actionId: "old-settled",
        channel: "cognia://target/local/sessions",
        hostSeq: 1,
        outcome: "applied",
        payloadDigest: "d1",
        event: {} as never,
        dispatchState: "completed",
        broadcastState: "completed",
        summaryState: "completed",
        createdAt: now - 20 * 24 * 60 * 60 * 1000,
        updatedAt: now - 20 * 24 * 60 * 60 * 1000,
      },
      {
        hostGeneration: 1,
        actionId: "old-pending",
        channel: "cognia://target/local/sessions",
        hostSeq: 2,
        outcome: "applied",
        payloadDigest: "d2",
        event: {} as never,
        dispatchState: "pending",
        broadcastState: "completed",
        summaryState: "completed",
        createdAt: now - 20 * 24 * 60 * 60 * 1000,
        updatedAt: now - 20 * 24 * 60 * 60 * 1000,
      },
    ])
    const pendingBefore = await listPendingHostStateActions()
    expect(pendingBefore.map((a) => a.actionId)).toEqual(["old-pending"])
    const pruned = await pruneSettledHostStateActions({ now })
    expect(pruned).toBe(1)
    expect(await db.hostStateActions.get([1, "old-settled"])).toBeUndefined()
    expect(await db.hostStateActions.get([1, "old-pending"])).toBeDefined()

    // Live remote session refresh updates session-index when Account Sync adds/removes sessions.
    await db.hostStateChannels.put({
      channel: "cognia://target/local/sessions",
      hostId: "host-1",
      hostGeneration: 1,
      hostSeq: 1,
      revision: 1,
      digest: "old",
      state: {
        kind: "session-index",
        channel: "cognia://target/local/sessions",
        revision: 1,
        sessions: [
          {
            sessionId: "gone-remotely",
            title: "Deleted on another device",
            conversation: "present",
            turn: "idle",
            revision: 1,
            transcriptRevision: 0,
          },
        ],
      },
      updatedAt: now - 1000,
    })
    await db.sessions.put({
      id: "arrived-remotely",
      title: "From Phone",
      createdAt: now,
      updatedAt: now,
    })
    const dirtyCount = await refreshHostStateFromRemoteSessions(now)
    expect(dirtyCount).toBe(1)
    const refreshed = await db.hostStateChannels.get("cognia://target/local/sessions")
    expect(refreshed?.state.kind).toBe("session-index")
    if (refreshed?.state.kind === "session-index") {
      expect(refreshed.state.sessions.find((s) => s.sessionId === "arrived-remotely")?.title).toBe(
        "From Phone"
      )
      expect(
        refreshed.state.sessions.find((s) => s.sessionId === "gone-remotely")?.tombstone
      ).toBeDefined()
    }
  })
})

describe("session.model reset/auto and session.import continuation model persistence", () => {
  it("applies session.model reset (null, null) and auto (null, auto) clearing stale providerOverride and accountId", async () => {
    await acquireWritableLease()
    const db = getDb()
    await db.sessions.put({
      id: "session-1",
      title: "Pinned",
      model: "gpt-5.4",
      providerOverride: "openai",
      accountId: "acct-openai",
      createdAt: 1,
      updatedAt: 1,
    })
    await commitHostStateAction({
      action: draftAction({
        actionId: "a-reset-1",
        clientSeq: 10,
        baseRevision: undefined,
        action: { kind: "session.model", provider: null, model: null },
      }),
      now: 1000,
    })
    let row = await db.sessions.get("session-1")
    expect(row?.model).toBeUndefined()
    expect(row?.providerOverride).toBeUndefined()
    expect(row?.accountId).toBeUndefined()

    await commitHostStateAction({
      action: draftAction({
        actionId: "a-auto-1",
        clientSeq: 11,
        baseRevision: undefined,
        action: { kind: "session.model", provider: null, model: "auto" },
      }),
      now: 1100,
    })
    row = await db.sessions.get("session-1")
    expect(row?.model).toBe("auto")
    expect(row?.providerOverride).toBeUndefined()
  })

  it("takes an alias this Host has, without a provider, and refuses one it lacks", async () => {
    await acquireWritableLease()
    const db = getDb()
    await db.sessions.put({
      id: "session-1",
      title: "Pinned",
      model: "gpt-5.4",
      providerOverride: "openai",
      accountId: "acct-openai",
      createdAt: 1,
      updatedAt: 1,
    })
    await db.settings.put({
      id: "singleton",
      modelMappings: [
        { id: "m1", alias: "Work", enabled: true, distribution: "priority", providers: [] },
        { id: "m2", alias: "old", enabled: false, distribution: "priority", providers: [] },
      ],
    } as never)
    const pick = (model: string) =>
      draftAction({
        actionId: `a-alias-${model}`,
        clientSeq: 10,
        baseRevision: undefined,
        action: { kind: "session.model", provider: null, model },
      })
    for (const model of ["old", "unknown", "gpt-5.4"]) {
      await expect(validateHostStateBusinessAction(pick(model))).resolves.toMatchObject({
        code: "host_state_model_alias_unknown",
      })
    }
    for (const model of ["auto", "work"]) {
      await expect(validateHostStateBusinessAction(pick(model))).resolves.toBeUndefined()
    }
    await commitHostStateAction({ action: pick("work"), now: 1000 })
    const row = await db.sessions.get("session-1")
    expect(row).toMatchObject({ model: "work" })
    expect(row?.providerOverride).toBeUndefined()
    expect(row?.accountId).toBeUndefined()
  })

  it("handles same-generation timestamp retries, cross-generation retries, and validates target continuation on thread-handoff session.import (ADV07, O4)", async () => {
    await acquireWritableLease()
    const db = getDb()
    const turns = [{ turnId: "t1", role: "user" as const, text: "Continue work" }]
    const sequenceDigest = computeSequenceDigest(turns)
    const envelope = {
      header: {
        canonicalVersion: 1 as const,
        canonicalSessionId: "thread-handoff:adv07-ticket",
        sourceRuntime: "ai-sdk",
        importFidelity: "structured" as const,
        title: "Remote Handoff",
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
        turnCount: 1,
        sequenceDigest,
      },
      turns,
    }
    await db.threadHandoffTickets.put({
      ticketVersion: 1,
      ticketId: "adv07-ticket",
      role: "target",
      state: "preparing",
      source: {
        hostRef: "src",
        kind: "desktop",
        sessionId: "src-1",
        title: "Remote Handoff",
        messageCount: 1,
      },
      target: { hostRef: "dst", kind: "cloud", sessionId: "handoff-adv07-ticket" },
      transport: "remote-host",
      project: {},
      requirements: {
        capabilities: [],
        hostOperations: [],
        providerRefs: [],
        models: [],
        credentialProfileRefs: [],
      },
      continuation: {
        sourceRuntime: "ai-sdk",
        runtimeKind: "builtin",
        runtimeFamily: "ai-sdk",
        engineMode: "enhanced",
        fidelity: "contextual",
        sequenceDigest,
        systemPrompt: "Preserve strict mode",
        characterId: "char-not-on-host",
        model: "gpt-5.4",
        providerOverride: "openai",
      },
      attachments: [],
      pendingApprovals: [],
      history: [{ state: "preparing", at: 100 }],
      createdAt: 100,
      updatedAt: 100,
      expiresAt: 100_000,
    })

    const importAction = (overrides: Record<string, unknown> = {}) =>
      draftAction({
        channel: sessionStateChannel(scope.targetId, "handoff-adv07-ticket"),
        sessionId: "handoff-adv07-ticket",
        actionId: "thread-handoff:adv07-ticket:import",
        baseRevision: undefined,
        createdAt: 1000,
        action: { kind: "session.import", envelope },
        ...overrides,
      })

    const first = await commitHostStateAction({
      action: importAction({ createdAt: 1000 }),
      mutation: {
        kind: "session.imported",
        title: "Remote Handoff",
        transcriptRevision: 1,
        revision: 1,
      },
      now: 1000,
    })
    expect(first.duplicate).toBe(false)
    const importedSession = await db.sessions.get("handoff-adv07-ticket")
    expect(importedSession).toMatchObject({
      systemPrompt: "Preserve strict mode",
      runtimeRef: { kind: "builtin", engine: "ai-sdk" },
      engineMode: "enhanced",
      model: "gpt-5.4",
      providerOverride: "openai",
    })
    // Missing character on target host is NOT persisted blindly.
    expect(importedSession?.characterId).toBeUndefined()

    // Same-generation retry with a fresh createdAt succeeds as duplicate (ADV07).
    const retrySameGen = await commitHostStateAction({
      action: importAction({ createdAt: 2500 }),
      mutation: {
        kind: "session.imported",
        title: "Remote Handoff",
        transcriptRevision: 1,
        revision: 1,
      },
      now: 2500,
    })
    expect(retrySameGen.duplicate).toBe(true)

    // Tampered envelope under the same actionId still conflicts.
    await expect(
      commitHostStateAction({
        action: importAction({
          createdAt: 2600,
          action: {
            kind: "session.import",
            envelope: { ...envelope, header: { ...envelope.header, title: "Tampered" } },
          },
        }),
        now: 2600,
      })
    ).rejects.toMatchObject({ code: "host_state_action_conflict" })

    // Cross-generation retry after Host restart passes validation and commits without session_exists (ADV07).
    const nextLease = await acquireHostStateLease({
      hostId: scope.hostId,
      ownerId: "brain-b",
      now: 40_000,
    })
    expect(nextLease.hostGeneration).toBe(2)
    const crossGenAction = importAction({ hostGeneration: 2, createdAt: 41_000 })
    await expect(validateHostStateBusinessAction(crossGenAction)).resolves.toBeUndefined()
    const retryCrossGen = await commitHostStateAction({
      action: crossGenAction,
      mutation: {
        kind: "session.imported",
        title: "Remote Handoff",
        transcriptRevision: 1,
        revision: 2,
      },
      now: 41_000,
    })
    expect(retryCrossGen.event.outcome).toBe("applied")
  })
})
