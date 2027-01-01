const loadSkillForSessionMock = jest.fn()
const loadSkillResourceForSessionMock = jest.fn()
const markSkillDeliveredMock = jest.fn(async (..._args: unknown[]) => undefined)
const getSkillLoadForkStateMock = jest.fn((..._args: unknown[]) => ({
  forkDepth: 0,
  forkChain: [] as string[],
}))
jest.mock("@/lib/skills/runtime-loader", () => ({
  loadSkillForSession: (...args: unknown[]) => loadSkillForSessionMock(...args),
  loadSkillResourceForSession: (...args: unknown[]) => loadSkillResourceForSessionMock(...args),
  getSkillLoadForkState: (...args: unknown[]) => getSkillLoadForkStateMock(...args),
  markSkillDelivered: (...args: unknown[]) => markSkillDeliveredMock(...args),
}))

import {
  SKILL_TOOL_NAME,
  SKILL_BUILTIN_PLUGIN_ID,
  LOAD_SKILL_RESOURCE_TOOL_NAME,
  LOAD_SKILL_TOOL_NAME,
  buildProgressiveSkillManifestEntries,
  buildSkillManifestEntries,
  isSkillBuiltinTool,
  runSkillBuiltinTool,
  type SkillToolRunDeps,
} from "./agent-tools"

