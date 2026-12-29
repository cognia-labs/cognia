import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflow, updateWorkflow } from "@/lib/db/workflows"
import { executeRunWorkflowTyped } from "./run-workflow-typed-tool"
import { publishWorkflow } from "./publish-workflow"

// Overridable passthrough so the catch-all branch can be exercised — ESM
// namespaces reject spyOn redefinition.
let lookupOverride: (() => Promise<never>) | null = null
jest.mock("@/lib/workflow/library/lookup", () => {
  const actual = jest.requireActual("@/lib/workflow/library/lookup")
  return {
    ...actual,
    resolveWorkflowByNameOrId: (name: string) =>
      lookupOverride ? lookupOverride() : actual.resolveWorkflowByNameOrId(name),
  }
})

afterEach(() => {
  lookupOverride = null
})

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
})
afterAll(dbFixture.dispose)

const inputSchema = {
  type: "object",
  properties: { topic: { type: "string" } },
  required: ["topic"],
}

async function seedPublished(
  name: string,
  opts: { outputSchema?: Record<string, unknown>; queue?: boolean } = {}
): Promise<string> {
  const wf = await createWorkflow({
    name,
    nodes: [
      {
        id: "n_start",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "start", params: { inputSchema } },
      },
      ...(opts.outputSchema
        ? [
            {
              id: "n_output",
              type: "io.output" as const,
              typeVersion: 1,
              position: { x: 200, y: 0 },
              data: {
                label: "output",
                disabled: true,
                params: { outputSchema: opts.outputSchema },
              },
            },
          ]
        : []),
    ],
    edges: [],
  })
  if (opts.queue)
    await updateWorkflow(wf.id, {
      settings: { ...wf.settings, concurrency: 1, overflow: { mode: "queue", maxQueueDepth: 3 } },
    })
  await publishWorkflow(wf.id, 1)
  return wf.id
}

describe("executeRunWorkflowTyped", () => {
  it("requires a name", async () => {
    const r = await executeRunWorkflowTyped({})
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.code).toBe("invalid-name")
  })

  it("reports not-found for an unknown workflow", async () => {
    const r = await executeRunWorkflowTyped({ name: "ghost" })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.code).toBe("workflow-not-found")
  })

  it("rejects an unpublished workflow", async () => {
    await createWorkflow({
      name: "Draft",
      nodes: [
        {
          id: "n",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "s", params: {} },
        },
      ],
      edges: [],
    })
    const r = await executeRunWorkflowTyped({ name: "Draft" })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.code).toBe("not-published")
  })

  it("rejects input that violates the declared schema", async () => {
    await seedPublished("Summarizer")
    const r = await executeRunWorkflowTyped({ name: "Summarizer", input: {} })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.code).toBe("input-schema-violation")
  })

  it("runs a published workflow with conforming input", async () => {
    await seedPublished("Summarizer")
    const r = await executeRunWorkflowTyped({ name: "Summarizer", input: { topic: "ai" } })
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.workflowName).toBe("Summarizer")
      expect(typeof r.runId).toBe("string")
      const { getDb } = await import("@/lib/db/schema")
      expect(
        (await getDb().executionRuns.get(`execution:workflow:${r.runId}`))?.parentRunId
      ).toBeUndefined()
    }
  })

  it("runs in the conversation whose agent called it", async () => {
    await seedPublished("Summarizer")
    const { getDb } = await import("@/lib/db/schema")
    await getDb().sessions.put({ id: "calling", title: "Chat", projectId: "chat-project" } as never)
    const r = await executeRunWorkflowTyped(
      { name: "Summarizer", input: { topic: "ai" } },
      { sessionId: "calling" }
    )
    if (!r.ok) throw new Error(r.error.message)
    expect(await getDb().workflowRuns.get(r.runId!)).toMatchObject({
      projectId: "chat-project",
      origin: { sessionId: "calling", attended: true },
    })
  })

  it("takes over what the run it is started in has, also from an agent step of it", async () => {
    await seedPublished("Summarizer")
    const { getDb } = await import("@/lib/db/schema")
    const origin = { workspaceRoot: "/worktrees/a", attended: false }
    await getDb().workflowRuns.put({
      id: "nightly",
      workflowId: "wf",
      projectId: "A",
      origin,
    } as never)
    await getDb().executionRuns.put({
      id: "agent-step",
      kind: "agent-turn",
      status: "running",
      parentRunId: "execution:workflow:nightly",
    } as never)
    const r = await executeRunWorkflowTyped(
      { name: "Summarizer", input: { topic: "ai" } },
      { executionRunId: "agent-step" }
    )
    if (!r.ok) throw new Error(r.error.message)
    expect(await getDb().workflowRuns.get(r.runId!)).toMatchObject({ projectId: "A", origin })
  })

  it("reports output-schema-violation when the run output misses the contract", async () => {
    // The single trigger node yields no `summary` field, so a required output
    // schema must fail AFTER a successful run.
    await seedPublished("Contract", {
      outputSchema: {
        type: "object",
        properties: { summary: { type: "string" } },
        required: ["summary"],
      },
    })
    const r = await executeRunWorkflowTyped({ name: "Contract", input: { topic: "ai" } })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.code).toBe("output-schema-violation")
  })

  it("reports workflow-ambiguous with candidate bullets when a name matches twice", async () => {
    await seedPublished("Twin")
    await seedPublished("twin")
    const r = await executeRunWorkflowTyped({ name: "TWIN" })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error.code).toBe("workflow-ambiguous")
      expect(r.error.message).toContain("1.")
      expect(r.error.message).toContain("2.")
    }
  })

  it("keeps running the immutable deployment when the draft graph becomes invalid", async () => {
    const id = await seedPublished("Broken")
    // Corrupt the graph AFTER publishing: a dangling edge fails validation at
    // run time, so the runner surfaces run-failed instead of throwing.
    await updateWorkflow(id, {
      edges: [{ id: "e_ghost", source: "n_start", target: "n_missing" }],
    })
    const r = await executeRunWorkflowTyped({ name: "Broken", input: { topic: "x" } })
    expect(r.ok).toBe(true)
  })

  it("collapses unexpected throws into a structured error", async () => {
    lookupOverride = () => Promise.reject(new Error("boom"))
    const r = await executeRunWorkflowTyped({ name: "anything" })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error.code).toBe("tool-execution-failed")
      expect(r.error.message).toBe("boom")
    }
  })
})

it("returns the durable queued id and inspects it through waiting and completion without resubmission", async () => {
  const workflowId = await seedPublished("Queue", { queue: true })
  const { getDb } = await import("@/lib/db/schema")
  const table = getDb().workflowRuns
  await table.put({ id: "busy", workflowId, status: "running", startedAt: 1 } as never)
  const result = await executeRunWorkflowTyped({ name: workflowId, input: { topic: "one" } })
  expect(result).toMatchObject({ ok: true, status: "pending", runId: expect.any(String) })
  if (!result.ok) throw Error("queue refused")
  const { runId } = result
  expect((await table.get(runId))?.queuedAt).toBeDefined()
  for (const status of ["waiting", "succeeded", "cancelled"] as const) {
    await table.update(runId, { status })
    expect(await executeRunWorkflowTyped({ name: workflowId, runId })).toMatchObject({
      status,
      runId,
      ok: status !== "cancelled",
    })
  }
  expect(await executeRunWorkflowTyped({ name: workflowId, runId: "missing" })).toMatchObject({
    ok: false,
    error: { code: "run-not-found" },
  })
  expect(await table.count()).toBe(2)
})
