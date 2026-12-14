/**
 * A forked skill (`context: fork`) runs as a dispatched child of the calling
 * conversation, so it inherits that conversation's lightweight SSH workspace
 * (ADR-0082 D1.2), and refuses when the caller's workspace cannot be read.
 */
const mockDispatchSubagent = jest.fn()
jest.mock("@/lib/plugin/agent-sdk/dispatch", () => ({
  dispatchSubagent: (...args: unknown[]) => mockDispatchSubagent(...args),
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
