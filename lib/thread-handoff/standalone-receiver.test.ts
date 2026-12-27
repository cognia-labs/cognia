/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import { computeSequenceDigest } from "@cognia/agent-config-types/canonical-session"
import { buildThreadHandoffOffer } from "./orchestrator"
import { resumeAcceptedThreadHandoff } from "./standalone-receiver"
import type { ThreadHandoffOfferFrame } from "./orchestrator"
const mockCall = jest.fn()
const mockLocalAttachmentRefs = jest.fn()
jest.mock("./attachments", () => ({
  ...jest.requireActual("./attachments"),
  localThreadHandoffAttachmentRefs: (...args: unknown[]) => mockLocalAttachmentRefs(...args),
}))
const mockIssueLease = jest.fn().mockResolvedValue({ token: "lease" })
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: () => "mobile",
}))
jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  transport: { call: (...args: unknown[]) => mockCall(...args) },
}))
jest.mock("@/lib/tauri/admin-lease", () => ({
  issueHostAdminLease: (...args: unknown[]) => mockIssueLease(...args),
}))
import {
  completeInboundThreadHandoff,
  declineInboundThreadHandoff,
  prepareInboundThreadHandoff,
  settleInboundThreadHandoffs,
  type PreparedInboundThreadHandoff,
} from "./standalone-receiver"

const frame = {
  ticket: {
    role: "target",
    target: { kind: "mobile", hostRef: "phone-1" },
  },
} as ThreadHandoffOfferFrame

describe("standalone thread handoff receiver", () => {
  it.each([
    { role: "source", target: { kind: "mobile", hostRef: "phone-1" } },
    { role: "target", target: { kind: "cloud", hostRef: "phone-1" } },
  ])("ignores offers that are not mobile target offers", async (ticket) => {
    await expect(
      prepareInboundThreadHandoff({ ...frame, ticket } as never, "phone-1")
    ).resolves.toBeNull()
  })

  it.each([
    { role: "source", state: "accepted", target: { sessionId: "s" } },
    { role: "target", state: "accepted", target: {} },
  ])("refuses resume without target ownership and a target session", async (ticket) => {
    await expect(resumeAcceptedThreadHandoff(ticket as never)).rejects.toThrow(
      "target_not_accepted"
    )
  })
  it("ignores offers addressed to another device", async () => {
    await expect(
      prepareInboundThreadHandoff(frame, "phone-2", {
        environment: jest.fn() as never,
      })
    ).resolves.toBeNull()
  })

  it("never imports when preflight is blocked", async () => {
    const importSession = jest.fn()
    const prepared = {
      frame,
      ticket: frame.ticket,
      preflight: { ok: false, blockers: [], achievableFidelity: "unsupported", checkedAt: 1 },
    } as PreparedInboundThreadHandoff
    await expect(completeInboundThreadHandoff(prepared, { importSession })).rejects.toThrow(
      "thread_handoff_preflight_blocked"
    )
    expect(importSession).not.toHaveBeenCalled()
  })
})

