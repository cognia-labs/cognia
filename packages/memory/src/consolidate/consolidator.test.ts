import type { Memory } from "../types/memory"
import type { MemoryCandidate } from "../extract/extractor"
import {
  CONSOLIDATE_DECIDE_SYSTEM_PROMPT,
  checkConsolidationTarget,
  consolidate,
  consolidationAuditAction,
  consolidationCorroboratedId,
  consolidationOpMemoryId,
  sameMemoryNamespace,
  type ConsolidateDeps,
  type ConsolidationOp,
} from "./consolidator"

let seq = 0
function existing(text: string, over: Partial<Memory> = {}): Memory {
  seq += 1
  const now = 1_700_000_000_000
  return {
    id: over.id ?? `e${seq}`,
    scope: "global",
    type: "semantic",
    text,
    tags: [],
    importance: 5,
    createdAt: now,
    updatedAt: now,
    lastAccessedAt: now,
    accessCount: 0,
    version: 1,
    status: "active",
    pinned: false,
    provenance: "user",
    ...over,
  }
}

function cand(text: string, over: Partial<MemoryCandidate> = {}): MemoryCandidate {
  return { type: "semantic", text, importance: 6, ...over }
}

function makeDeps(over: Partial<ConsolidateDeps> = {}): ConsolidateDeps & {
  persisted: Memory[]
  persistInputs: Parameters<ConsolidateDeps["persist"]>[0][]
  updates: { id: string; text: string }[]
  invalidations: { id: string; supersededById?: string }[]
  conflicts: { targetId: string; conflictId: string }[]
} {
  const persisted: Memory[] = []
  const persistInputs: Parameters<ConsolidateDeps["persist"]>[0][] = []
  const updates: { id: string; text: string }[] = []
  const invalidations: { id: string; supersededById?: string }[] = []
  const conflicts: { targetId: string; conflictId: string }[] = []
  let n = 0
  return {
    persisted,
    persistInputs,
    updates,
    invalidations,
    conflicts,
    client: { complete: jest.fn(async () => "{}") },
    findSimilar: async () => [],
    persist: async (input) => {
      persistInputs.push(input)
      n += 1
      const row = existing(input.text, {
        id: `new${n}`,
        type: input.type,
        importance: input.importance,
        scope: input.scope,
        characterId: input.characterId,
        reviewStatus: input.reviewStatus,
        conflictWithIds: input.conflictWithIds,
      })
      persisted.push(row)
      return row
    },
    update: async (id, text) => {
      updates.push({ id, text })
      return { ok: true }
    },
    invalidate: async (id, replacement) => {
      invalidations.push({ id, supersededById: replacement.id })
      return { ok: true }
    },
    markConflict: async (targetId, conflictId) => {
      conflicts.push({ targetId, conflictId })
      return { ok: true }
    },
    ...over,
  }
}

const baseInput = { scope: "global" as const, provenance: "user" as const }

describe("checkConsolidationTarget", () => {
  const snapshot = existing("fact", {
    scope: "workspace",
    projectId: "p1",
    characterId: "c1",
    agentId: "a1",
    branch: "main",
    pathPattern: "src",
  })

  it.each(["scope", "projectId", "characterId", "agentId", "branch", "pathPattern"] as const)(
    "rejects a changed %s even for owner callers without permissions",
    (field) => {
      const current = { ...snapshot, [field]: field === "scope" ? "global" : "changed" }
      expect(checkConsolidationTarget(current, { expected: snapshot }, "update")).toEqual({
        ok: false,
        reason: "target_moved",
      })
    }
  )

  it("refuses a target reworded since it was judged", () => {
    const guard = { expected: snapshot, judged: { version: snapshot.version, text: snapshot.text } }
    expect(checkConsolidationTarget({ ...snapshot }, guard, "update")).toEqual({ ok: true })
    for (const change of [{ version: snapshot.version + 1 }, { text: "reworded" }]) {
      expect(checkConsolidationTarget({ ...snapshot, ...change }, guard, "forget")).toEqual({
        ok: false,
        reason: "target_changed",
      })
    }
  })

  it.each([undefined, existing("inactive", { status: "invalidated" })])(
    "refuses a missing or inactive target",
    (current) => {
      expect(checkConsolidationTarget(current, { expected: snapshot }, "forget")).toEqual({
        ok: false,
        reason: "target_unavailable",
      })
    }
  )

  it.each(["update", "forget"] as const)("rechecks the current %s policy", (operation) => {
    const scopeAllowed = jest.fn(() => false)
    expect(
      checkConsolidationTarget(
        snapshot,
        {
          expected: snapshot,
          permissions: { canUpdate: true, canForget: true, scopeAllowed },
        },
        operation
      )
    ).toEqual({ ok: false, reason: operation === "update" ? "update_denied" : "forget_denied" })
    expect(scopeAllowed).toHaveBeenCalledWith(operation, "workspace")
    expect(checkConsolidationTarget(snapshot, { expected: snapshot }, operation)).toEqual({
      ok: true,
    })
  })
})

