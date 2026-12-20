import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import type {
  VisualWorkflow,
  WorkflowRunEventRow,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import { assertPersonalShareSnapshot } from "@/lib/share/personal-snapshot"
import { PersonalSinkWithheldError } from "@/lib/execution/personal-sink"
import type { ExecutionPageLabels } from "./types"

const mockAssertSharedSessionExport = jest.fn()
jest.mock("@/lib/collab/shared-session-access", () => ({
  assertSharedSessionExport: (...args: unknown[]) => mockAssertSharedSessionExport(...args),
}))

const mockAssertWorkflowRunPublicShareAllowed = jest.fn()
jest.mock("@/lib/workflow/apps/result-sharing-service", () => ({
  assertWorkflowRunPublicShareAllowed: (...args: unknown[]) =>
    mockAssertWorkflowRunPublicShareAllowed(...args),
}))

const mockRecordReceipt = jest.fn().mockResolvedValue(undefined)
const mockReadTaint = jest.fn().mockResolvedValue({ verified: true, marks: [] })
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  recordPersonalSinkReceipt: (...args: unknown[]) => mockRecordReceipt(...args),
  readRunPersonalTaint: (...args: unknown[]) => mockReadTaint(...args),
}))

const mockSessionRows = new Map<string, ChatSession>()
const mockMessageRows = new Map<string, StoredMessage[]>()
const testDb = {
  sessions: { get: async (id: string) => mockSessionRows.get(id) },
  messages: {
    where: () => ({
      equals: (id: string) => ({
        sortBy: async () => mockMessageRows.get(id) ?? [],
      }),
    }),
  },
  executionRuns: {
    where: () => ({
      equals: () => ({ toArray: async () => [] }),
    }),
  },
}
jest.mock("@/lib/db/schema", () => ({
  getDb: () => testDb,
}))

import { buildExecutionPageShare } from "./share"

const labels: ExecutionPageLabels = {
  status: "Status",
  trigger: "Trigger",
  duration: "Duration",
  tokens: "Tokens",
  cost: "Cost",
  steps: "Steps",
  succeeded: "Succeeded",
  failed: "Failed",
  stepBreakdown: "Step breakdown",
  stepDuration: "Step duration",
  tokenBurn: "Token burn",
  outputs: "Outputs",
  error: "Error",
  model: "Model",
  messages: "Messages",
  user: "User",
  assistant: "Assistant",
  toolCalls: "Tool calls",
  turns: "Turns",
  turn: "Turn",
  role: "Role",
  preview: "Preview",
  finalOutput: "Final output",
  summary: "Summary",
  insights: "Insights",
  untitled: "Untitled",
  unknown: "Unknown",
}

beforeEach(() => {
  jest.clearAllMocks()
  mockSessionRows.clear()
  mockMessageRows.clear()
  mockAssertSharedSessionExport.mockResolvedValue(undefined)
  mockAssertWorkflowRunPublicShareAllowed.mockResolvedValue(undefined)
  mockReadTaint.mockResolvedValue({ verified: true, marks: [] })
})

