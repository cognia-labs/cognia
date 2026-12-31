import { render, screen } from "@testing-library/react"
import type { AgentTaskAttempt } from "@/types/agent/agent-task"

let mockDetail: unknown
jest.mock("@/hooks/agent-runs/use-execution-run-detail", () => ({
  useExecutionRunDetail: () => mockDetail,
}))
jest.mock("@/hooks/ai/use-model-label", () => ({
  useModelLabel:
    () =>
    ({ model, providerId }: { model?: string; providerId?: string }) =>
      `${model}/${providerId}`,
}))
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: (select: (state: unknown) => unknown) =>
    select({ projects: [{ id: "p1", name: "Shop" }] }),
}))
jest.mock("@/components/agent-runs/run-evidence", () => ({
  RunEvidence: ({ ranOn }: { ranOn?: string }) => <p data-testid="place">{ranOn}</p>,
}))
const mockCard = jest.fn((_props: unknown) => null)
jest.mock("@/components/chat/skill-suggestion-card", () => ({
  SkillSuggestionCard: (props: unknown) => mockCard(props),
}))

import { AttemptEvidence } from "./attempt-evidence"

const attempt = (over: Partial<AgentTaskAttempt> = {}) => ({
  id: "attempt-1",
  taskId: "task-1",
  agentId: "agent-1",
  attemptNo: 1,
  status: "review" as const,
  sessionId: "s1",
  model: "m1",
  providerId: "p",
  result: JSON.stringify({ text: "Done", sessionId: "s1", last: { num_turns: 7 } }),
  createdAt: 1,
  updatedAt: 1,
  ...over,
  executionRunId: "execution:attempt-1",
})

beforeEach(() => {
  jest.clearAllMocks()
  mockDetail = {
    run: { latestSnapshot: { toolCount: 5, failedToolCount: 1 } },
    detail: { verifications: [{ verification: { passed: 3, failed: 0 } }] },
  }
})

it("says where the attempt ran: computer, workspace and the model it was sent to", () => {
  const view = render(<AttemptEvidence task={{ projectId: "p1" }} attempt={attempt()} />)
  expect(screen.getByTestId("place")).toHaveTextContent("This computer · Shop · m1/p")
  view.rerender(
    <AttemptEvidence task={{}} attempt={attempt({ model: undefined })} remoteHostName="Studio" />
  )
  expect(screen.getByTestId("place")).toHaveTextContent(/^Studio · No workspace$/)
})

it("offers a skill from what the run counted, never from the result having text", () => {
  render(<AttemptEvidence task={{}} attempt={attempt()} />)
  expect(mockCard).toHaveBeenCalledWith({
    source: { kind: "run", runId: "attempt-1", sessionId: "s1" },
    outcome: {
      completed: true,
      turns: 7,
      errorCount: 1,
      denialCount: 0,
      toolCallTotal: 5,
      passedTests: 3,
      failedTests: 0,
      commitCount: 0,
    },
  })
})

it("offers none while it runs, when it failed, or when the run is not here", () => {
  const view = render(<AttemptEvidence task={{}} attempt={attempt({ status: "running" })} />)
  view.rerender(<AttemptEvidence task={{}} attempt={attempt({ status: "failed" })} />)
  mockDetail = { detail: { verifications: [] } }
  view.rerender(<AttemptEvidence task={{}} attempt={attempt()} />)
  expect(mockCard).not.toHaveBeenCalled()
})
