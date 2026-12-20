import {
  mergeProjectMemoryPolicyMetadata,
  readProjectMemoryPolicy,
  resolveAgentMemoryPolicy,
  scopeAllowedByAgentMemoryPolicy,
  consolidationPermissionsForAgent,
} from "./agent-policy"
import { DEFAULT_MEMORY_CONFIG } from "@cognia/plugin-contract/types/memory/memory"

const restrictive = {
  operations: { recall: false, create: true, update: false, forget: false },
  readableScopes: ["character" as const],
  writableScopes: ["agent" as const],
  autoLearn: false,
}

describe("resolveAgentMemoryPolicy", () => {
  it("allows authorized forgetting while learning and recall are disabled", () => {
    const policy = resolveAgentMemoryPolicy({
      config: { ...DEFAULT_MEMORY_CONFIG, enabled: false, temporary: true },
    })
    expect(policy.canForget).toBe(true)
    expect(policy.canRecall).toBe(false)
    expect(policy.canCreate).toBe(false)
  })
  it("keeps the application policy as an upper bound", () => {
    const resolved = resolveAgentMemoryPolicy({
      config: { ...DEFAULT_MEMORY_CONFIG, enabled: false },
      agentPolicy: restrictive,
      session: { memoryUse: true, memoryLearn: true },
    })
    expect(resolved.canRecall).toBe(false)
    expect(resolved.canCreate).toBe(false)
    expect(resolved.canUpdate).toBe(false)
    expect(resolved.canForget).toBe(false)
    expect(resolved.canAutoLearn).toBe(false)
  })

  it("never lets a session toggle override an Agent's hard operation deny", () => {
    const resolved = resolveAgentMemoryPolicy({
      config: DEFAULT_MEMORY_CONFIG,
      agentPolicy: restrictive,
      session: { memoryUse: true, memoryLearn: true },
    })
    // operations.recall=false and autoLearn=false are the Agent's contract —
    // a chat with memory switched on can only NARROW, never widen them.
    expect(resolved.canRecall).toBe(false)
    expect(resolved.recallReason).toBe("agent_policy")
    expect(resolved.canAutoLearn).toBe(false)
    expect(resolved.learnReason).toBe("agent_policy")
    expect(resolved.canUpdate).toBe(false)
  })

  it("lets an explicit session opt-in re-enable operations the Agent leaves open", () => {
    const resolved = resolveAgentMemoryPolicy({
      config: DEFAULT_MEMORY_CONFIG,
      agentPolicy: {
        operations: { recall: true, create: true, update: false, forget: false },
        readableScopes: ["character" as const],
        writableScopes: ["agent" as const],
        autoLearn: true,
      },
      session: { memoryUse: true, memoryLearn: true },
    })
    expect(resolved.canRecall).toBe(true)
    expect(resolved.canAutoLearn).toBe(true)
    expect(resolved.canUpdate).toBe(false)
  })

  it("treats global recall and learning toggles as session-overridable defaults", () => {
    const resolved = resolveAgentMemoryPolicy({
      config: { ...DEFAULT_MEMORY_CONFIG, useMemory: false, learnFromChats: false },
      session: { memoryUse: true, memoryLearn: true },
    })
    expect(resolved.canRecall).toBe(true)
    expect(resolved.canAutoLearn).toBe(true)
    expect(resolved.canLearnSession).toBe(true)
  })

  it("lets a session opt-out deny what every higher layer allowed", () => {
    const resolved = resolveAgentMemoryPolicy({
      config: { ...DEFAULT_MEMORY_CONFIG, learnFromChats: true },
      session: { memoryUse: false, memoryLearn: false },
    })
    expect(resolved.canRecall).toBe(false)
    expect(resolved.recallReason).toBe("disabled_for_chat")
    expect(resolved.canAutoLearn).toBe(false)
    expect(resolved.learnReason).toBe("disabled_for_chat")
  })

  it("separates CRUD permissions and scope allowlists", () => {
    const resolved = resolveAgentMemoryPolicy({
      config: DEFAULT_MEMORY_CONFIG,
      agentPolicy: restrictive,
    })
    expect(resolved).toMatchObject({
      canRecall: false,
      canCreate: true,
      canUpdate: false,
      canForget: false,
      canAutoLearn: false,
      readableScopes: ["character"],
      writableScopes: ["agent"],
    })
    expect(scopeAllowedByAgentMemoryPolicy(resolved, "recall", "character")).toBe(false)
    expect(scopeAllowedByAgentMemoryPolicy(resolved, "create", "global")).toBe(false)
    // A session opt-in cannot reopen a hard `recall: false` — the Agent deny
    // is the ceiling the session can only narrow.
    expect(
      scopeAllowedByAgentMemoryPolicy(
        resolveAgentMemoryPolicy({
          config: DEFAULT_MEMORY_CONFIG,
          agentPolicy: restrictive,
          session: { memoryUse: true },
        }),
        "recall",
        "character"
      )
    ).toBe(false)
  })

  it("defaults legacy Agents to all operations and scopes", () => {
    const resolved = resolveAgentMemoryPolicy({ config: DEFAULT_MEMORY_CONFIG })
    expect(resolved.canRecall).toBe(true)
    expect(resolved.canCreate).toBe(true)
    expect(resolved.canUpdate).toBe(true)
    expect(resolved.canForget).toBe(true)
    expect(resolved.canAutoLearn).toBe(false)
    expect(resolved.readableScopes).toEqual(["global", "workspace", "character", "agent"])
  })

  it("blocks automatic learning in temporary or untrusted external contexts", () => {
    expect(
      resolveAgentMemoryPolicy({
        config: { ...DEFAULT_MEMORY_CONFIG, learnFromChats: true },
        externalContext: ["web-search"],
      }).canAutoLearn
    ).toBe(false)
    expect(
      resolveAgentMemoryPolicy({
        config: { ...DEFAULT_MEMORY_CONFIG, learnFromChats: true, temporary: true },
      }).canAutoLearn
    ).toBe(false)
  })

  it("narrows readable and writable scopes to workspace when project isolation is project-only (G1)", () => {
    const metadata = mergeProjectMemoryPolicyMetadata(
      { customFlag: true },
      { isolationMode: "project-only" }
    )
    const projectPolicy = readProjectMemoryPolicy({ metadata })
    expect(projectPolicy).toEqual({ isolationMode: "project-only" })

    const resolved = resolveAgentMemoryPolicy({
      config: { ...DEFAULT_MEMORY_CONFIG, learnFromChats: true },
      projectPolicy,
    })
    expect(resolved.canRecall).toBe(true)
    expect(resolved.canAutoLearn).toBe(true)
    expect(resolved.readableScopes).toEqual(["workspace"])
    expect(resolved.writableScopes).toEqual(["workspace"])
    expect(scopeAllowedByAgentMemoryPolicy(resolved, "recall", "global")).toBe(false)
    expect(scopeAllowedByAgentMemoryPolicy(resolved, "create", "global")).toBe(false)
    expect(scopeAllowedByAgentMemoryPolicy(resolved, "create", "workspace")).toBe(true)

    const cleared = mergeProjectMemoryPolicyMetadata(metadata, { isolationMode: "inherit" })
    expect(cleared).toEqual({ customFlag: true })
    expect(readProjectMemoryPolicy({ metadata: cleared })).toEqual({ isolationMode: "inherit" })
  })
})

