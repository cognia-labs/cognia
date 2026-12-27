import { readSquadRunReport } from "@/lib/squads/squad/squad-run-report"
import { createWorkflowStream } from "./workflow-stream"
import { useChatStore } from "@/stores/chat"
import { getAgentTeamRun, listAgentTeamChildRuns } from "@/lib/db/agent-team-runtime"
import { getExecutionRun, listVisibleExecutionRunEvents } from "@/lib/db/execution-runs"
import { dispatchRunControl } from "@/lib/execution/run-control-dispatch"
import type { UIMessage } from "ai"

jest.mock("@/lib/squads/squad/squad-run-report", () => ({
  readSquadRunReport: jest.fn(async () => ({ text: "Answer /private/session" })),
}))
jest.mock("@/lib/db/agent-team-runtime", () => ({
  getAgentTeamRun: jest.fn(),
  listAgentTeamChildRuns: jest.fn(async () => []),
}))
jest.mock("@/lib/db/execution-runs", () => ({
  getExecutionRun: jest.fn(),
  listVisibleExecutionRunEvents: jest.fn(),
}))
jest.mock("@/lib/execution/run-control-dispatch", () => ({ dispatchRunControl: jest.fn() }))
const sessionId = "transcript-1"
const user: UIMessage = { id: "user", role: "user", parts: [{ type: "text", text: "read graph" }] }
it("hydrates once and subscribes only to the paired session, including completed tools", () => {
  const send = jest.fn()
  const chat = useChatStore.getState()
  chat.setSessionMessages(sessionId, [user])
  const stream = createWorkflowStream({ sessionId, store: useChatStore, send, leaseKey: "k" })
  try {
    expect(send.mock.calls[0][0].startedAt).toBeUndefined()
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "transcript",
        from: 0,
        messages: [user],
        seq: 1,
        status: "idle",
      })
    )
    chat.setSessionMessages("elsewhere", [user])
    expect(send).toHaveBeenCalledTimes(1)
    chat.setSessionStatus(sessionId, "streaming")
    const tool: UIMessage = {
      id: "assistant",
      role: "assistant",
      metadata: { cwd: "/private" },
      parts: [
        {
          type: "tool-wf_read_graph",
          toolCallId: "call",
          state: "output-available",
          input: {},
          output: { label: "Kit entry", apiKey: "PRIVATE", url: "wss://signed/data" },
        },
      ],
    }
    chat.setSessionMessages(sessionId, [
      ...useChatStore.getState().sessions[sessionId].messages,
      tool,
    ])
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        from: 1,
        status: "streaming",
        messages: [expect.objectContaining({ id: "assistant" })],
      })
    )
    expect(JSON.stringify(send.mock.calls)).toContain("Kit entry")
    expect(JSON.stringify(send.mock.calls)).not.toMatch(/PRIVATE|signed|private/)
    chat.setSessionMessages(sessionId, [
      {
        ...tool,
        parts: [
          {
            type: "tool-wf_read_graph",
            toolCallId: "call",
            state: "output-available",
            input: {},
            output: JSON.stringify({
              result: "read",
              apiKey: "PRIVATE",
              descriptor: { token: "PRIVATE" },
            }),
          },
        ],
      },
    ])
    const projected = send.mock.calls.at(-1)?.[0].messages[0].parts[0].output
    expect(JSON.parse(projected)).toEqual({ result: "read" })
    chat.setSessionStatus(sessionId, "idle")
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ status: "idle" }))
  } finally {
    stream.close()
  }
  const count = send.mock.calls.length
  chat.setSessionMessages(sessionId, [])
  expect(send).toHaveBeenCalledTimes(count)
})