describe("sameMemoryNamespace", () => {
  it("prevents consolidation across workspaces, agents, branches, and paths", () => {
    const memory = existing("fact", {
      scope: "agent",
      projectId: "project-a",
      agentId: "agent-a",
      branch: "main",
      pathPattern: "src/memory",
    })
    expect(
      sameMemoryNamespace(memory, {
        scope: "agent",
        projectId: "project-a",
        agentId: "agent-a",
        branch: "main",
        pathPattern: "src/memory",
      })
    ).toBe(true)
    expect(
      sameMemoryNamespace(memory, {
        scope: "agent",
        projectId: "project-b",
        agentId: "agent-a",
        branch: "main",
        pathPattern: "src/memory",
      })
    ).toBe(false)
    expect(
      sameMemoryNamespace(memory, {
        scope: "agent",
        projectId: "project-a",
        agentId: "agent-b",
        branch: "main",
        pathPattern: "src/memory",
      })
    ).toBe(false)
  })
})

describe("consolidate", () => {
  it("ADDs directly (no LLM) when there are no similar memories", async () => {
    const deps = makeDeps()
    const res = await consolidate({ ...baseInput, candidates: [cand("I use pnpm")] }, deps)
    expect(res.applied[0].op).toBe("ADD")
    expect(deps.persisted).toHaveLength(1)
    expect(deps.client.complete).not.toHaveBeenCalled()
  })

  it("UPDATEs an existing memory with merged text", async () => {
    const target = existing("The user uses pnpm", { id: "t1" })
    const deps = makeDeps({
      findSimilar: async () => [target],
      client: {
        complete: jest.fn(async () =>
          JSON.stringify({ op: "UPDATE", targetId: "t1", mergedText: "The user uses pnpm v9" })
        ),
      },
    })
    const res = await consolidate({ ...baseInput, candidates: [cand("pnpm v9")] }, deps)
    expect(res.applied).toMatchObject([{ op: "UPDATE", targetId: "t1" }])
    expect(deps.updates).toEqual([{ id: "t1", text: "The user uses pnpm v9" }])
  })

  it("passes a target guard without project claim fields for personal memories", async () => {
    const update = jest.fn(async () => ({ ok: true as const }))
    const deps = makeDeps({
      update,
      findSimilar: async () => [existing("Uses pnpm", { id: "t1" })],
      client: { complete: async () => JSON.stringify({ op: "UPDATE", targetId: "t1" }) },
    })
    const result = await consolidate({ ...baseInput, candidates: [cand("Uses pnpm v9")] }, deps)
    expect(update).toHaveBeenCalledWith(
      "t1",
      "Uses pnpm v9",
      {
        expected: expect.objectContaining({ id: "t1", scope: "global" }),
        judged: { version: 1, text: expect.any(String) },
        permissions: undefined,
      },
      expect.not.objectContaining({ projectClaim: expect.anything() })
    )
    expect(result.applied).toMatchObject([{ op: "UPDATE", targetId: "t1" }])
  })

  it("DELETE soft-invalidates the contradicted memory and adds the new fact", async () => {
    const target = existing("The user uses npm", { id: "t1" })
    const deps = makeDeps({
      findSimilar: async () => [target],
      client: { complete: jest.fn(async () => JSON.stringify({ op: "DELETE", targetId: "t1" })) },
    })
    const res = await consolidate(
      { ...baseInput, candidates: [cand("The user now uses pnpm")] },
      deps
    )
    expect(res.applied.find((a) => a.op === "DELETE")).toEqual({ op: "DELETE", targetId: "t1" })
    expect(deps.persisted).toHaveLength(1)
    // invalidation links the new memory as superseder (no hard delete)
    expect(deps.invalidations).toEqual([{ id: "t1", supersededById: deps.persisted[0].id }])
  })

  it("CONFLICT retains the candidate for review without invalidating the existing fact", async () => {
    const target = existing("The user prefers npm", { id: "t1" })
    const deps = makeDeps({
      findSimilar: async () => [target],
      client: {
        complete: jest.fn(async () => JSON.stringify({ op: "CONFLICT", targetId: "t1" })),
      },
    })

    const result = await consolidate(
      { ...baseInput, candidates: [cand("The user prefers pnpm")] },
      deps
    )

    expect(result.applied).toEqual([expect.objectContaining({ op: "CONFLICT", targetId: "t1" })])
    expect(deps.persisted[0]).toMatchObject({
      reviewStatus: "conflict",
      conflictWithIds: ["t1"],
    })
    expect(deps.invalidations).toEqual([])
    expect(deps.conflicts).toEqual([{ targetId: "t1", conflictId: deps.persisted[0].id }])
  })

  it("NOOP leaves everything untouched", async () => {
    const deps = makeDeps({
      findSimilar: async () => [existing("The user uses pnpm", { id: "t1" })],
      client: { complete: jest.fn(async () => JSON.stringify({ op: "NOOP" })) },
    })
    const res = await consolidate({ ...baseInput, candidates: [cand("uses pnpm")] }, deps)
    expect(res.applied).toEqual([{ op: "NOOP" }])
    expect(deps.persisted).toHaveLength(0)
    expect(deps.updates).toHaveLength(0)
    expect(deps.invalidations).toHaveLength(0)
  })

  it("withholds unsafe existing rows from the consolidation LLM", async () => {
    const complete = jest.fn(async () => JSON.stringify({ op: "NOOP" }))
    const deps = makeDeps({
      findSimilar: async () => [existing("Contact alice@example.com", { id: "unsafe" })],
      client: { complete },
    })
    const result = await consolidate(
      { ...baseInput, candidates: [cand("The user uses pnpm")] },
      deps
    )
    expect(complete).not.toHaveBeenCalled()
    expect(result.applied[0].op).toBe("ADD")
  })

  it("does not persist an unsafe candidate or send it to the LLM", async () => {
    const complete = jest.fn(async () => JSON.stringify({ op: "ADD" }))
    const deps = makeDeps({
      findSimilar: async () => [existing("A similar fact")],
      client: { complete },
    })
    const result = await consolidate(
      { ...baseInput, candidates: [cand("Email bob@example.com")] },
      deps
    )
    expect(result.applied).toEqual([])
    expect(deps.persisted).toEqual([])
    expect(complete).not.toHaveBeenCalled()
  })

  it("rejects PII introduced by a consolidation merge", async () => {
    const deps = makeDeps({
      findSimilar: async () => [existing("The user uses pnpm", { id: "t1" })],
      client: {
        complete: jest.fn(async () =>
          JSON.stringify({
            op: "UPDATE",
            targetId: "t1",
            mergedText: "The user uses pnpm; email bob@example.com",
          })
        ),
      },
    })
    await consolidate({ ...baseInput, candidates: [cand("The user uses pnpm v9")] }, deps)
    expect(deps.updates).toEqual([{ id: "t1", text: "The user uses pnpm v9" }])
  })

  it("falls back to ADD when the decision JSON is unparseable", async () => {
    const deps = makeDeps({
      findSimilar: async () => [existing("similar", { id: "t1" })],
      client: { complete: jest.fn(async () => "garbage not json") },
    })
    const res = await consolidate({ ...baseInput, candidates: [cand("new fact")] }, deps)
    expect(res.applied[0].op).toBe("ADD")
  })

  it("keeps the new fact (ADD) when UPDATE/DELETE names an unknown targetId", async () => {
    // Regression: a hallucinated id used to fall through to NOOP, silently
    // discarding a genuinely new memory. The safe default is to ADD.
    const deps = makeDeps({
      findSimilar: async () => [existing("x", { id: "t1" })],
      client: {
        complete: jest.fn(async () => JSON.stringify({ op: "UPDATE", targetId: "ghost" })),
      },
    })
    const res = await consolidate({ ...baseInput, candidates: [cand("y")] }, deps)
    expect(res.applied[0].op).toBe("ADD")
    expect(deps.persisted).toHaveLength(1)
    expect(deps.updates).toHaveLength(0)
  })

  it("keeps the new fact (ADD) when DELETE names an unknown targetId", async () => {
    const deps = makeDeps({
      findSimilar: async () => [existing("x", { id: "t1" })],
      client: {
        complete: jest.fn(async () => JSON.stringify({ op: "DELETE", targetId: "ghost" })),
      },
    })
    const res = await consolidate({ ...baseInput, candidates: [cand("z")] }, deps)
    expect(res.applied[0].op).toBe("ADD")
    expect(deps.persisted).toHaveLength(1)
    expect(deps.invalidations).toHaveLength(0)
  })

  it("passes character scope + characterId through to persist", async () => {
    const deps = makeDeps()
    await consolidate(
      { scope: "character", characterId: "charA", provenance: "user", candidates: [cand("x")] },
      deps
    )
    expect(deps.persistInputs[0].scope).toBe("character")
    expect(deps.persistInputs[0].characterId).toBe("charA")
    expect(deps.persistInputs[0].provenance).toBe("user")
  })

  it("drops characterId for global-scope persists", async () => {
    const deps = makeDeps()
    await consolidate(
      { scope: "global", characterId: "charA", provenance: "user", candidates: [cand("x")] },
      deps
    )
    expect(deps.persistInputs[0].scope).toBe("global")
    expect(deps.persistInputs[0].characterId).toBeUndefined()
  })

  it("skips blank candidates", async () => {
    const deps = makeDeps()
    const res = await consolidate({ ...baseInput, candidates: [cand("   ")] }, deps)
    expect(res.applied).toHaveLength(0)
    expect(deps.persisted).toHaveLength(0)
  })

  it("rejects when the similarity lookup fails, instead of adding an unchecked fact", async () => {
    const persist = jest.fn()
    const deps = makeDeps({
      findSimilar: async () => {
        throw new Error("database closed")
      },
      persist,
    })
    await expect(consolidate({ ...baseInput, candidates: [cand("fact")] }, deps)).rejects.toThrow(
      "database closed"
    )
    expect(persist).not.toHaveBeenCalled()
  })

  describe("a target the user rewords while the judge is thinking", () => {
    const judgedRow = existing("Uses npm", { id: "t1" })
    const corrected = { ...judgedRow, text: "Uses pnpm, never npm", version: 2 }

    it("throws the verdict away and judges the new wording", async () => {
      const complete = jest
        .fn()
        .mockResolvedValueOnce('{"op":"UPDATE","targetId":"t1","mergedText":"Uses npm 11"}')
        .mockResolvedValueOnce('{"op":"NOOP","targetId":"t1"}')
      const update = jest.fn()
      const deps = makeDeps({
        client: { complete },
        findSimilar: jest
          .fn()
          .mockResolvedValueOnce([judgedRow])
          .mockResolvedValueOnce([corrected]),
        readTarget: async () => corrected,
        update,
      })
      const { applied } = await consolidate(
        { ...baseInput, candidates: [cand("Uses npm 11")] },
        deps
      )
      expect(applied).toMatchObject([{ op: "NOOP", targetId: "t1" }])
      expect(update).not.toHaveBeenCalled()
      expect(complete.mock.calls[1][0]).toContain("Uses pnpm, never npm")
    })

    it("judges again when the change is only caught inside the write", async () => {
      const update = jest
        .fn()
        .mockResolvedValueOnce({ ok: false, reason: "target_changed" })
        .mockResolvedValueOnce({ ok: true })
      const deps = makeDeps({
        client: {
          complete: async () => '{"op":"UPDATE","targetId":"t1","mergedText":"merged"}',
        },
        findSimilar: jest
          .fn()
          .mockResolvedValueOnce([judgedRow])
          .mockResolvedValueOnce([corrected]),
        update,
      })
      const { applied } = await consolidate({ ...baseInput, candidates: [cand("fact")] }, deps)
      expect(applied).toMatchObject([{ op: "UPDATE", targetId: "t1" }])
      expect(update.mock.calls.map(([, , guard]) => guard.judged)).toEqual([
        { version: 1, text: "Uses npm" },
        { version: 2, text: "Uses pnpm, never npm" },
      ])
    })

    it.each(["UPDATE", "DELETE", "CONFLICT"])(
      "sends %s to review when the target keeps changing",
      async (op) => {
        const refused = async () => ({ ok: false as const, reason: "target_changed" as const })
        const complete = jest.fn(async () => JSON.stringify({ op, targetId: "t1" }))
        const deps = makeDeps({
          client: { complete },
          findSimilar: async () => [judgedRow],
          readTarget: async () => ({ ...corrected, version: 9 }),
          update: refused,
          invalidate: refused,
          markConflict: refused,
        })
        const { applied } = await consolidate({ ...baseInput, candidates: [cand("fact")] }, deps)
        expect(complete).toHaveBeenCalledTimes(2)
        expect(applied).toMatchObject([
          { op: "CONFLICT", targetId: "t1", reason: "target_changed" },
        ])
      }
    )
  })
})