describe("the source decides how a handoff ends", () => {
  const environment = async () => ({
    capabilities: ["thread-handoff-v1", "thread-handoff-structured-v1"],
    hostOperations: [],
    providerRefs: [],
    models: [],
    credentialProfileRefs: [],
    workspaceRefs: [],
    attachmentRefs: [],
    protocolVersion: 1,
    nativeRuntimeAvailable: false,
  })
  const incoming = async (ticketId: string) => {
    const offer = await buildThreadHandoffOffer(
      { id: "source", title: "Thread", createdAt: 1, updatedAt: 1 },
      { kind: "mobile", hostRef: "phone-1" },
      Date.now(),
      { ticketId, deployments: [], messages: [] }
    )
    return { ...offer, ticket: { ...offer.ticket, role: "target" as const } }
  }
  const sourceIn = (state: string, offer: ThreadHandoffOfferFrame) => ({
    ...offer.ticket,
    role: "source",
    state,
  })
  /** Accepted here, while the source's answer was lost. */
  const acceptedHere = async (ticketId: string) => {
    const offer = await incoming(ticketId)
    const prepared = await prepareInboundThreadHandoff(offer, "phone-1", { environment })
    const commitSource = jest.fn().mockRejectedValue(new Error("answer lost"))
    await expect(completeInboundThreadHandoff(prepared!, { commitSource })).rejects.toThrow(
      "answer lost"
    )
    return offer
  }
  const here = (ticketId: string) => getDb().threadHandoffTickets.get([ticketId, "target"])

  beforeEach(async () => {
    mockCall.mockReset().mockResolvedValue(null)
    await getDb().threadHandoffTickets.clear()
    await getDb().sessions.clear()
    await getDb().messages.clear()
  })

  it("answers a repeated offer with the refusal it already gave (H03)", async () => {
    const offer = await incoming("declined")
    const client = { status: jest.fn(), abort: jest.fn() }
    client.abort.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({})
    await expect(declineInboundThreadHandoff(offer.ticket, client)).resolves.toBe("recorded")
    // The source never heard, so it asks again. Nobody is asked here.
    await expect(
      prepareInboundThreadHandoff(offer, "phone-1", { environment, source: client })
    ).resolves.toBeNull()
    expect(client.abort).toHaveBeenLastCalledWith("declined", "source", "not-accepted")
    // Told now: comparing notes has nothing left to say.
    client.abort.mockClear()
    await settleInboundThreadHandoffs(client)
    expect(client.abort).not.toHaveBeenCalled()
  })

  it("tells the source of a refusal when the link returns, not only when asked again (H03)", async () => {
    const offer = await incoming("declined-later")
    const client = { status: jest.fn(), abort: jest.fn() }
    client.abort.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({})
    await declineInboundThreadHandoff(offer.ticket, client)
    await settleInboundThreadHandoffs(client)
    expect(client.abort).toHaveBeenCalledTimes(2)
    // Past the deadline the source can only start over, so nothing is owed.
    await getDb().threadHandoffTickets.clear()
    client.abort.mockReset().mockRejectedValue(new Error("offline"))
    await declineInboundThreadHandoff(offer.ticket, client)
    client.abort.mockClear()
    await settleInboundThreadHandoffs(client, offer.ticket.expiresAt)
    expect(client.abort).not.toHaveBeenCalled()
  })

  it("does not import an offer that was taken back while it sat on screen (H02)", async () => {
    const offer = await incoming("stale")
    const prepared = await prepareInboundThreadHandoff(offer, "phone-1", { environment })
    mockCall.mockResolvedValue(sourceIn("aborted", offer))
    const importSession = jest.fn()
    await expect(completeInboundThreadHandoff(prepared!, { importSession })).rejects.toThrow(
      "thread_handoff_withdrawn"
    )
    expect(importSession).not.toHaveBeenCalled()
    expect(await here("stale")).toBeUndefined()
  })

  it("drops its read-only copy when the source took the conversation back (H02)", async () => {
    const offer = await acceptedHere("withdrawn")
    expect((await getDb().sessions.get("handoff-withdrawn"))?.handoffLock?.state).toBe("frozen")
    mockCall.mockImplementation(async (name) => {
      if (name === "thread_handoff_commit") throw new Error("cannot transition")
      return sourceIn("aborted", offer)
    })
    const accepted = (await here("withdrawn"))!
    await expect(resumeAcceptedThreadHandoff(accepted)).rejects.toThrow("thread_handoff_withdrawn")
    expect(await getDb().sessions.get("handoff-withdrawn")).toBeUndefined()
    expect((await here("withdrawn"))?.state).toBe("aborted")
  })

  it("settles accepted copies by the source's state when the link returns", async () => {
    const gone = await acceptedHere("gone")
    const done = await acceptedHere("done")
    const open = await acceptedHere("open")
    const states: Record<string, unknown> = {
      gone: sourceIn("aborted", gone),
      done: sourceIn("committed", done),
      open: sourceIn("frozen", open),
    }
    await settleInboundThreadHandoffs({
      status: async (ticketId: string) => states[ticketId] as never,
      abort: jest.fn(),
    })
    expect(await getDb().sessions.get("handoff-gone")).toBeUndefined()
    expect((await here("done"))?.state).toBe("committed")
    expect((await getDb().sessions.get("handoff-done"))?.handoffLock).toBeUndefined()
    // Still the person's to finish: the source commits only with their consent.
    expect((await here("open"))?.state).toBe("accepted")
    expect((await getDb().sessions.get("handoff-open"))?.handoffLock?.state).toBe("frozen")
  })
})

