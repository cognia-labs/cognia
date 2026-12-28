/** @jest-environment jsdom */

import { setupDbTestFixture } from "@/lib/db/test-fixture"

import { computeSequenceDigest } from "@cognia/agent-config-types/canonical-session"
import type { CanonicalSession } from "@cognia/agent-config-types/canonical-session"
import type { ThreadHandoffTicket } from "@cognia/agent-config-types/thread-handoff"
import {
  listDueHostDispatch,
  enqueueHostDispatch,
  terminateHostDispatch,
} from "@/lib/db/host-dispatch-queue"
import { getDb } from "@/lib/db/schema"
import { fenceWorkspaceForRemoval } from "@/lib/workspace/workspace-removal-fence"
import {
  acceptThreadHandoff,
  abortThreadHandoff,
  commitThreadHandoff,
  declineThreadHandoff,
  offerThreadHandoff,
  preflightThreadHandoff,
} from "./service"

function ticket(overrides: Partial<ThreadHandoffTicket> = {}): ThreadHandoffTicket {
  return {
    ticketVersion: 1,
    ticketId: "ticket-1",
    role: "source",
    state: "preparing",
    source: {
      hostRef: "host-source",
      kind: "desktop",
      sessionId: "session-source",
      title: "Thread",
      messageCount: 1,
    },
    target: { hostRef: "host-target", kind: "cloud" },
    transport: "remote-host",
    project: { workspaceRef: "workspace-main" },
    requirements: {
      capabilities: ["agent-runtime"],
      hostOperations: [{ feature: "chat", operation: "send" }],
      providerRefs: ["provider-openai"],
      models: ["gpt-x"],
      credentialProfileRefs: ["credential-main"],
      minProtocolVersion: 1,
    },
    continuation: {
      sourceRuntime: "ai-sdk",
      sdkSessionId: "sdk-source",
      fidelity: "native-exact",
      sequenceDigest: computeSequenceDigest([{ turnId: "turn-1", role: "user", text: "hello" }]),
      seedTranscript: "User: hello",
    },
    attachments: [],
    pendingApprovals: [],
    history: [{ state: "preparing", at: 100 }],
    createdAt: 100,
    updatedAt: 100,
    expiresAt: 10_000,
    ...overrides,
  }
}

const envelope: CanonicalSession = {
  header: {
    canonicalVersion: 1,
    canonicalSessionId: "canonical-source",
    sourceRuntime: "ai-sdk",
    importFidelity: "structured",
    title: "Thread",
    createdAt: "2026-08-28T00:00:00.000Z",
    updatedAt: "2026-08-28T00:00:00.000Z",
    turnCount: 1,
    sequenceDigest: computeSequenceDigest([{ turnId: "turn-1", role: "user", text: "hello" }]),
  },
  turns: [{ turnId: "turn-1", role: "user", text: "hello" }],
}