describe("failureMode", () => {
  const neighbour = () => [existing("Prefers pnpm")]

  it("defaults to ADD, keeping personal-memory behavior bit-for-bit", async () => {
    // No `failureMode` at any existing call site, so none of them change.
    const deps = makeDeps({
      findSimilar: async () => neighbour(),
      client: {
        complete: jest.fn(async () => {
          throw new Error("judge down")
        }),
      },
    })
    const { applied } = await consolidate(
      { candidates: [cand("Uses turbo")], scope: "global", provenance: "user" },
      deps
    )
    expect(applied).toEqual([
      expect.objectContaining({
        op: "ADD",
        candidate: expect.objectContaining({ text: "Uses turbo" }),
      }),
    ])
    expect(deps.persistInputs[0]?.trustState).toBeUndefined()
  })

  it("quarantines instead of adding when the judge call fails", async () => {
    const deps = makeDeps({
      findSimilar: async () => neighbour(),
      client: {
        complete: jest.fn(async () => {
          throw new Error("judge down")
        }),
      },
    })
    const { applied } = await consolidate(
      {
        candidates: [cand("Uses turbo")],
        scope: "global",
        provenance: "user",
        failureMode: "quarantine",
      },
      deps
    )
    expect(applied).toEqual([
      expect.objectContaining({ op: "QUARANTINE", reason: "judge_unavailable" }),
    ])
    // Persisted, not dropped: the row stays reviewable in the console while
    // `isMemoryEligibleForRetrieval` keeps it out of every prompt.
    expect(deps.persisted).toHaveLength(1)
    expect(deps.persistInputs[0]).toMatchObject({
      trustState: "quarantined",
      reviewStatus: "unreviewed",
    })
  })

  it("quarantines when the judge returns unparsable JSON", async () => {
    const deps = makeDeps({
      findSimilar: async () => neighbour(),
      client: { complete: jest.fn(async () => "not json at all") },
    })
    const { applied } = await consolidate(
      {
        candidates: [cand("Uses turbo")],
        scope: "global",
        provenance: "user",
        failureMode: "quarantine",
      },
      deps
    )
    expect(applied[0]).toMatchObject({ op: "QUARANTINE", reason: "judge_unavailable" })
  })

  it("quarantines when the judge names a target id that does not exist", async () => {
    const deps = makeDeps({
      findSimilar: async () => neighbour(),
      client: {
        complete: jest.fn(async () => JSON.stringify({ op: "UPDATE", targetId: "ghost" })),
      },
    })
    const { applied } = await consolidate(
      {
        candidates: [cand("Uses turbo")],
        scope: "global",
        provenance: "user",
        failureMode: "quarantine",
      },
      deps
    )
    expect(applied[0]).toMatchObject({ op: "QUARANTINE", reason: "unresolvable_target" })
    expect(deps.updates).toEqual([])
  })

  it("quarantines an unrecognised operation name", async () => {
    const deps = makeDeps({
      findSimilar: async () => neighbour(),
      client: { complete: jest.fn(async () => JSON.stringify({ op: "MERGE_EVERYTHING" })) },
    })
    const { applied } = await consolidate(
      {
        candidates: [cand("Uses turbo")],
        scope: "global",
        provenance: "user",
        failureMode: "quarantine",
      },
      deps
    )
    expect(applied[0]).toMatchObject({ op: "QUARANTINE", reason: "unresolvable_target" })
  })

  it("does NOT quarantine the unambiguous no-neighbour ADD", async () => {
    // Nothing to judge against is not a judge failure — it is a clean insert,
    // and quarantining it would bury every genuinely new fact.
    const deps = makeDeps({ findSimilar: async () => [] })
    const { applied } = await consolidate(
      {
        candidates: [cand("Uses turbo")],
        scope: "global",
        provenance: "user",
        failureMode: "quarantine",
      },
      deps
    )
    expect(applied[0]).toMatchObject({ op: "ADD" })
    expect(deps.client.complete).not.toHaveBeenCalled()
    expect(deps.persistInputs[0]?.trustState).toBeUndefined()
  })

  it("still honours a decidable judgement under quarantine mode", async () => {
    const deps = makeDeps({
      findSimilar: async () => [existing("Prefers pnpm", { id: "keep" })],
      client: { complete: jest.fn(async () => JSON.stringify({ op: "NOOP" })) },
    })
    const { applied } = await consolidate(
      {
        candidates: [cand("Prefers pnpm")],
        scope: "global",
        provenance: "user",
        failureMode: "quarantine",
      },
      deps
    )
    expect(applied).toEqual([{ op: "NOOP" }])
    expect(deps.persisted).toEqual([])
  })
})