it("authorizes controls only on the journal run, session, Squad and current lease", async () => {
  const sid = "squad-transfer",
    squadId = "sq",
    runId = "execution:team:xyz"
  const send = jest.fn()
  useChatStore.getState().setSessionMessages(sid, [
    {
      role: "assistant",
      id: "a",
      parts: [
        { type: "squad-run", squadName: "Example", squadId, runId, objective: "read" },
      ] as unknown as UIMessage["parts"],
    },
  ])
  jest.mocked(getExecutionRun).mockResolvedValue({
    id: runId,
    kind: "team",
    sessionId: sid,
    sourceId: "xyz",
    status: "running",
    latestSnapshot: { allowedActions: ["pause", "approve", "steer"] },
  } as NonNullable<Awaited<ReturnType<typeof getExecutionRun>>>)
  const scope = { sessionId: sid, squadId, key: "right" }
  const record = () =>
    ({
      id: "xyz",
      teamId: squadId,
      executionConstraints: { workflowWorkspace: scope },
    }) as unknown as NonNullable<Awaited<ReturnType<typeof getAgentTeamRun>>>
  jest.mocked(getAgentTeamRun).mockResolvedValue(record())
  jest.mocked(listVisibleExecutionRunEvents).mockResolvedValue([])
  jest.mocked(dispatchRunControl).mockResolvedValue({ accepted: true })
  const stream = createWorkflowStream({
    sessionId: sid,
    squadId,
    store: useChatStore,
    send,
    leaseKey: "right",
  })
  try {
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "squad",
        sessionId: sid,
        status: "running",
        allowedActions: ["pause"],
      })
    )
    expect(await stream.control(runId, "pause")).toMatchObject({ accepted: true })
    expect(dispatchRunControl).toHaveBeenCalledWith(
      expect.objectContaining({ runId, action: "pause", hostProfile: "headless" })
    )
    expect(await stream.control(runId, "stop")).toMatchObject({
      accepted: false,
      reason: "action_unavailable",
    })
    expect(await stream.control("other", "pause")).toMatchObject({
      accepted: false,
      reason: "action_unavailable",
    })
    scope.key = "changed"
    expect(await stream.control(runId, "pause")).toMatchObject({
      accepted: false,
      reason: "action_unavailable",
    })
    expect(dispatchRunControl).toHaveBeenCalledTimes(1)
  } finally {
    stream.close()
  }
})

it("recovers the Squad's terminal result after a transient journal read failure", async () => {
  const sid = "journal",
    squadId = "sq",
    runId = "execution:team:done"
  const send = jest.fn()
  useChatStore.getState().setSessionMessages(sid, [
    {
      role: "assistant",
      id: "card",
      parts: [
        { type: "squad-run", squadName: "Example", squadId, runId, objective: "read" },
      ] as unknown as UIMessage["parts"],
    },
  ])
  jest
    .mocked(getExecutionRun)
    .mockRejectedValueOnce(new Error("writer busy"))
    .mockResolvedValue({
      id: runId,
      kind: "team",
      sessionId: sid,
      sourceId: "done",
      status: "completed",
    } as NonNullable<Awaited<ReturnType<typeof getExecutionRun>>>)
  jest.mocked(getAgentTeamRun).mockResolvedValue({
    id: "done",
    teamId: squadId,
    executionConstraints: { workflowWorkspace: { sessionId: sid, squadId, key: "k" } },
  } as unknown as NonNullable<Awaited<ReturnType<typeof getAgentTeamRun>>>)
  jest.mocked(listVisibleExecutionRunEvents).mockResolvedValue([])
  jest.mocked(listAgentTeamChildRuns).mockResolvedValueOnce([
    {
      runId: "done",
      teamId: squadId,
      taskId: "first",
      status: "failed",
      createdAt: 10,
      completedAt: 15,
      attempt: 1,
    },
    {
      runId: "done",
      teamId: squadId,
      taskId: "first",
      status: "completed",
      createdAt: 20,
      startedAt: 21,
      completedAt: 25,
      attempt: 2,
      workspacePath: "/private/child",
    },
    {
      runId: "done",
      teamId: squadId,
      taskId: "second",
      status: "cancelled",
      createdAt: 30,
      updatedAt: 40,
      attempt: 1,
    },
    {
      runId: "elsewhere",
      teamId: squadId,
      taskId: "unrelated",
      status: "completed",
      createdAt: 10,
      attempt: 1,
    },
  ] as Awaited<ReturnType<typeof listAgentTeamChildRuns>>)
  jest.useFakeTimers()
  const stream = createWorkflowStream({
    sessionId: sid,
    squadId,
    store: useChatStore,
    send,
    leaseKey: "k",
  })
  try {
    await jest.advanceTimersByTimeAsync(2000)
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "squad",
        runId,
        status: "completed",
        report: "Answer [redacted]",
        allowedActions: [],
        steps: [
          { id: "first", label: "first", status: "completed", startedAt: 21, endedAt: 25 },
          { id: "second", label: "second", status: "skipped", startedAt: 30, endedAt: 40 },
        ],
      })
    )
    expect(readSquadRunReport).toHaveBeenCalledWith("done")
    const count = send.mock.calls.length
    await jest.advanceTimersByTimeAsync(5000)
    expect(send.mock.calls.length).toBe(count)
  } finally {
    stream.close()
    jest.useRealTimers()
  }
})