it("preserves operation and target-scope ceilings in consolidation permissions", () => {
  const policy = resolveAgentMemoryPolicy({
    config: DEFAULT_MEMORY_CONFIG,
    agentPolicy: restrictive,
  })
  const permissions = consolidationPermissionsForAgent(policy)
  expect(permissions.canUpdate).toBe(false)
  expect(permissions.canForget).toBe(false)
  expect(permissions.scopeAllowed("update", "agent")).toBe(false)
  const allowed = consolidationPermissionsForAgent({ ...policy, canUpdate: true, canForget: true })
  expect(allowed.scopeAllowed("update", "agent")).toBe(true)
  expect(allowed.scopeAllowed("forget", "global")).toBe(false)
})

describe("resolvePersistedAgentMemoryPolicy project-only isolation (A4, G1)", () => {
  it("pins isolatedProjectId and never lets an inherit workflow project weaken a project-only session", async () => {
    const { createDbTestFixture } = await import("@/lib/db/test-fixture")
    const { getDb } = await import("@/lib/db/schema")
    const { resolvePersistedAgentMemoryPolicy } = await import("./agent-policy")
    const fixture = createDbTestFixture({ seeded: false })
    await fixture.initialize()
    try {
      const db = getDb()
      await db.projects.bulkPut([
        {
          id: "p-isolated",
          name: "Isolated",
          metadata: mergeProjectMemoryPolicyMetadata({}, { isolationMode: "project-only" }),
        },
        { id: "p-inherit", name: "Inherit", metadata: {} },
        {
          id: "p-isolated-2",
          name: "Isolated 2",
          metadata: mergeProjectMemoryPolicyMetadata({}, { isolationMode: "project-only" }),
        },
      ] as never)
      await db.sessions.put({
        id: "s-isolated",
        title: "Isolated chat",
        projectId: "p-isolated",
        createdAt: 1,
        updatedAt: 1,
      } as never)

      const workflowOnly = await resolvePersistedAgentMemoryPolicy({
        config: DEFAULT_MEMORY_CONFIG,
        projectId: "p-isolated",
      })
      expect(workflowOnly.readableScopes).toEqual(["workspace"])
      expect(workflowOnly.writableScopes).toEqual(["workspace"])
      expect(workflowOnly.isolatedProjectId).toBe("p-isolated")

      const intersected = await resolvePersistedAgentMemoryPolicy({
        config: DEFAULT_MEMORY_CONFIG,
        sessionId: "s-isolated",
        projectId: "p-inherit",
      })
      expect(intersected.readableScopes).toEqual(["workspace"])
      expect(intersected.isolatedProjectId).toBe("p-isolated")

      const conflict = await resolvePersistedAgentMemoryPolicy({
        config: DEFAULT_MEMORY_CONFIG,
        sessionId: "s-isolated",
        projectId: "p-isolated-2",
      })
      expect(conflict.canRecall).toBe(false)
      expect(conflict.canCreate).toBe(false)
      expect(conflict.readableScopes).toEqual([])
      expect(conflict.writableScopes).toEqual([])
    } finally {
      await fixture.dispose()
    }
  })
})
