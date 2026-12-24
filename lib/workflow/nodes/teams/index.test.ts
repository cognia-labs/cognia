import "."
import { getExecutor } from "../registry"
import { listMessages } from "@/lib/db/messages"
import { createSession } from "@/lib/db/sessions"

describe("team-nodes registration", () => {
  it.each([
    ["action.agent.turn", 1],
    ["action.character.create", 1],
    ["action.character.send", 1],
    ["action.character.update", 1],
    ["action.team.compose", 1],
    ["action.team.create", 1],
    ["action.team.delegate", 1],
    ["action.team.message", 1],
    ["action.team.reconcile", 1],
    ["action.team.run", 1],
    ["action.team.status", 1],
    ["action.team.task.dispatch", 1],
    ["action.team.task.review", 1],
    ["action.team.update", 1],
  ])("registers %s@%s", (kind, version) => {
    expect(getExecutor(kind as never, version)).toBeDefined()
  })
})

const mockGetCharacter = jest.fn()
const mockPersistMessages = jest.fn()
jest.mock("@/lib/db/characters", () => ({
  ...jest.requireActual("@/lib/db/characters"),
  resolveCharacterById: (...args: unknown[]) => mockGetCharacter(...args),
}))
jest.mock("@/lib/db/sessions", () => ({
  ...jest.requireActual("@/lib/db/sessions"),
  listSessions: jest.fn(async () => []),
  createSession: jest.fn(async () => ({ id: "workflow-created" })),
}))
jest.mock("@/lib/db/messages", () => ({
  ...jest.requireActual("@/lib/db/messages"),
  listMessages: jest.fn(async () => []),
  persistMessages: (...args: unknown[]) => mockPersistMessages(...args),
}))

describe("action.character.send", () => {
  it("marks a newly created character conversation before persisting its message", async () => {
    mockGetCharacter.mockResolvedValue({ id: "c1", name: "Ada" })
    const result = await getExecutor("action.character.send" as never, 1)!.execute({
      params: { characterId: "c1", content: "status please" },
      workflowId: "wf1",
      runId: "run1",
      stepId: "new",
    } as never)
    expect(createSession).toHaveBeenCalledWith({
      title: "Ada (workflow)",
      characterId: "c1",
      programmaticCreator: "workflow",
    })
    expect(result.output).toMatchObject({ sessionId: "workflow-created" })
    expect(mockPersistMessages).toHaveBeenCalledWith("workflow-created", expect.any(Array))
  })

  it("marks the message it posts as a workflow's, never the person's (ADR-0239)", async () => {
    mockGetCharacter.mockResolvedValue({ id: "c1", name: "Ada" })
    const executor = getExecutor("action.character.send" as never, 1)!
    await executor.execute({
      params: { characterId: "c1", sessionId: "sess-1", content: "status please" },
      workflowId: "wf1",
      runId: "run1",
      stepId: "s1",
    } as never)
    expect(mockPersistMessages).toHaveBeenCalledWith("sess-1", [
      expect.objectContaining({
        id: "msg_wf_run1_s1",
        role: "user",
        metadata: { automatedTurn: { producer: "workflow" } },
      }),
    ])
  })

  it("keeps the message of every round of a loop, and one copy of a replayed round", async () => {
    mockGetCharacter.mockResolvedValue({ id: "c1", name: "Ada" })
    const executor = getExecutor("action.character.send" as never, 1)!
    const earlier = [{ id: "msg_wf_run1_loop#0#s1" }, { id: "msg_wf_run1_loop#1#s1" }]
    jest.mocked(listMessages).mockResolvedValueOnce(earlier as never)
    await executor.execute({
      params: { characterId: "c1", sessionId: "sess-1", content: "again" },
      workflowId: "wf1",
      runId: "run1",
      stepId: "s1",
      stepKey: "loop#1#s1",
    } as never)
    const [, written] = mockPersistMessages.mock.calls.at(-1)!
    expect((written as { id: string }[]).map((message) => message.id)).toEqual([
      "msg_wf_run1_loop#0#s1",
      "msg_wf_run1_loop#1#s1",
    ])
  })
})