describe("project claim attributes", () => {
  const claim = {
    projectMemoryKind: "constraint" as const,
    observedAt: 1_600_000_000_000,
    observedAtMessageId: "m2",
    confidence: 0.8,
    scopeRationale: "only in this repo",
    extractor: { provider: "anthropic", model: "haiku", promptVersion: "project-v1" },
    evidenceHash: "abc_3",
    sourceRevision: "7",
    evidence: [{ kind: "message" as const, sourceId: "m2" }],
  }

  it("carries updated claim provenance to persistence and the evidence recorder", async () => {
    const candidate = { ...cand("Rust is pinned to 1.77.2"), projectClaim: claim }
    const update = jest.fn(async () => ({ ok: true as const }))
    const deps = makeDeps({
      update,
      findSimilar: async () => [existing("Rust is pinned", { id: "t1" })],
      client: {
        complete: async () =>
          JSON.stringify({ op: "UPDATE", targetId: "t1", mergedText: "Build pins Rust 1.77.2" }),
      },
    })
    const result = await consolidate(
      { candidates: [candidate], scope: "workspace", projectId: "p1", provenance: "user" },
      deps
    )
    expect(update).toHaveBeenCalledWith(
      "t1",
      "Build pins Rust 1.77.2",
      {
        expected: expect.objectContaining({ id: "t1", scope: "global" }),
        judged: { version: 1, text: "Rust is pinned" },
        permissions: undefined,
      },
      candidate
    )
    expect(result.applied).toEqual([{ op: "UPDATE", targetId: "t1", candidate }])
  })

  it("forwards the claim vocabulary onto the persisted row", async () => {
    const deps = makeDeps({ findSimilar: async () => [] })
    await consolidate(
      {
        candidates: [{ ...cand("Rust is pinned to 1.77.2"), projectClaim: claim }],
        scope: "workspace",
        projectId: "p1",
        provenance: "user",
      },
      deps
    )
    expect(deps.persistInputs[0]).toMatchObject({
      projectMemoryKind: "constraint",
      observedAt: 1_600_000_000_000,
      confidence: 0.8,
      scopeRationale: "only in this repo",
      extractor: { promptVersion: "project-v1" },
      evidenceHash: "abc_3",
      sourceRevision: "7",
    })
  })

  it("does not persist the caller's evidence bookkeeping as row columns", async () => {
    // Evidence rows can only be written once `persist` has produced an id, so
    // the refs ride on the candidate and are the CALLER's job — writing them
    // here would produce rows pointing at a memory that does not exist yet.
    const deps = makeDeps({ findSimilar: async () => [] })
    await consolidate(
      {
        candidates: [{ ...cand("x"), projectClaim: claim }],
        scope: "workspace",
        projectId: "p1",
        provenance: "user",
      },
      deps
    )
    expect(deps.persistInputs[0]).not.toHaveProperty("evidence")
    expect(deps.persistInputs[0]).not.toHaveProperty("observedAtMessageId")
  })

  it("leaves a personal candidate's row untouched", async () => {
    // The partition contract is "absent means personal". A plain candidate must
    // not acquire a `projectMemoryKind` key at all, not even an undefined one —
    // that column is indexed and its presence is what splits the two corpora.
    const deps = makeDeps({ findSimilar: async () => [] })
    await consolidate(
      { candidates: [cand("I prefer dark mode")], scope: "global", provenance: "user" },
      deps
    )
    expect(deps.persistInputs[0]).not.toHaveProperty("projectMemoryKind")
  })

  it("carries the claim through a quarantine, so the caller can still bind evidence", async () => {
    const deps = makeDeps({
      findSimilar: async () => [existing("Rust is pinned")],
      client: {
        complete: async () => {
          throw new Error("judge down")
        },
      },
    })
    const { applied } = await consolidate(
      {
        candidates: [{ ...cand("Rust is pinned to 1.77.2"), projectClaim: claim }],
        scope: "workspace",
        projectId: "p1",
        provenance: "user",
        failureMode: "quarantine",
      },
      deps
    )
    expect(applied[0]!.op).toBe("QUARANTINE")
    expect(
      applied[0]!.op === "QUARANTINE" ? applied[0]!.candidate.projectClaim?.evidence : undefined
    ).toEqual([{ kind: "message", sourceId: "m2" }])
  })
})

