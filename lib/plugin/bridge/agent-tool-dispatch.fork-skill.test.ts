/**
 * A forked skill (`context: fork`) runs as a dispatched child of the calling
 * conversation, so it inherits that conversation's lightweight SSH workspace
 * (ADR-0082 D1.2), and refuses when the caller's workspace cannot be read.
 */
const mockDispatchSubagent = jest.fn()
jest.mock("@/lib/plugin/agent-sdk/dispatch", () => ({
  dispatchSubagentAsChildRun: (...args: unknown[]) => mockDispatchSubagent(...args),
}))
jest.mock("@/lib/agent/builtin-catalog/projection", () => ({
  getDispatchableSubagentDef: () => undefined,
}))
const mockResolveCaller = jest.fn()
jest.mock("@/lib/ai/agent/execution/delegation/dispatch-run", () => ({
  resolveCaller: (...args: unknown[]) => mockResolveCaller(...args),
}))
jest.mock("@/lib/ai/agent/execution/delegation/dispatch-context-registry", () => ({
  getResolvedPermissionCeiling: () => undefined,
}))

const mockToolCallRun = jest.fn<string | undefined, unknown[]>()
const mockActiveRun = jest.fn<string | undefined, unknown[]>()
jest.mock("@/lib/execution/acting-authority", () => ({
  toolCallExecutionRunId: (...args: unknown[]) => mockToolCallRun(...args),
  activeToolExecutionRunId: () => undefined,
}))
jest.mock("@/lib/execution/direct-chat-run", () => ({
  activeDirectChatExecutionRunId: (...args: unknown[]) => mockActiveRun(...args),
}))

import { resolveSkillToolDeps } from "./agent-tool-dispatch"

const BINDING = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }

const forkInput = {
  skill: { id: "review", name: "Review", description: "Reviews" },
  renderedContent: "Review the change.",
  input: "the diff",
  sessionId: "chat-ssh",
  forkDepth: 0,
  forkChain: [],
} as never

beforeEach(() => {
  mockDispatchSubagent.mockReset().mockResolvedValue({ text: "done", runId: "run-1" })
  mockResolveCaller.mockReset()
  mockToolCallRun.mockReset()
  mockActiveRun.mockReset()
})

describe("forked skills in a conversation in an SSH workspace", () => {
  it("run in the caller's remote folder", async () => {
    mockResolveCaller.mockResolvedValue({
      parentDepth: 0,
      maxDepth: 2,
      maxConcurrent: 0,
      parentChain: [],
      remoteWorkspace: BINDING,
    })
    const deps = await resolveSkillToolDeps()
    await expect(deps.forkSkill!(forkInput)).resolves.toMatchObject({ ok: true, text: "done" })
    expect(mockResolveCaller).toHaveBeenCalledWith("chat-ssh")
    const options = mockDispatchSubagent.mock.calls[0][2]
    expect(options).toMatchObject({ _remoteWorkspace: BINDING, toolsEnabled: true })
    expect(options).not.toHaveProperty("cwd")
  })

  it("refuse, starting nothing, when the caller's workspace cannot be read", async () => {
    mockResolveCaller.mockRejectedValue(
      Object.assign(new Error("the workspace of session chat-ssh could not be read"), {
        code: "remote_workspace_inheritance_failed",
      })
    )
    const deps = await resolveSkillToolDeps()
    await expect(deps.forkSkill!(forkInput)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("could not be read"),
    })
    expect(mockDispatchSubagent).not.toHaveBeenCalled()
  })

  it("keep a local caller's directory", async () => {
    mockResolveCaller.mockResolvedValue({
      parentDepth: 0,
      maxDepth: 2,
      maxConcurrent: 0,
      parentChain: [],
      cwd: "/repo",
    })
    const deps = await resolveSkillToolDeps()
    await deps.forkSkill!(forkInput)
    const options = mockDispatchSubagent.mock.calls[0][2]
    expect(options).toMatchObject({ cwd: "/repo" })
    expect(options).not.toHaveProperty("_remoteWorkspace")
  })
})

describe("the run a forked skill is a child of", () => {
  const local = { parentDepth: 0, maxDepth: 2, maxConcurrent: 0, parentChain: [] }
  const placementFor = async (caller: object, input: object = forkInput) => {
    mockResolveCaller.mockResolvedValue({ ...local, ...caller })
    const deps = await resolveSkillToolDeps()
    await deps.forkSkill!(input as never)
    return mockDispatchSubagent.mock.calls[0][3]
  }

  it("is the turn that called the tool", async () => {
    mockToolCallRun.mockReturnValue("execution:chat:turn-1")
    mockActiveRun.mockReturnValue("execution:chat:turn-2")
    await expect(
      placementFor({}, { ...(forkInput as object), turnId: "turn-1", attemptId: "a1" })
    ).resolves.toEqual({
      surface: "chat",
      sessionId: "chat-ssh",
      parentRunId: "execution:chat:turn-1",
    })
    expect(mockToolCallRun).toHaveBeenCalledWith("chat-ssh", "turn-1", "a1")
  })

  it("is the calling subagent's own run when the call names none", async () => {
    mockActiveRun.mockReturnValue("execution:chat:turn-2")
    await expect(placementFor({ parentSubagentId: "sub-1" })).resolves.toMatchObject({
      parentRunId: "execution:job:sub-1",
    })
  })

  it("is the conversation's live run otherwise", async () => {
    mockActiveRun.mockReturnValue("execution:chat:turn-2")
    await expect(placementFor({})).resolves.toMatchObject({
      parentRunId: "execution:chat:turn-2",
    })
  })
})