describe("standalone receiver continuation and recovery", () => {
  beforeEach(async () => {
    mockLocalAttachmentRefs
      .mockReset()
      .mockImplementation(jest.requireActual("./attachments").localThreadHandoffAttachmentRefs)
    await getDb().threadHandoffTickets.clear()
    await getDb().sessions.clear()
    await getDb().messages.clear()
  })

  it("uses production preflight, lease and RPC defaults and completes an interrupted target commit", async () => {
    const offer = await buildThreadHandoffOffer(
      { id: "source", title: "Thread", createdAt: 1, updatedAt: 1 },
      { kind: "mobile", hostRef: "phone-1" },
      Date.now(),
      { ticketId: "defaults", deployments: [], messages: [] }
    )
    const incoming = { ...offer, ticket: { ...offer.ticket, role: "target" as const } }
    incoming.envelope.goals = [
      { goalId: "goal", description: "Keep production unchanged", status: "active" },
    ]
    const prepared = await prepareInboundThreadHandoff(incoming, "phone-1")
    expect(prepared?.preflight).toMatchObject({ ok: true, blockers: [] })
    mockCall.mockImplementation(async (_name, args) => ({
      proof: {
        ticketId: args.ticketId,
        state: "committed",
        sourceHostRef: incoming.ticket.source.hostRef,
        sourceSessionId: "source",
        sequenceDigest: incoming.ticket.continuation.sequenceDigest,
      },
    }))
    const commitTarget = jest.fn().mockRejectedValue(new Error("target commit interrupted"))
    await expect(completeInboundThreadHandoff(prepared!, { commitTarget })).rejects.toThrow(
      "target commit interrupted"
    )
    const accepted = (await getDb().threadHandoffTickets.get(["defaults", "target"]))!
    expect(accepted.state).toBe("accepted")
    await expect(resumeAcceptedThreadHandoff(accepted)).resolves.toMatchObject({
      state: "committed",
    })
    expect(mockIssueLease).toHaveBeenCalledWith(["thread_handoff_commit"])
    expect(mockCall).toHaveBeenCalledWith(
      "thread_handoff_commit",
      expect.objectContaining({ role: "source", adminLease: "lease" })
    )
    expect((await getDb().sessions.get("handoff-defaults"))?.handoffLock).toBeUndefined()
    expect((await getDb().sessions.get("handoff-defaults"))?.importCanonicalState?.goals).toEqual(
      incoming.envelope.goals
    )
    expect((await getDb().sessions.get("handoff-defaults"))?.branchSeed?.content).toContain(
      "Keep production unchanged"
    )
  })

  it("restores structured content with a frozen target, then resumes a lost source commit response", async () => {
    const offer = await buildThreadHandoffOffer(
      {
        id: "source",
        title: "Thread",
        createdAt: 1,
        updatedAt: 1,
        model: "target-model",
        providerOverride: "target-provider",
        workingDir: "/source/private",
      },
      { kind: "mobile", hostRef: "phone-1" },
      100,
      {
        ticketId: "retry",
        deployments: [],
        messages: [
          {
            id: "a",
            role: "assistant",
            parts: [
              { type: "text", text: "Answer" },
              { type: "reasoning", text: "Reason" },
            ],
          },
        ],
      }
    )
    const incoming = { ...offer, ticket: { ...offer.ticket, role: "target" as const } }
    const prepared = await prepareInboundThreadHandoff(incoming, "phone-1", {
      now: () => 150,
      environment: async () => ({
        capabilities: ["thread-handoff-v1", "thread-handoff-structured-v1"],
        hostOperations: [],
        providerRefs: ["target-provider"],
        models: ["target-model"],
        credentialProfileRefs: [],
        workspaceRefs: [],
        attachmentRefs: [],
        protocolVersion: 1,
        nativeRuntimeAvailable: false,
      }),
    })
    expect(prepared?.preflight.ok).toBe(true)
    const issueLease = jest.fn().mockResolvedValue({ token: "lease" })
    const commitSource = jest
      .fn()
      .mockRejectedValueOnce(new Error("response lost"))
      .mockImplementation(async (_id, proof) => ({
        proof: {
          ticketId: "retry",
          state: "committed",
          sourceHostRef: incoming.ticket.source.hostRef,
          sourceSessionId: "source",
          sequenceDigest: proof.sequenceDigest,
        },
      }))
    await expect(
      completeInboundThreadHandoff(prepared!, { now: () => 200, issueLease, commitSource })
    ).rejects.toThrow("response lost")
    const accepted = (await getDb().threadHandoffTickets.get(["retry", "target"]))!
    expect(accepted.state).toBe("accepted")
    expect((await getDb().sessions.get("handoff-retry"))?.handoffLock?.state).toBe("frozen")
    const target = await getDb().sessions.get("handoff-retry")
    expect(target?.model).toBe("target-model")
    expect(target?.providerOverride).toBe("target-provider")
    expect(target?.workingDir).toBeUndefined()
    expect((await getDb().messages.get("handoff-retry:a"))?.parts).toEqual(
      expect.arrayContaining([{ type: "reasoning", text: "Reason", state: "done" }])
    )
    await expect(
      resumeAcceptedThreadHandoff(accepted, { now: () => 300, issueLease, commitSource })
    ).resolves.toMatchObject({ state: "committed" })
    expect((await getDb().sessions.get("handoff-retry"))?.handoffLock).toBeUndefined()
    await expect(resumeAcceptedThreadHandoff({ ...accepted, state: "aborted" })).rejects.toThrow(
      "thread_handoff_target_not_accepted"
    )
  })

  describe("attachment media (ADR-0262 S2, audit F03)", () => {
    const sourceRef = "cognia-media:" + "a".repeat(64)
    const versionRef = "cognia-media:" + "b".repeat(64)

    async function preparedWithAttachment(ticketId: string) {
      const offer = await buildThreadHandoffOffer(
        { id: "source", title: "Thread", createdAt: 1, updatedAt: 1 },
        { kind: "mobile", hostRef: "phone-1" },
        100,
        {
          ticketId,
          deployments: [],
          messages: [{ id: "a", role: "user", parts: [{ type: "text", text: "See image" }] }],
        }
      )
      const turns = offer.envelope.turns.map((turn) => ({
        ...turn,
        parts: [
          {
            type: "file" as const,
            uri: sourceRef,
            name: "image.png",
            mediaType: "image/png",
            digest: "d".repeat(64),
            size: 3,
          },
        ],
      }))
      const sequenceDigest = computeSequenceDigest(turns)
      const incoming: ThreadHandoffOfferFrame = {
        ...offer,
        envelope: {
          ...offer.envelope,
          header: { ...offer.envelope.header, sequenceDigest },
          turns,
        },
        ticket: {
          ...offer.ticket,
          role: "target",
          continuation: { ...offer.ticket.continuation, sequenceDigest },
          attachments: [
            {
              attachmentId: sourceRef,
              ref: sourceRef,
              filename: "image.png",
              mediaType: "image/png",
              byteLength: 3,
              digest: "d".repeat(64),
              carriage: "by-ref",
            },
          ],
        },
      }
      const prepared = await prepareInboundThreadHandoff(incoming, "phone-1", {
        now: () => 150,
        environment: async () => ({
          capabilities: ["thread-handoff-v1", "thread-handoff-structured-v1"],
          hostOperations: [],
          providerRefs: [],
          models: [],
          credentialProfileRefs: [],
          workspaceRefs: [],
          attachmentRefs: [sourceRef],
          protocolVersion: 1,
          nativeRuntimeAvailable: false,
        }),
      })
      expect(prepared?.preflight.ok).toBe(true)
      return prepared!
    }

    const commitSource = jest.fn(async (ticketId: string, proof: { sequenceDigest: string }) => ({
      proof: {
        ticketId,
        state: "committed" as const,
        sourceHostRef: (await getDb().threadHandoffTickets.get([ticketId, "target"]))!.source
          .hostRef,
        sourceSessionId: "source",
        sequenceDigest: proof.sequenceDigest,
      },
    }))
    const issueLease = jest.fn().mockResolvedValue({ token: "lease" })

    it("imports file parts pointing at the local copy the receive verified", async () => {
      const prepared = await preparedWithAttachment("media")
      mockLocalAttachmentRefs.mockResolvedValueOnce(new Map([[sourceRef, versionRef]]))
      await expect(
        completeInboundThreadHandoff(prepared, {
          now: () => 200,
          issueLease,
          commitSource: commitSource as never,
        })
      ).resolves.toMatchObject({ state: "committed" })
      expect(mockLocalAttachmentRefs).toHaveBeenCalledWith(
        expect.objectContaining({ ticketId: "media" })
      )
      expect((await getDb().messages.get("handoff-media:a"))?.parts).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "file", url: versionRef })])
      )
    })

    it("does not import when an attachment has no verified local copy", async () => {
      const prepared = await preparedWithAttachment("unverified")
      mockLocalAttachmentRefs.mockRejectedValueOnce(
        new Error("thread_handoff_attachment_unresolvable")
      )
      await expect(
        completeInboundThreadHandoff(prepared, {
          now: () => 200,
          issueLease,
          commitSource: commitSource as never,
        })
      ).rejects.toThrow("thread_handoff_attachment_unresolvable")
      expect(await getDb().sessions.get("handoff-unverified")).toBeUndefined()
      expect(await getDb().messages.get("handoff-unverified:a")).toBeUndefined()
    })

    it("binds imported session and messages to the ticket's preflighted workspace rather than active project (A10)", async () => {
      const db = getDb()
      await db.projects.put({
        id: "proj-active",
        name: "Active",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      await db.projects.put({
        id: "proj-target",
        name: "Target",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      const offer = await buildThreadHandoffOffer(
        { id: "src-a10", title: "Scoped", projectId: "proj-target", createdAt: 1, updatedAt: 1 },
        { kind: "mobile", hostRef: "phone-1" },
        Date.now(),
        {
          ticketId: "a10-bound",
          deployments: [],
          messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "hello" }] }] as never,
        }
      )
      const incoming = { ...offer, ticket: { ...offer.ticket, role: "target" as const } }
      const prepared = await prepareInboundThreadHandoff(incoming, "phone-1")
      expect(prepared?.preflight.ok).toBe(true)
      await expect(
        completeInboundThreadHandoff(prepared!, {
          issueLease,
          commitSource: async (_id, proof) => ({
            proof: {
              ticketId: proof.ticketId,
              state: "committed",
              sourceHostRef: incoming.ticket.source.hostRef,
              sourceSessionId: "src-a10",
              sequenceDigest: proof.sequenceDigest,
            },
          }),
        })
      ).resolves.toMatchObject({ state: "committed" })
      expect((await db.sessions.get("handoff-a10-bound"))?.projectId).toBe("proj-target")
      const importedMsgs = await db.messages
        .where("sessionId")
        .equals("handoff-a10-bound")
        .toArray()
      expect(importedMsgs.length).toBe(1)
      expect(importedMsgs[0]?.projectId).toBe("proj-target")
    })

    it("preserves systemPrompt, validates characterId locally, and maps builtin engine on mobile import (O4)", async () => {
      const db = getDb()
      await db.characters.put({
        id: "char-local",
        name: "Local Helper",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      const offer = await buildThreadHandoffOffer(
        {
          id: "src-o4",
          title: "Engine & Context",
          systemPrompt: "Always check invariants",
          characterId: "char-local",
          runtimeRef: { kind: "builtin", engine: "claude-agent-sdk" },
          engineMode: "pure",
          createdAt: 1,
          updatedAt: 1,
        },
        { kind: "mobile", hostRef: "phone-1" },
        Date.now(),
        { ticketId: "o4-mobile", deployments: [], messages: [] }
      )
      const incoming = { ...offer, ticket: { ...offer.ticket, role: "target" as const } }
      const prepared = await prepareInboundThreadHandoff(incoming, "phone-1")
      expect(prepared?.preflight.ok).toBe(true)
      expect(prepared?.preflight.blockers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "host-operation-missing",
            ref: "runtime:claude-agent-sdk",
            severity: "degraded",
          }),
        ])
      )
      await completeInboundThreadHandoff(prepared!, {
        issueLease: async () => ({ token: "lease" }),
        commitSource: async (_id, proof) => ({
          proof: {
            ticketId: proof.ticketId,
            state: "committed",
            sourceHostRef: incoming.ticket.source.hostRef,
            sourceSessionId: "src-o4",
            sequenceDigest: proof.sequenceDigest,
          },
        }),
      })
      const imported = await db.sessions.get("handoff-o4-mobile")
      expect(imported).toMatchObject({
        systemPrompt: "Always check invariants",
        characterId: "char-local",
        runtimeRef: { kind: "builtin", engine: "ai-sdk" },
      })

      // Missing characterId on target is disclosed and omitted instead of leaving a dangling binding.
      const missingOffer = await buildThreadHandoffOffer(
        {
          id: "src-o4-missing",
          title: "Missing Character",
          systemPrompt: "Keep system prompt",
          characterId: "char-absent",
          createdAt: 1,
          updatedAt: 1,
        },
        { kind: "mobile", hostRef: "phone-1" },
        Date.now(),
        { ticketId: "o4-mobile-missing", deployments: [], messages: [] }
      )
      const missingIncoming = {
        ...missingOffer,
        ticket: { ...missingOffer.ticket, role: "target" as const },
      }
      const missingPrepared = await prepareInboundThreadHandoff(missingIncoming, "phone-1")
      expect(missingPrepared?.preflight.blockers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "capability-missing",
            ref: "character:char-absent",
            severity: "degraded",
          }),
        ])
      )
      await completeInboundThreadHandoff(missingPrepared!, {
        issueLease: async () => ({ token: "lease" }),
        commitSource: async (_id, proof) => ({
          proof: {
            ticketId: proof.ticketId,
            state: "committed",
            sourceHostRef: missingIncoming.ticket.source.hostRef,
            sourceSessionId: "src-o4-missing",
            sequenceDigest: proof.sequenceDigest,
          },
        }),
      })
      const importedMissing = await db.sessions.get("handoff-o4-mobile-missing")
      expect(importedMissing?.systemPrompt).toBe("Keep system prompt")
      expect(importedMissing?.characterId).toBeUndefined()
    })
  })
})