describe("consolidation op projections", () => {
  const memory = existing("x", { id: "m1" })
  const candidate = cand("x")

  it.each<[ConsolidationOp, string | undefined]>([
    [{ op: "ADD", memory, candidate }, "m1"],
    [{ op: "CONFLICT", memory, targetId: "t1", candidate }, "m1"],
    [{ op: "QUARANTINE", memory, candidate, reason: "judge_unavailable" }, "m1"],
    [{ op: "UPDATE", targetId: "t1" }, "t1"],
    [{ op: "DELETE", targetId: "t1" }, undefined],
    [{ op: "NOOP" }, undefined],
  ])("maps %p to memory id %p", (op, expected) => {
    expect(consolidationOpMemoryId(op)).toBe(expected)
  })

  it.each<[ConsolidationOp, string | undefined]>([
    [{ op: "ADD", memory, candidate }, "created"],
    // A quarantined row was CREATED, not revised — the old copy-pasted ternary
    // fell through to "revised" for any arm it did not name.
    [{ op: "QUARANTINE", memory, candidate, reason: "judge_unavailable" }, "created"],
    [{ op: "CONFLICT", memory, targetId: "t1", candidate }, "conflict"],
    [{ op: "UPDATE", targetId: "t1" }, "revised"],
    [{ op: "DELETE", targetId: "t1" }, undefined],
    [{ op: "NOOP" }, undefined],
  ])("maps %p to audit action %p", (op, expected) => {
    expect(consolidationAuditAction(op)).toBe(expected)
  })
})

