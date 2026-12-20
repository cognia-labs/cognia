/**
 * Coverage for the project-instruction-file + markdown-subagent wiring in
 * `resolveSendOptions`. The on-disk loader is mocked — the pure loader itself
 * is covered by `lib/claude/instructions/*.test.ts`.
 */

const loadProjectInstructions = jest.fn()
jest.mock("@/lib/agents/instructions/load", () => ({
  loadProjectInstructions: (...args: unknown[]) => loadProjectInstructions(...args),
}))

import { resolveSendOptions } from "./build-options"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { Character, ChatSession } from "@cognia/agent-config-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  loadProjectInstructions.mockReset()
  loadProjectInstructions.mockResolvedValue({
    section: "",
    files: [],
    markdownAgentFiles: [],
    warnings: [],
  })
})

const baseCharacter: Character = {
  id: "char_1",
  name: "Alice",
  avatarColor: "oklch(0.7 0.15 240)",
  systemPrompt: "BASE_SYSTEM_PROMPT",
  createdAt: 1,
  updatedAt: 1,
}

const project = {
  id: "proj_1",
  name: "Demo",
  roots: [{ id: "r1", path: "/proj", isPrimary: true }],
} as unknown as Project

afterAll(dbFixture.dispose)

describe("resolveSendOptions — project instructions", () => {
  it("injects the discovered instruction section into the system prompt", async () => {
    loadProjectInstructions.mockResolvedValue({
      section: "PROJECT_INSTRUCTIONS_BLOCK",
      files: [],
      markdownAgentFiles: [],
      warnings: [],
    })
    const opts = await resolveSendOptions({ character: baseCharacter, activeProject: project })
    expect(opts.systemPrompt).toContain("BASE_SYSTEM_PROMPT")
    expect(opts.systemPrompt).toContain("PROJECT_INSTRUCTIONS_BLOCK")
    // loader keyed off the workspace roots
    expect(loadProjectInstructions).toHaveBeenCalledWith(
      expect.objectContaining({ roots: ["/proj"] })
    )
  })

  it("merges .cognia/agents markdown subagents into opts.agents (project wins)", async () => {
    loadProjectInstructions.mockResolvedValue({
      section: "",
      files: [],
      markdownAgentFiles: [
        { id: "reviewer", content: `---\ndescription: reviews code\n---\nbody` },
      ],
      warnings: [],
    })
    const opts = await resolveSendOptions({ character: baseCharacter, activeProject: project })
    expect(opts.agents?.reviewer).toMatchObject({ description: "reviews code" })
  })

  it("skips discovery in bare mode", async () => {
    const session = { id: "s1", bareMode: true } as unknown as ChatSession
    await resolveSendOptions({ character: baseCharacter, activeProject: project, session })
    expect(loadProjectInstructions).not.toHaveBeenCalled()
  })

  it("skips discovery for workflow-editor sessions", async () => {
    const session = { id: "workflow:1", kind: "workflow-editor" } as unknown as ChatSession
    await resolveSendOptions({ character: baseCharacter, activeProject: project, session })
    expect(loadProjectInstructions).not.toHaveBeenCalled()
  })

  it("passes empty roots when there is no active project", async () => {
    await resolveSendOptions({ character: baseCharacter })
    expect(loadProjectInstructions).toHaveBeenCalledWith(expect.objectContaining({ roots: [] }))
  })

  it("degrades cleanly when the loader throws", async () => {
    loadProjectInstructions.mockRejectedValue(new Error("fs blew up"))
    const opts = await resolveSendOptions({ character: baseCharacter, activeProject: project })
    expect(opts.systemPrompt).toBe("BASE_SYSTEM_PROMPT")
  })
})

describe("resolveSendOptions — project instructions under an engine mode (ADR-0268 §2)", () => {
  it("leaves CLAUDE.md to enhanced Claude Code in a trusted workspace", async () => {
    await resolveSendOptions({
      character: baseCharacter,
      activeProject: project,
      trustedWorkspaceRoots: ["/proj"],
    })
    expect(loadProjectInstructions).toHaveBeenCalledWith(
      expect.objectContaining({ roots: ["/proj"], nativeFileName: "CLAUDE.md" })
    )
  })

  it("sends every instruction file when the workspace is not trusted", async () => {
    await resolveSendOptions({ character: baseCharacter, activeProject: project })
    expect(loadProjectInstructions.mock.calls[0]?.[0]).not.toHaveProperty("nativeFileName")
  })

  it("sends every instruction file to the Cognia loop", async () => {
    await resolveSendOptions({
      character: baseCharacter,
      activeProject: project,
      trustedWorkspaceRoots: ["/proj"],
      engine: "ai-sdk",
    })
    expect(loadProjectInstructions.mock.calls[0]?.[0]).not.toHaveProperty("nativeFileName")
  })

  it("adds no instruction file to pure Claude Code", async () => {
    loadProjectInstructions.mockResolvedValue({
      section: "PROJECT_INSTRUCTIONS_BLOCK",
      files: [],
      markdownAgentFiles: [{ id: "reviewer", content: "---\ndescription: r\n---\nbody" }],
      warnings: [],
    })
    const session = { id: "s1", kind: "direct", engineMode: "pure" } as unknown as ChatSession
    const opts = await resolveSendOptions({
      character: baseCharacter,
      activeProject: project,
      session,
      trustedWorkspaceRoots: ["/proj"],
    })
    expect(loadProjectInstructions).not.toHaveBeenCalled()
    expect(opts.engineMode).toBe("pure")
    expect(opts.systemPrompt).toBeUndefined()
    expect(opts.agents).toBeUndefined()
  })
})