describe("skill-builtin-tools", () => {
  beforeEach(() => {
    loadSkillForSessionMock.mockReset()
    loadSkillResourceForSessionMock.mockReset()
    markSkillDeliveredMock.mockClear()
    getSkillLoadForkStateMock.mockReset()
    getSkillLoadForkStateMock.mockReturnValue({ forkDepth: 0, forkChain: [] })
  })

  it("builds static, cache-stable progressive loader manifests without volatile enum or catalog duplication", () => {
    const entries = buildProgressiveSkillManifestEntries(true)
    expect(entries.map((entry) => entry.name)).toEqual([
      LOAD_SKILL_TOOL_NAME,
      LOAD_SKILL_RESOURCE_TOOL_NAME,
    ])
    expect(buildProgressiveSkillManifestEntries(false).map((entry) => entry.name)).toEqual([
      LOAD_SKILL_TOOL_NAME,
    ])
    expect(entries[0].jsonSchema).toEqual(
      expect.objectContaining({
        properties: expect.objectContaining({
          skill_id: expect.objectContaining({ type: "string" }),
          input: expect.objectContaining({ type: "string" }),
        }),
      })
    )
    expect(
      (entries[0].jsonSchema as { properties: { skill_id: { enum?: unknown } } }).properties
        .skill_id.enum
    ).toBeUndefined()
  })

  it("routes load_skill through the session scope", async () => {
    loadSkillForSessionMock.mockResolvedValueOnce({
      ok: true,
      skill: { id: "s1", name: "Demo", content: "body" },
      resources: [{ path: "references/a.md" }],
      content: "# Demo\n\nbody\n\n- references/a.md",
      baseDir: "/tmp/demo",
    })
    await expect(
      runSkillBuiltinTool(
        LOAD_SKILL_TOOL_NAME,
        { skill_id: "s1" },
        { listSkillResources: async () => [] },
        { sessionId: "sess" }
      )
    ).resolves.toEqual({
      ok: true,
      skillId: "s1",
      skillName: "Demo",
      content: "# Demo\n\nbody\n\n- references/a.md",
      baseDir: "/tmp/demo",
    })
    expect(loadSkillForSessionMock).toHaveBeenCalledWith(
      "sess",
      "s1",
      expect.objectContaining({ listResources: expect.any(Function) })
    )
    loadSkillForSessionMock.mockResolvedValueOnce({ ok: false, code: "out_of_scope" })
    await expect(
      runSkillBuiltinTool(
        LOAD_SKILL_TOOL_NAME,
        { skill_id: "other" },
        { listSkillResources: async () => [] },
        { sessionId: "sess" }
      )
    ).resolves.toEqual({ ok: false, code: "out_of_scope" })
  })

  it("builds a scoped compatibility manifest without advertising the global catalog", () => {
    const entries = buildSkillManifestEntries()
    expect(entries).toHaveLength(1)
    const [e] = entries
    expect(e.name).toBe(SKILL_TOOL_NAME)
    expect(e.pluginId).toBe(SKILL_BUILTIN_PLUGIN_ID)
    expect(e.jsonSchema).toMatchObject({ required: ["name"] })
    expect(e.description).toContain("available in this send")
    expect(e.description).not.toMatch(/Built-in skills:/)
    expect(e.description).not.toContain("plugin-authoring")
  })

  it("routes the legacy Skill alias through the same scoped resource-aware loader", async () => {
    loadSkillForSessionMock.mockResolvedValueOnce({
      ok: true,
      skill: { id: "skill_builtin_plugin_authoring", name: "plugin-authoring" },
      resources: [{ path: "references/contract.md" }],
      content: "# plugin-authoring\n\nCanonical instructions",
    })
    const out = await runSkillBuiltinTool(
      SKILL_TOOL_NAME,
      { name: "builtin:plugin-authoring", input: "build this" },
      {},
      { sessionId: "sess" }
    )

    expect(loadSkillForSessionMock).toHaveBeenCalledWith(
      "sess",
      "builtin:plugin-authoring",
      expect.any(Object)
    )
    expect(out).toMatchObject({
      ok: true,
      content: expect.stringContaining("Caller-provided input:\nbuild this"),
    })
  })

  it("identifies the Skill tool name", () => {
    expect(isSkillBuiltinTool(SKILL_TOOL_NAME)).toBe(true)
    expect(isSkillBuiltinTool("web_search")).toBe(false)
  })

  it("returns scoped errors for unknown skill, missing name, and wrong tool", async () => {
    const deps: SkillToolRunDeps = {}
    loadSkillForSessionMock.mockResolvedValueOnce({ ok: false, code: "out_of_scope" })
    expect(
      await runSkillBuiltinTool(SKILL_TOOL_NAME, { name: "nope" }, deps, { sessionId: "sess" })
    ).toEqual({ ok: false, code: "out_of_scope" })
    expect(await runSkillBuiltinTool(SKILL_TOOL_NAME, {}, deps)).toMatch(/requires a `name`/)
    expect(await runSkillBuiltinTool("other", { name: "x" }, deps)).toMatch(/unknown skill tool/)
  })

  it("executes context: fork skills through deps.forkSkill and returns only the isolated summary (Q9)", async () => {
    const forkedSkill = {
      id: "skill_forked",
      slug: "audit-repo",
      name: "Audit Repo",
      description: "Runs an isolated audit",
      content: "Inspect every module carefully.",
      context: "fork" as const,
      agent: "code-reviewer",
      createdAt: 1,
      updatedAt: 1,
    }
    loadSkillForSessionMock.mockResolvedValueOnce({
      ok: true,
      skill: forkedSkill,
      resources: [],
      content: "# Audit Repo\n\nInspect every module carefully.",
    })
    const forkSkill = jest.fn(async () => ({
      ok: true as const,
      text: "Summary: 0 issues found.",
      runId: "run_fork_1",
    }))
    const out = await runSkillBuiltinTool(
      LOAD_SKILL_TOOL_NAME,
      { skill_id: "skill_forked", input: "check lib/skills" },
      { forkSkill },
      { sessionId: "sess", turnId: "turn-1", attemptId: "attempt-1" }
    )
    expect(forkSkill).toHaveBeenCalledWith(
      expect.objectContaining({
        skill: forkedSkill,
        input: "check lib/skills",
        sessionId: "sess",
        turnId: "turn-1",
        attemptId: "attempt-1",
        forkDepth: 1,
        forkChain: ["skill_forked"],
      })
    )
    expect(out).toEqual({
      ok: true,
      forked: true,
      skillId: "skill_forked",
      skillName: "Audit Repo",
      runId: "run_fork_1",
      content: "Summary: 0 issues found.",
    })
    expect(markSkillDeliveredMock).toHaveBeenCalledWith("sess", "skill_forked", expect.any(Object))
  })

  it("does not count a forked skill whose run failed", async () => {
    loadSkillForSessionMock.mockResolvedValueOnce({
      ok: true,
      skill: { id: "skill_forked", name: "Audit", content: "body", context: "fork" },
      resources: [],
      content: "body",
    })
    await expect(
      runSkillBuiltinTool(
        LOAD_SKILL_TOOL_NAME,
        { skill_id: "skill_forked" },
        { forkSkill: async () => ({ ok: false, error: "no model" }) },
        { sessionId: "sess" }
      )
    ).resolves.toEqual({ ok: false, code: "fork_failed", error: "no model" })
    expect(markSkillDeliveredMock).not.toHaveBeenCalled()
  })

  it("blocks context: fork cycles, max nesting depth, and missing fork runners (Q9)", async () => {
    const forkedSkill = {
      id: "skill_forked",
      slug: "audit-repo",
      name: "Audit Repo",
      content: "body",
      context: "fork" as const,
      createdAt: 1,
      updatedAt: 1,
    }
    // Cycle guard
    loadSkillForSessionMock.mockResolvedValueOnce({
      ok: true,
      skill: forkedSkill,
      resources: [],
      content: "body",
    })
    getSkillLoadForkStateMock.mockReturnValueOnce({ forkDepth: 1, forkChain: ["skill_forked"] })
    await expect(
      runSkillBuiltinTool(
        LOAD_SKILL_TOOL_NAME,
        { skill_id: "skill_forked" },
        {},
        { sessionId: "s" }
      )
    ).resolves.toMatchObject({ ok: false, code: "fork_cycle" })

    // Depth guard
    loadSkillForSessionMock.mockResolvedValueOnce({
      ok: true,
      skill: forkedSkill,
      resources: [],
      content: "body",
    })
    getSkillLoadForkStateMock.mockReturnValueOnce({
      forkDepth: 3,
      forkChain: ["a", "b", "c"],
    })
    await expect(
      runSkillBuiltinTool(
        LOAD_SKILL_TOOL_NAME,
        { skill_id: "skill_forked" },
        {},
        { sessionId: "s" }
      )
    ).resolves.toMatchObject({ ok: false, code: "fork_depth_exceeded" })

    // Missing fork runner
    loadSkillForSessionMock.mockResolvedValueOnce({
      ok: true,
      skill: forkedSkill,
      resources: [],
      content: "body",
    })
    getSkillLoadForkStateMock.mockReturnValueOnce({ forkDepth: 0, forkChain: [] })
    await expect(
      runSkillBuiltinTool(
        LOAD_SKILL_TOOL_NAME,
        { skill_id: "skill_forked" },
        {},
        { sessionId: "s" }
      )
    ).resolves.toMatchObject({ ok: false, code: "fork_unavailable" })
  })
})