describe("NOOP corroboration", () => {
  it("carries a valid targetId on NOOP without mutating anything", async () => {
    const deps = makeDeps({
      findSimilar: async () => [existing("The user uses pnpm", { id: "t1" })],
      client: { complete: jest.fn(async () => JSON.stringify({ op: "NOOP", targetId: "t1" })) },
    })
    const res = await consolidate({ ...baseInput, candidates: [cand("uses pnpm")] }, deps)
    // The restated candidate comes along: its sources are the new evidence.
    expect(res.applied).toMatchObject([
      { op: "NOOP", targetId: "t1", candidate: { text: expect.any(String) } },
    ])
    expect(deps.persisted).toHaveLength(0)
    expect(deps.updates).toHaveLength(0)
    expect(deps.invalidations).toHaveLength(0)
    expect(deps.conflicts).toHaveLength(0)
  })

  it("drops a hallucinated targetId on NOOP rather than failing closed", async () => {
    const deps = makeDeps({
      findSimilar: async () => [existing("The user uses pnpm", { id: "t1" })],
      client: {
        complete: jest.fn(async () => JSON.stringify({ op: "NOOP", targetId: "ghost" })),
      },
    })
    const res = await consolidate(
      { ...baseInput, candidates: [cand("uses pnpm")], failureMode: "quarantine" },
      deps
    )
    expect(res.applied).toEqual([{ op: "NOOP" }])
    expect(deps.persisted).toHaveLength(0)
  })

  it("drops a non-string targetId on NOOP", async () => {
    const deps = makeDeps({
      findSimilar: async () => [existing("The user uses pnpm", { id: "t1" })],
      client: { complete: jest.fn(async () => JSON.stringify({ op: "noop", targetId: 1 })) },
    })
    const res = await consolidate({ ...baseInput, candidates: [cand("uses pnpm")] }, deps)
    expect(res.applied).toEqual([{ op: "NOOP" }])
  })

  it("treats a missing op as NOOP and keeps a valid target", async () => {
    const deps = makeDeps({
      findSimilar: async () => [existing("The user uses pnpm", { id: "t1" })],
      client: { complete: jest.fn(async () => JSON.stringify({ targetId: "t1" })) },
    })
    const res = await consolidate({ ...baseInput, candidates: [cand("uses pnpm")] }, deps)
    expect(res.applied).toMatchObject([{ op: "NOOP", targetId: "t1" }])
  })

  it("asks the judge for the capturing memory's id on NOOP", async () => {
    const complete = jest.fn(async (_prompt: string) => JSON.stringify({ op: "NOOP" }))
    const deps = makeDeps({
      findSimilar: async () => [existing("The user uses pnpm", { id: "t1" })],
      client: { complete },
    })
    await consolidate({ ...baseInput, candidates: [cand("uses pnpm")] }, deps)
    const prompt = complete.mock.calls[0][0]
    expect(prompt).toContain(
      "NOOP: the candidate is already fully captured (give the id of the memory that"
    )
    expect(prompt).toContain("captures it)")
  })

  it.each<[ConsolidationOp, string | undefined]>([
    [{ op: "NOOP", targetId: "t1" }, "t1"],
    [{ op: "NOOP" }, undefined],
    [{ op: "UPDATE", targetId: "t1" }, undefined],
    [{ op: "DELETE", targetId: "t1" }, undefined],
  ])("consolidationCorroboratedId(%p) → %p", (op, expected) => {
    expect(consolidationCorroboratedId(op)).toBe(expected)
  })

  it("keeps NOOP out of the governance/audit projections even with a target", () => {
    const op: ConsolidationOp = { op: "NOOP", targetId: "t1" }
    expect(consolidationOpMemoryId(op)).toBeUndefined()
    expect(consolidationAuditAction(op)).toBeUndefined()
  })
})