describe("buildExecutionPageShare — conversation (#4)", () => {
  it("enforces session.export authorization before building the A2UI public page", async () => {
    const session = {
      id: "s-denied",
      title: "Team chat",
      collaboration: { sharedSessionId: "room-1" },
    } as unknown as ChatSession
    mockAssertSharedSessionExport.mockRejectedValueOnce(new Error("export-forbidden"))

    await expect(
      buildExecutionPageShare({
        source: { kind: "conversation", session, messages: [] },
        labels,
      })
    ).rejects.toThrow("export-forbidden")
  })

  it("withholds protected personal content, strips reasoning, redacts tainted title, drops unprojected enhancement, and binds proof", async () => {
    const session = {
      id: "s-priv",
      title: "Secret patient record",
      model: "claude-opus-4-6",
      createdAt: 0,
      updatedAt: 0,
    } as unknown as ChatSession
    const messages = [
      {
        id: "m-priv",
        sessionId: "s-priv",
        role: "user",
        senderId: "lark:ou_private_user",
        createdAt: 1,
        parts: [{ type: "text", text: "TOP_SECRET_PERSONAL_TEXT" }],
        metadata: {
          personalMarkVersion: 1,
          personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
        },
      },
      {
        id: "m-public",
        sessionId: "s-priv",
        role: "assistant",
        createdAt: 2,
        parts: [
          { type: "reasoning", text: "PRIVATE_REASONING_BLOCK" },
          { type: "text", text: "Safe public summary" },
        ],
      },
    ] as unknown as StoredMessage[]
    mockSessionRows.set(session.id, session)
    mockMessageRows.set(session.id, messages)

    const build = await buildExecutionPageShare({
      source: { kind: "conversation", session, messages },
      labels,
      // Even an edited or LLM-paraphrased custom title must not bypass redaction.
      customTitle: "Paraphrased patient record!",
      enhancement: {
        title: "Enhanced title",
        summary: "LEAKED_FROM_UNPROJECTED_ENHANCEMENT",
        insights: ["secret insight"],
      },
    })

    expect(build.payload.kind).toBe("a2ui")
    expect(build.payload.title).toBe("Conversation")
    expect(build.payload.data).toContain("Safe public summary")
    expect(build.payload.data).not.toContain("TOP_SECRET_PERSONAL_TEXT")
    expect(build.payload.data).not.toContain("PRIVATE_REASONING_BLOCK")
    expect(build.payload.data).not.toContain("Secret patient record")
    expect(build.payload.data).not.toContain("Paraphrased patient record")
    expect(build.payload.data).not.toContain("LEAKED_FROM_UNPROJECTED_ENHANCEMENT")
    expect(build.payload.data).not.toContain("ou_private_user")

    // Bound proof verifies cleanly while underlying privacy stamp is unchanged...
    await expect(assertPersonalShareSnapshot(build.payload)).resolves.toBeUndefined()
    // ...and rejects if the payload is mutated after projection.
    const tampered = build.payload
    tampered.data = tampered.data.replace("Safe public summary", "INJECTED")
    await expect(assertPersonalShareSnapshot(tampered)).rejects.toThrow("payload changed")
  })

  it("handles branched conversations with personal-marked inactive branches without stamp mismatch (#4)", async () => {
    const session = {
      id: "s-branch",
      title: "Branched chat",
      activeBranchByGroup: { g1: "m-public-branch" },
      createdAt: 0,
      updatedAt: 0,
    } as unknown as ChatSession
    const messages = [
      {
        id: "m-private-inactive",
        sessionId: "s-branch",
        role: "assistant",
        createdAt: 1,
        parts: [{ type: "text", text: "INACTIVE_PRIVATE_BRANCH" }],
        metadata: {
          branchGroupId: "g1",
          branchIndex: 0,
          personalMarkVersion: 1,
          personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
        },
      },
      {
        id: "m-public-branch",
        sessionId: "s-branch",
        role: "assistant",
        createdAt: 2,
        parts: [{ type: "text", text: "VISIBLE_PUBLIC_BRANCH" }],
        metadata: { branchGroupId: "g1", branchIndex: 1 },
      },
    ] as unknown as StoredMessage[]
    mockSessionRows.set(session.id, session)
    mockMessageRows.set(session.id, messages)

    const build = await buildExecutionPageShare({
      source: { kind: "conversation", session, messages },
      labels,
    })

    expect(build.payload.data).toContain("VISIBLE_PUBLIC_BRANCH")
    expect(build.payload.data).not.toContain("INACTIVE_PRIVATE_BRANCH")
    await expect(assertPersonalShareSnapshot(build.payload)).resolves.toBeUndefined()
  })
})

describe("buildExecutionPageShare — workflow-run (#5)", () => {
  const workflow = {
    id: "wf-1",
    schemaVersion: 2,
    name: "Deploy pipeline",
    createdAt: 0,
    updatedAt: 0,
    edges: [],
    settings: {},
    nodes: [
      {
        id: "step-1",
        type: "action.code",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Run script" },
      },
    ],
  } as unknown as VisualWorkflow
  const run = {
    id: "run-1",
    workflowId: "wf-1",
    status: "failed",
    triggerKind: "trigger.manual",
    triggerPayload: {},
    startedAt: 0,
    completedAt: 1000,
    workflowSnapshot: workflow,
    title: "Deploy run",
    error: { message: "PRIVATE_STACK_ERROR" },
  } as unknown as WorkflowRunRow
  const events = [
    {
      id: "e1",
      runId: "run-1",
      ts: 500,
      type: "step_completed",
      stepId: "step-1",
      payload: { output: "STEP_SECRET_OUTPUT" },
    },
  ] as unknown as WorkflowRunEventRow[]

  it("blocks workflow-run A2UI publishing when disclosure/owner/host check withholds", async () => {
    mockAssertWorkflowRunPublicShareAllowed.mockRejectedValueOnce(
      new PersonalSinkWithheldError([], "Workflow run executed on a remote Host")
    )

    await expect(
      buildExecutionPageShare({
        source: { kind: "workflow-run", run, events, workflowName: "Deploy pipeline" },
        labels,
      })
    ).rejects.toBeInstanceOf(PersonalSinkWithheldError)
  })

  it("binds a live disclosure proof on allowed workflow-run A2UI payloads", async () => {
    const build = await buildExecutionPageShare({
      source: { kind: "workflow-run", run, events, workflowName: "Deploy pipeline" },
      labels,
    })

    expect(mockAssertWorkflowRunPublicShareAllowed).toHaveBeenCalledTimes(1)
    expect(mockAssertWorkflowRunPublicShareAllowed).toHaveBeenCalledWith(
      run,
      build.payload.data,
      "public workflow interactive page"
    )

    // Re-verifies at upload time via assertPersonalShareSnapshot.
    await expect(assertPersonalShareSnapshot(build.payload)).resolves.toBeUndefined()
    expect(mockAssertWorkflowRunPublicShareAllowed).toHaveBeenCalledTimes(2)

    mockAssertWorkflowRunPublicShareAllowed.mockRejectedValueOnce(
      new PersonalSinkWithheldError([], "tainted after preview")
    )
    await expect(assertPersonalShareSnapshot(build.payload)).rejects.toBeInstanceOf(
      PersonalSinkWithheldError
    )
  })
})