describe("thread handoff ownership protocol", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    await getDb().sessions.put({
      id: "session-source",
      title: "Thread",
      createdAt: 1,
      updatedAt: 1,
    })
  })

  it("rejects invalid roles, non-preparing offers, missing sources and shared or competing ownership", async () => {
    await expect(offerThreadHandoff(ticket({ role: "target" }))).rejects.toThrow(
      "requires source role"
    )
    await expect(offerThreadHandoff(ticket({ state: "frozen" }))).rejects.toThrow(
      "requires a preparing ticket"
    )
    await expect(offerThreadHandoff(ticket({ ticketVersion: 999 } as never))).rejects.toThrow(
      "invalid thread handoff ticket"
    )
    await getDb().sessions.delete("session-source")
    await expect(offerThreadHandoff(ticket())).rejects.toThrow("source_session_not_found")
    await getDb().sessions.put({
      id: "session-source",
      title: "Shared",
      createdAt: 1,
      updatedAt: 1,
      collaboration: { sharedSessionId: "shared" },
    } as never)
    await expect(offerThreadHandoff(ticket())).rejects.toThrow(
      "shared_session_requires_executor_transfer"
    )
    await getDb().sessions.update("session-source", {
      collaboration: undefined,
      handoffLock: { ticketId: "other", state: "frozen", targetHostRef: "other", at: 1 },
    })
    await expect(offerThreadHandoff(ticket())).rejects.toThrow("source_already_locked")
    // A conversation whose workspace is being removed is not frozen (F27).
    await getDb().sessions.update("session-source", {
      handoffLock: undefined,
      projectId: "p-removing",
    })
    const release = fenceWorkspaceForRemoval("p-removing")
    try {
      await expect(offerThreadHandoff(ticket())).rejects.toThrow("source_workspace_removing")
    } finally {
      release()
    }
    expect((await getDb().sessions.get("session-source"))?.handoffLock).toBeUndefined()
  })

  it("reports missing protocol, workspace, provider and model, and cannot fake native continuation without a seed", () => {
    const base = ticket()
    const result = preflightThreadHandoff(
      {
        ...base,
        continuation: { ...base.continuation, seedTranscript: undefined },
        requirements: { ...base.requirements, hostOperations: [{ feature: "chat" }] },
      },
      {
        capabilities: [],
        hostOperations: [],
        providerRefs: [],
        models: [],
        credentialProfileRefs: [],
        workspaceRefs: [],
        attachmentRefs: [],
        protocolVersion: 0,
        nativeRuntimeAvailable: false,
      }
    )
    expect(result.achievableFidelity).toBe("unsupported")
    expect(result.blockers.map((b) => b.kind)).toEqual(
      expect.arrayContaining([
        "protocol-incompatible",
        "workspace-unavailable",
        "provider-unavailable",
        "model-unavailable",
      ])
    )
    const native = preflightThreadHandoff(
      { ...base, requirements: { ...base.requirements, hostOperations: [{ feature: "chat" }] } },
      {
        capabilities: ["agent-runtime"],
        hostOperations: [{ feature: "chat", operation: "send" }],
        providerRefs: ["provider-openai"],
        models: ["gpt-x"],
        credentialProfileRefs: ["credential-main"],
        workspaceRefs: ["workspace-main"],
        attachmentRefs: [],
        protocolVersion: 1,
        nativeRuntimeAvailable: true,
      }
    )
    expect(native).toMatchObject({ ok: true, achievableFidelity: "native-exact" })
  })

  it("refuses expired or unapproved acceptance before importing", async () => {
    const importSession = jest.fn()
    await expect(
      acceptThreadHandoff({ ticket: ticket(), envelope }, { importSession })
    ).rejects.toThrow("requires target role")
    await expect(
      acceptThreadHandoff({ ticket: ticket({ role: "target" }), envelope }, { importSession })
    ).rejects.toThrow("preflight_blocked")
    await expect(
      acceptThreadHandoff(
        {
          ticket: ticket({
            role: "target",
            preflight: { ok: true, blockers: [], achievableFidelity: "contextual", checkedAt: 1 },
          }),
          envelope,
        },
        { importSession }
      )
    ).rejects.toThrow("offer_expired")
    expect(importSession).not.toHaveBeenCalled()
  })

  it.each(["missing", "aborted", "accepted", "committed", "no-session"])(
    "recovers or refuses an import interrupted by %s state without granting a new writer",
    async (state) => {
      const incoming = ticket({
        role: "target",
        target: { hostRef: "host-target", kind: "cloud", sessionId: "target" },
        preflight: { ok: true, blockers: [], achievableFidelity: "contextual", checkedAt: 1 },
      })
      const run = acceptThreadHandoff(
        { ticket: incoming, envelope },
        {
          now: 200,
          importSession: async () => {
            if (state === "missing")
              await getDb().threadHandoffTickets.delete([incoming.ticketId, "target"])
            else if (state !== "no-session")
              await getDb().threadHandoffTickets.put({
                ...incoming,
                state: state as ThreadHandoffTicket["state"],
              })
          },
        }
      )
      if (state === "accepted" || state === "committed")
        await expect(run).resolves.toMatchObject({ ticket: { state } })
      else await expect(run).rejects.toThrow()
      expect(await getDb().sessions.get("target")).toBeUndefined()
    }
  )

  it.each(["accepted", "committed"])(
    "deduplicates acceptance of a persisted %s target and rejects changed identity",
    async (state) => {
      const incoming = ticket({
        role: "target",
        state: state as ThreadHandoffTicket["state"],
        target: { hostRef: "host-target", kind: "cloud", sessionId: "target" },
        preflight: { ok: true, blockers: [], achievableFidelity: "contextual", checkedAt: 1 },
      })
      await getDb().threadHandoffTickets.put(incoming)
      const importSession = jest.fn()
      await expect(
        acceptThreadHandoff({ ticket: incoming, envelope }, { now: 200, importSession })
      ).resolves.toMatchObject({ proof: { targetSessionId: "target" } })
      await expect(
        acceptThreadHandoff(
          {
            ticket: { ...incoming, target: { ...incoming.target, hostRef: "impostor" } },
            envelope,
          },
          { now: 200, importSession }
        )
      ).rejects.toThrow("identity_mismatch")
      expect(importSession).not.toHaveBeenCalled()
    }
  )

  it("requires matching proofs, returns committed replays, and deletes an abandoned accepted copy before source abort", async () => {
    await expect(
      commitThreadHandoff({ ticketId: "missing", role: "target", sourceCommitProof: {} as never })
    ).rejects.toThrow("not_found")
    await expect(abortThreadHandoff({ ticketId: "missing", role: "source" })).rejects.toThrow(
      "not_found"
    )
    const source = await offerThreadHandoff(ticket(), 200)
    await expect(
      commitThreadHandoff({ ticketId: source.ticketId, role: "source", acceptedProof: {} as never })
    ).rejects.toThrow("accepted_proof_invalid")
    const target = {
      ...source,
      role: "target" as const,
      state: "accepted" as const,
      target: { ...source.target, sessionId: "target" },
    }
    await getDb().threadHandoffTickets.put(target)
    await getDb().sessions.put({ id: "target", title: "Frozen", createdAt: 1, updatedAt: 1 })
    await getDb().messages.put({
      id: "t",
      sessionId: "target",
      role: "user",
      parts: [],
      createdAt: 1,
    })
    await expect(
      commitThreadHandoff({
        ticketId: target.ticketId,
        role: "target",
        sourceCommitProof: {} as never,
      })
    ).rejects.toThrow("commit_proof_invalid")
    await expect(abortThreadHandoff({ ticketId: target.ticketId, role: "target" })).rejects.toThrow(
      "copy was deleted"
    )
    const aborted = await abortThreadHandoff({
      ticketId: target.ticketId,
      role: "target",
      peerDisposition: "deleted",
    })
    expect(await getDb().sessions.get("target")).toBeUndefined()
    expect(await getDb().messages.get("t")).toBeUndefined()
    expect(await abortThreadHandoff({ ticketId: target.ticketId, role: "target" })).toEqual(aborted)
    for (const role of ["source", "target"] as const) {
      await getDb().threadHandoffTickets.put({ ...source, role, state: "committed" })
      await expect(
        commitThreadHandoff({
          ticketId: source.ticketId,
          role,
          acceptedProof: {} as never,
          sourceCommitProof: {} as never,
        } as never)
      ).resolves.toMatchObject({ ticket: { state: "committed" } })
      await expect(abortThreadHandoff({ ticketId: source.ticketId, role })).rejects.toThrow()
    }
  })

  it("rejects tampered canonical history before creating a target or invoking its importer", async () => {
    const importSession = jest.fn()
    await expect(
      acceptThreadHandoff(
        {
          ticket: ticket({
            role: "target",
            preflight: { ok: true, blockers: [], achievableFidelity: "contextual", checkedAt: 1 },
          }),
          envelope: { ...envelope, turns: [{ ...envelope.turns[0], text: "changed" }] },
        },
        { importSession, now: 200 }
      )
    ).rejects.toThrow("thread_handoff_envelope_integrity_failed")
    expect(importSession).not.toHaveBeenCalled()
    expect(await getDb().threadHandoffTickets.count()).toBe(0)
  })

  it("requires verified attachment availability for every carriage mode", () => {
    const result = preflightThreadHandoff(
      ticket({
        attachments: [
          {
            attachmentId: "image",
            filename: "image.png",
            mediaType: "image/png",
            byteLength: 3,
            digest: "a".repeat(64),
            carriage: "inline",
          },
        ],
      }),
      {
        capabilities: ["agent-runtime"],
        hostOperations: [{ feature: "chat", operation: "send" }],
        providerRefs: ["provider-openai"],
        models: ["gpt-x"],
        credentialProfileRefs: ["credential-main"],
        workspaceRefs: ["workspace-main"],
        attachmentRefs: [],
        protocolVersion: 1,
        nativeRuntimeAvailable: false,
      }
    )
    expect(result.ok).toBe(false)
    expect(result.blockers).toContainEqual({
      kind: "attachment-unresolvable",
      ref: "image",
      severity: "blocking",
    })
  })

  it("does not revive an aborted target when a delayed acceptance arrives", async () => {
    const inputTicket = ticket({
      role: "target",
      state: "aborted",
      preflight: { ok: true, blockers: [], achievableFidelity: "contextual", checkedAt: 1 },
    })
    await getDb().threadHandoffTickets.put(inputTicket)
    const importSession = jest.fn()
    await expect(
      acceptThreadHandoff(
        { ticket: { ...inputTicket, state: "preparing" }, envelope },
        { importSession, now: 200 }
      )
    ).rejects.toThrow()
    expect(importSession).not.toHaveBeenCalled()
  })

  it("atomically freezes the source and makes offer replay idempotent", async () => {
    const offered = await offerThreadHandoff(ticket(), 200)
    const replay = await offerThreadHandoff(ticket(), 300)

    expect(replay).toEqual(offered)
    expect(offered.state).toBe("frozen")
    await expect(getDb().sessions.get("session-source")).resolves.toMatchObject({
      handoffLock: { ticketId: "ticket-1", state: "frozen" },
    })
  })

  it("reports blockers and an honest transcript-seeded fidelity downgrade", () => {
    const result = preflightThreadHandoff(
      ticket(),
      {
        capabilities: [],
        hostOperations: [],
        providerRefs: ["provider-openai"],
        models: ["gpt-x"],
        credentialProfileRefs: [],
        workspaceRefs: ["workspace-main"],
        attachmentRefs: [],
        protocolVersion: 1,
        nativeRuntimeAvailable: false,
      },
      500
    )

    expect(result.ok).toBe(false)
    expect(result.achievableFidelity).toBe("contextual")
    expect(result.blockers.map((blocker) => blocker.kind)).toEqual(
      expect.arrayContaining(["capability-missing", "host-operation-missing", "credential-missing"])
    )
  })

  it("imports a target read-only, commits source first, then unlocks the target", async () => {
    const offered = await offerThreadHandoff(ticket(), 200)
    const accepted = await acceptThreadHandoff(
      {
        ticket: {
          ...offered,
          role: "target",
          target: { ...offered.target, sessionId: "session-target" },
          preflight: {
            ok: true,
            blockers: [],
            achievableFidelity: "structured",
            checkedAt: 300,
          },
        },
        envelope,
      },
      {
        now: 400,
        importSession: async (_envelope, sessionId) => {
          await getDb().sessions.put({
            id: sessionId,
            title: "Thread",
            createdAt: 400,
            updatedAt: 400,
          })
        },
      }
    )
    expect(accepted.ticket.state).toBe("accepted")
    await expect(getDb().sessions.get("session-target")).resolves.toMatchObject({
      handoffLock: { ticketId: "ticket-1", state: "frozen" },
    })

    const source = await commitThreadHandoff({
      ticketId: "ticket-1",
      role: "source",
      at: 500,
      acceptedProof: accepted.proof,
    })
    expect(source.ticket.state).toBe("committed")
    await expect(getDb().sessions.get("session-source")).resolves.toMatchObject({
      handoffLock: { ticketId: "ticket-1", state: "committed" },
    })

    const target = await commitThreadHandoff({
      ticketId: "ticket-1",
      role: "target",
      at: 600,
      sourceCommitProof: source.proof as import("./service").SourceCommitProof,
    })
    expect(target.ticket.state).toBe("committed")
    expect((await getDb().sessions.get("session-target"))?.handoffLock).toBeUndefined()
  })

  const environment = { kind: "environment", environmentId: "env-1" } as const
  const root = { id: "r1", path: "/srv/app" }
  it.each([
    [
      "the checkout its working copy became (ADR-0224 A11b)",
      {
        workspace: { projectId: "workspace-main", root, environment },
        workingDir: "/srv/cognia/handoffs/one/apps/web",
      },
      {
        projectId: "workspace-main",
        workingDir: "/srv/cognia/handoffs/one/apps/web",
        executionContext: { projectRoot: "/srv/cognia/handoffs/one/apps/web", environment },
      },
    ],
    [
      "the workspace's folder, without an environment",
      { workspace: { projectId: "workspace-main", root, environment: { kind: "none" as const } } },
      {
        projectId: "workspace-main",
        executionContext: {
          location: "local",
          projectId: "workspace-main",
          projectRoot: "/srv/app",
          rootId: "r1",
          environment: { kind: "none" },
        },
      },
    ],
  ])("continues in %s", async (_case, workspaceBinding, expected) => {
    const offered = await offerThreadHandoff(ticket(), 200)
    await acceptThreadHandoff(
      {
        ticket: {
          ...offered,
          role: "target",
          target: { ...offered.target, sessionId: "session-bound" },
          preflight: { ok: true, blockers: [], achievableFidelity: "structured", checkedAt: 300 },
        },
        envelope,
      },
      {
        now: 400,
        importSession: async (_envelope, sessionId) => {
          await getDb().sessions.put({
            id: sessionId,
            title: "Thread",
            createdAt: 400,
            updatedAt: 400,
          })
        },
        workspaceBinding,
      }
    )
    await expect(getDb().sessions.get("session-bound")).resolves.toMatchObject({
      ...expected,
      handoffLock: { state: "frozen" },
    })
  })

  it("never unfreezes a source without proof that the target did not accept", async () => {
    await offerThreadHandoff(ticket(), 200)
    await expect(
      abortThreadHandoff({ ticketId: "ticket-1", role: "source", at: 300 })
    ).rejects.toThrow(/proof/i)
    expect((await getDb().sessions.get("session-source"))?.handoffLock?.state).toBe("frozen")

    await expect(
      abortThreadHandoff({
        ticketId: "ticket-1",
        role: "source",
        at: 400,
        peerDisposition: "not-accepted",
      })
    ).resolves.toMatchObject({ state: "aborted" })
    expect((await getDb().sessions.get("session-source"))?.handoffLock).toBeUndefined()
  })

  it("refuses offering a handoff when the source workspace holds an active cross-process removal lease at the logical clock (F27 / X11)", async () => {
    const { metadataWithRemovalMarker } = await import("@/lib/workspace/workspace-removal")
    await getDb().sessions.update("session-source", { projectId: "ws-leased" })
    await getDb().projects.put({
      id: "ws-leased",
      name: "Leased Workspace",
      roots: [],
      metadata: metadataWithRemovalMarker(undefined, {
        mode: "detach",
        startedAt: 100,
        done: [],
        schedules: [],
        residue: [],
        lease: { ownerId: "other-process", expiresAt: 500 },
      }),
      createdAt: 1,
      updatedAt: 1,
    } as never)

    await expect(offerThreadHandoff(ticket(), 400)).rejects.toThrow(
      "thread_handoff_source_workspace_removing"
    )

    // Once the logical clock passes expiresAt, the stale lease no longer blocks handoff.
    const offered = await offerThreadHandoff(ticket(), 600)
    expect(offered.state).toBe("frozen")
  })

  it("cleans up a frozen target copy imported before interruption on TTL sweep and abort replay (ADV02)", async () => {
    const incoming = ticket({
      ticketId: "adv02-sweep",
      role: "target",
      target: { hostRef: "host-target", kind: "cloud", sessionId: "target-adv02" },
      preflight: { ok: true, blockers: [], achievableFidelity: "contextual", checkedAt: 1 },
    })
    const { importHandoffSession } = await import("@/lib/chat/import-handoff-session")
    const { sweepExpiredThreadHandoffTickets } = await import("@/lib/db/thread-handoff-tickets")
    await expect(
      acceptThreadHandoff(
        { ticket: incoming, envelope },
        {
          now: 200,
          importSession: async (_contents, sessionId) => {
            await importHandoffSession({
              sessionId,
              title: "Interrupted",
              messages: [{ role: "user", content: "hello" }],
              handoffSource: "thread-handoff",
              handoffLock: {
                ticketId: incoming.ticketId,
                state: "frozen",
                targetHostRef: "host-target",
                at: 200,
              },
            })
            throw new Error("interrupted before accepted write")
          },
        }
      )
    ).rejects.toThrow("interrupted before accepted write")
    expect(await getDb().sessions.get("target-adv02")).toBeDefined()
    await expect(sweepExpiredThreadHandoffTickets(10_000)).resolves.toMatchObject({
      abortedPreparing: 1,
    })
    expect(await getDb().sessions.get("target-adv02")).toBeUndefined()
    expect(await getDb().messages.where("sessionId").equals("target-adv02").count()).toBe(0)

    // Also verify idempotent abort replay cleans up a frozen copy left behind on an already-aborted ticket.
    const strandedTicket = ticket({
      ticketId: "adv02-abort-replay",
      role: "target",
      state: "aborted",
      target: { hostRef: "host-target", kind: "cloud", sessionId: "target-stranded" },
    })
    await getDb().threadHandoffTickets.put(strandedTicket)
    await getDb().sessions.put({
      id: "target-stranded",
      title: "Stranded",
      handoffSource: "thread-handoff",
      handoffLock: {
        ticketId: strandedTicket.ticketId,
        state: "frozen",
        targetHostRef: "host-target",
        at: 200,
      },
      createdAt: 1,
      updatedAt: 1,
    })
    await abortThreadHandoff({
      ticketId: strandedTicket.ticketId,
      role: "target",
      peerDisposition: "deleted",
    })
    expect(await getDb().sessions.get("target-stranded")).toBeUndefined()

    // Race where sweep retires preparing -> aborted while importSession is writing the frozen copy.
    const raced = ticket({
      ticketId: "adv02-sweep-race",
      role: "target",
      target: { hostRef: "host-target", kind: "cloud", sessionId: "target-raced" },
      preflight: { ok: true, blockers: [], achievableFidelity: "contextual", checkedAt: 1 },
    })
    await expect(
      acceptThreadHandoff(
        { ticket: raced, envelope },
        {
          now: 200,
          importSession: async (_contents, sessionId) => {
            // Sweeper retires preparing ticket before importSession writes its frozen session.
            await sweepExpiredThreadHandoffTickets(10_000)
            await importHandoffSession({
              sessionId,
              title: "Raced",
              messages: [{ role: "user", content: "hello" }],
              handoffSource: "thread-handoff",
              handoffLock: {
                ticketId: raced.ticketId,
                state: "frozen",
                targetHostRef: "host-target",
                at: 200,
              },
            })
          },
        }
      )
    ).rejects.toThrow()
    expect(await getDb().sessions.get("target-raced")).toBeUndefined()
  })

  it("returns the existing acceptance proof on a post-TTL retry after local accept succeeded (ADV07)", async () => {
    const incoming = ticket({
      ticketId: "adv07-post-ttl",
      role: "target",
      state: "accepted",
      expiresAt: 500,
      target: { hostRef: "host-target", kind: "mobile", sessionId: "target-accepted" },
      preflight: { ok: true, blockers: [], achievableFidelity: "contextual", checkedAt: 1 },
    })
    await getDb().threadHandoffTickets.put(incoming)
    const importSession = jest.fn()
    await expect(
      acceptThreadHandoff({ ticket: incoming, envelope }, { now: 10_000, importSession })
    ).resolves.toMatchObject({
      ticket: { state: "accepted" },
      proof: { ticketId: "adv07-post-ttl", targetSessionId: "target-accepted" },
    })
    expect(importSession).not.toHaveBeenCalled()
  })

  it("discloses degraded engine and character mismatches in preflight before accept (O4)", () => {
    const offered = ticket({
      continuation: {
        ...ticket().continuation,
        sdkSessionId: undefined,
        fidelity: "contextual",
        sourceRuntime: "codex-app-server",
        runtimeKind: "external",
        runtimeFamily: "codex-app-server",
        engineMode: "pure",
        characterId: "char-missing",
      },
    })
    const result = preflightThreadHandoff(
      offered,
      {
        capabilities: ["agent-runtime"],
        hostOperations: [{ feature: "chat", operation: "send" }],
        providerRefs: ["provider-openai"],
        models: ["gpt-x"],
        credentialProfileRefs: ["credential-main"],
        workspaceRefs: ["workspace-main"],
        attachmentRefs: [],
        protocolVersion: 1,
        nativeRuntimeAvailable: false,
        availableRuntimes: [{ kind: "builtin", family: "ai-sdk" }],
        characterIds: ["char-other"],
      },
      500
    )
    expect(result.ok).toBe(true)
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "host-operation-missing",
          ref: "runtime:codex-app-server",
          severity: "degraded",
        }),
        expect.objectContaining({
          kind: "capability-missing",
          ref: "character:char-missing",
          severity: "degraded",
        }),
      ])
    )
  })

  describe("the ticket and its delivery settle together", () => {
    const accepted = (offered: ThreadHandoffTicket) => ({
      ticketId: offered.ticketId,
      state: "accepted" as const,
      targetHostRef: offered.target.hostRef,
      targetSessionId: "handoff-session",
      sequenceDigest: offered.continuation.sequenceDigest,
    })
    const offered = async () => {
      await getDb().sessions.put({
        id: "session-source",
        title: "Thread",
        createdAt: 1,
        updatedAt: 1,
      })
      const frozen = await offerThreadHandoff(ticket(), 200)
      await enqueueHostDispatch({
        id: frozen.ticketId,
        accountId: "account",
        domain: "thread-handoff",
        targetRef: "host-target",
        kind: "offer",
        payload: {},
        idempotencyKey: frozen.ticketId,
        expiresAt: frozen.expiresAt,
        now: 200,
      })
      return frozen
    }
    const delivery = () => getDb().hostDispatchQueue.get("ticket-1")

    it("never hands a refused offer out again (H03)", async () => {
      await offered()
      await abortThreadHandoff({
        ticketId: "ticket-1",
        role: "source",
        at: 300,
        peerDisposition: "not-accepted",
      })
      expect(await delivery()).toMatchObject({
        status: "cancelled",
        terminalCode: "handoff_aborted",
      })
      expect(await listDueHostDispatch("account", 1_000_000)).toEqual([])
    })

    it.each([
      ["before the deadline", 300, false],
      ["after the deadline had failed the delivery", 20_000, true],
    ] as const)("counts a proof that arrives %s as delivered (H04)", async (_when, at, late) => {
      const frozen = await offered()
      if (late) await terminateHostDispatch("ticket-1", "deadline expired", "timeout", 10_001)
      const committed = await commitThreadHandoff({
        ticketId: "ticket-1",
        role: "source",
        acceptedProof: accepted(frozen),
        at,
      })
      expect(committed.correctedDeliveryFailure ?? false).toBe(late)
      expect(await delivery()).toMatchObject({
        status: "succeeded",
        ...(late ? { terminalCode: "timeout", lastError: "deadline expired" } : {}),
      })
      // Said once: a repeated commit corrects nothing any more.
      const again = await commitThreadHandoff({
        ticketId: "ticket-1",
        role: "source",
        acceptedProof: accepted(frozen),
        at,
      })
      expect(again.correctedDeliveryFailure).toBeUndefined()
    })

    it("keeps the delivery open when the proof does not hold", async () => {
      const frozen = await offered()
      await expect(
        commitThreadHandoff({
          ticketId: "ticket-1",
          role: "source",
          acceptedProof: { ...accepted(frozen), sequenceDigest: "another" },
        })
      ).rejects.toThrow("thread_handoff_accepted_proof_invalid")
      expect(await delivery()).toMatchObject({ status: "pending" })
    })
  })

  it("remembers a refusal on the target, so the same offer cannot be accepted later (H03)", async () => {
    const incoming = ticket({
      role: "target",
      preflight: { ok: true, blockers: [], achievableFidelity: "contextual", checkedAt: 1 },
    })
    await expect(declineThreadHandoff(incoming, 300)).resolves.toMatchObject({ state: "aborted" })
    await expect(declineThreadHandoff(incoming, 400)).resolves.toMatchObject({ updatedAt: 300 })
    const importSession = jest.fn()
    await expect(
      acceptThreadHandoff({ ticket: incoming, envelope }, { now: 500, importSession })
    ).rejects.toThrow("cannot transition thread handoff from aborted")
    expect(importSession).not.toHaveBeenCalled()
    await expect(declineThreadHandoff(ticket(), 300)).rejects.toThrow("requires target role")
  })
})