describe("consolidate judge system prompt", () => {
  it("sends the shipped prompt by default and a host-supplied one when given", async () => {
    const complete = jest.fn(async () => JSON.stringify({ op: "NOOP" }))
    const similar = async () => [existing("The user uses pnpm", { id: "t1" })]
    await consolidate(
      { ...baseInput, candidates: [cand("uses pnpm")] },
      makeDeps({ findSimilar: similar, client: { complete } })
    )
    await consolidate(
      { ...baseInput, candidates: [cand("uses pnpm")] },
      makeDeps({
        findSimilar: similar,
        client: { complete },
        decideSystemPrompt: "Custom judge. STRICT JSON.",
      })
    )
    expect(complete.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      expect.objectContaining({ system: CONSOLIDATE_DECIDE_SYSTEM_PROMPT }),
      expect.objectContaining({ system: "Custom judge. STRICT JSON." }),
    ])
  })
})

describe("consolidation operation ceiling", () => {
  it.each(["UPDATE", "DELETE"] as const)(
    "keeps the target unchanged when %s is denied",
    async (op) => {
      const target = existing("trusted fact", { id: "target", scope: "workspace" })
      const deps = makeDeps({
        findSimilar: async () => [target],
        client: {
          complete: async () => JSON.stringify({ op, targetId: target.id, mergedText: "rewrite" }),
        },
      })
      const { applied } = await consolidate(
        {
          ...baseInput,
          candidates: [cand("candidate")],
          permissions: { canUpdate: false, canForget: false, scopeAllowed: () => true },
        },
        deps
      )
      expect(deps.updates).toEqual([])
      expect(deps.invalidations).toEqual([])
      expect(deps.conflicts).toEqual([])
      expect(deps.persistInputs).toEqual([
        expect.objectContaining({
          text: "candidate",
          reviewStatus: "conflict",
          conflictWithIds: ["target"],
        }),
      ])
      expect(applied).toEqual([
        expect.objectContaining({
          op: "CONFLICT",
          targetId: "target",
          reason: op === "UPDATE" ? "update_denied" : "forget_denied",
        }),
      ])
      expect(consolidationOpMemoryId(applied[0])).toBe("new1")
      expect(consolidationAuditAction(applied[0])).toBe("conflict")
    }
  )

  it.each(["UPDATE", "DELETE"] as const)("checks %s against the target scope", async (op) => {
    const target = existing("fact", { id: "target", scope: "workspace" })
    const scopeAllowed = jest.fn((_operation, scope) => scope === "global")
    const deps = makeDeps({
      findSimilar: async () => [target],
      client: { complete: async () => JSON.stringify({ op, targetId: target.id }) },
    })
    const { applied } = await consolidate(
      {
        ...baseInput,
        candidates: [cand("candidate")],
        permissions: { canUpdate: true, canForget: true, scopeAllowed },
      },
      deps
    )
    expect(scopeAllowed).toHaveBeenCalledWith(op === "UPDATE" ? "update" : "forget", "workspace")
    expect(applied[0]).toMatchObject({ op: "CONFLICT" })
    expect(deps.updates).toEqual([])
    expect(deps.invalidations).toEqual([])
  })

  it("does not mark the target of CONFLICT when update is denied", async () => {
    const deps = makeDeps({
      findSimilar: async () => [existing("fact", { id: "target" })],
      client: { complete: async () => '{"op":"CONFLICT","targetId":"target"}' },
    })
    const { applied } = await consolidate(
      {
        ...baseInput,
        candidates: [cand("candidate")],
        permissions: { canUpdate: false, canForget: true, scopeAllowed: () => true },
      },
      deps
    )
    expect(applied[0]).toMatchObject({ op: "CONFLICT", reason: "update_denied" })
    expect(deps.conflicts).toEqual([])
    expect(deps.persistInputs[0]).toMatchObject({ reviewStatus: "conflict" })
  })
})

