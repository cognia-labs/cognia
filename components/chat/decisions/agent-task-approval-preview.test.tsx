/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"
import type { AgentTask, AgentTaskAttempt } from "@/types/agent/agent-task"

jest.mock("@/components/ai-elements/code-block", () => ({
  CodeBlock: ({ code }: { code: string }) => <pre>{code}</pre>,
}))
let mockTask: Partial<AgentTask> | undefined
let mockAttempts: Partial<AgentTaskAttempt>[] = []
jest.mock("@/lib/db/agent-tasks", () => ({
  ...jest.requireActual("@/lib/db/agent-tasks"),
  getAgentTask: async () => mockTask,
  listAgentTaskAttempts: async () => mockAttempts,
}))
jest.mock("dexie-react-hooks", () => {
  const { useEffect, useState } = jest.requireActual<typeof import("react")>("react")
  return {
    useLiveQuery: (read: () => Promise<unknown>) => {
      const [value, setValue] = useState<unknown>()
      useEffect(() => {
        void read().then(setValue)
        // eslint-disable-next-line react-hooks/exhaustive-deps -- read once, as the rows do not change here
      }, [])
      return value
    },
  }
})

import { AgentTaskApprovalPreview, isAgentTaskApprovalTool } from "./agent-task-approval-preview"

const sentBack = { verdict: { outcome: "rework", by: { kind: "agent" }, at: 1 } } as const

beforeEach(() => {
  mockTask = {
    title: "Write the report",
    status: "review",
    latestAttemptNo: 3,
    resultPreview: "Three findings",
  }
  mockAttempts = []
})

it("stands for the tools that change a task", () => {
  expect(isAgentTaskApprovalTool("agent_task_stop")).toBe(true)
  expect(isAgentTaskApprovalTool("agent_task_get")).toBe(false)
  expect(isAgentTaskApprovalTool(undefined)).toBe(false)
})

it("names the task, what is wrong with its result and why the person is asked", async () => {
  render(
    <AgentTaskApprovalPreview
      toolName="agent_task_rework"
      input={{ taskId: "t1", attemptId: "a3", reason: "Add the sources" }}
    />
  )
  expect(await screen.findByText("Write the report")).toBeInTheDocument()
  expect(screen.getByText("Attempt 3: Review")).toBeInTheDocument()
  expect(screen.getByText("Send this result back")).toBeInTheDocument()
  expect(screen.getByText("Add the sources")).toBeInTheDocument()
  expect(screen.getByText("Three findings")).toBeInTheDocument()
  expect(screen.getByText(/did not start the task/)).toBeInTheDocument()
})

it("says when the assistant already sent the work back twice", async () => {
  mockAttempts = [sentBack, sentBack, {}]
  render(
    <AgentTaskApprovalPreview toolName="agent_task_rework" input={{ taskId: "t1", reason: "x" }} />
  )
  expect(await screen.findByText(/sent this work back 2 times in a row/)).toBeInTheDocument()
})

it("tells stopping from giving up, and now from the next attempt", async () => {
  mockTask = { title: "Write the report", status: "in_progress", latestAttemptNo: 0 }
  const view = render(
    <AgentTaskApprovalPreview toolName="agent_task_stop" input={{ taskId: "t1" }} />
  )
  expect(await screen.findByText("In progress")).toBeInTheDocument()
  expect(screen.getByText(/the work can go on later/)).toBeInTheDocument()
  view.rerender(
    <AgentTaskApprovalPreview toolName="agent_task_stop" input={{ taskId: "t1", giveUp: true }} />
  )
  expect(screen.getByText(/cancelled for good/)).toBeInTheDocument()
  view.rerender(
    <AgentTaskApprovalPreview
      toolName="agent_task_steer"
      input={{ taskId: "t1", message: "Mind the units", when: "next" }}
    />
  )
  expect(screen.getByText(/next attempt starts with this/)).toBeInTheDocument()
})

it("says when the task is gone", async () => {
  mockTask = undefined
  render(<AgentTaskApprovalPreview toolName="agent_task_retry" input={{ taskId: "t1" }} />)
  expect(await screen.findByText("This task no longer exists.")).toBeInTheDocument()
})