it.each(["UPDATE", "DELETE"] as const)("applies an explicitly authorized %s", async (op) => {
  const deps = makeDeps({
    findSimilar: async () => [existing("fact", { id: "target" })],
    client: {
      complete: async () => JSON.stringify({ op, targetId: "target", mergedText: "new fact" }),
    },
  })
  const { applied } = await consolidate(
    {
      ...baseInput,
      candidates: [cand("candidate")],
      permissions: {
        canUpdate: op === "UPDATE",
        canForget: op === "DELETE",
        scopeAllowed: () => true,
      },
    },
    deps
  )
  expect(applied[0]).toMatchObject({ op, targetId: "target" })
  expect(deps.updates).toHaveLength(op === "UPDATE" ? 1 : 0)
  expect(deps.invalidations).toHaveLength(op === "DELETE" ? 1 : 0)
})

it("reports the downgrade even if the content-free audit fails", async () => {
  const auditDowngrade = jest.fn(async () => {
    throw new Error("audit unavailable")
  })
  const deps = makeDeps({
    auditDowngrade,
    findSimilar: async () => [existing("fact", { id: "target" })],
    client: { complete: async () => '{"op":"UPDATE","targetId":"target"}' },
  })
  const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
  try {
    const { applied } = await consolidate(
      {
        ...baseInput,
        candidates: [cand("candidate")],
        permissions: { canUpdate: false, canForget: true, scopeAllowed: () => true },
      },
      deps
    )
    expect(applied[0]).toMatchObject({ op: "CONFLICT", reason: "update_denied" })
    expect(auditDowngrade).toHaveBeenCalledWith("new1", "target", "update_denied")
    expect(deps.persisted).toHaveLength(1)
    expect(deps.updates).toEqual([])
  } finally {
    warn.mockRestore()
  }
})

it("requires update permission, rather than forget permission, to mark a conflict target", async () => {
  const deps = makeDeps({
    findSimilar: async () => [existing("fact", { id: "target" })],
    client: { complete: async () => '{"op":"CONFLICT","targetId":"target"}' },
  })
  const { applied } = await consolidate(
    {
      ...baseInput,
      candidates: [cand("candidate")],
      permissions: { canUpdate: true, canForget: false, scopeAllowed: () => true },
    },
    deps
  )
  expect(applied[0]).not.toHaveProperty("reason")
  expect(deps.conflicts).toEqual([{ targetId: "target", conflictId: "new1" }])
})
