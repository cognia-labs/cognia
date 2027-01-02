jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: jest.fn(() => ({ dispatchWorkflowTriggerFired: jest.fn() })),
}))

const mockUnsync = jest.fn(async () => undefined)
jest.mock("@/lib/workflow/runtime/webhook-bridge", () => ({
  syncWorkflowTriggers: jest.fn(async () => undefined),
  unsyncWorkflowTriggers: () => mockUnsync(),
}))

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { appendEvents } from "@/lib/workflow/runtime/event-log"
import { WorkflowAdmissionError } from "@/lib/workflow/runtime/execution-authority"
import type { RunWorkflowResult } from "@/lib/workflow/runtime/orchestrator"
import type { VisualWorkflow, WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

import {
  WORKFLOW_RUN_REJECTED_SENTINEL,
  WorkflowRunRejectedError,
  parseWorkflowRunRejection,
  unconfirmedUpstreamOf,
} from "./run-rejection"
import { workflowDefinitionDigest, workflowFieldsDigest } from "./definition"
import {
  deleteWorkflowForClient,
  listWorkflowRunEventsPage,
  publishWorkflowDraft,
  startWorkflowPreviewRun,
  triggerPublishedWorkflowRun,
  updateWorkflowForClient,
  type PublishedWorkflowRunDeps,
  type WorkflowPreviewRunDeps,
} from "./host-commands"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

function workflow(overrides: Partial<VisualWorkflow> = {}): VisualWorkflow {
  return {
    id: "wf_preview",
    schemaVersion: 2,
    name: "Preview",
    createdAt: 0,
    updatedAt: 0,
    nodes: [
      {
        id: "n_start",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "start", params: {} },
      },
      {
        id: "n_set",
        type: "flow.set",
        typeVersion: 1,
        position: { x: 200, y: 0 },
        data: { label: "set", params: { variable: "v", value: 1 } },
      },
    ],
    edges: [{ id: "e1", source: "n_start", target: "n_set" }],
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
    },
    ...overrides,
  }
}

const never = <T>() => new Promise<T>(() => {})

function previewDeps(overrides: Partial<WorkflowPreviewRunDeps> = {}): WorkflowPreviewRunDeps {
  return {
    getWorkflow: jest.fn(async () => workflow()),
    runWorkflow: jest.fn((input) => {
      input.onPersisted?.(input.runId!)
      return never<RunWorkflowResult>()
    }),
    runSingleNode: jest.fn((input) => {
      input.onPersisted?.(input.runId!)
      return never<RunWorkflowResult>()
    }),
    getRun: jest.fn(async () => undefined),
    newRunId: () => "run_preview",
    ...overrides,
  }
}

async function rejection(promise: Promise<unknown>): Promise<WorkflowRunRejectedError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught
  )
  expect(error).toBeInstanceOf(WorkflowRunRejectedError)
  return error as WorkflowRunRejectedError
}

describe("startWorkflowPreviewRun", () => {
  const triggeredBy = { source: "ui" as const, deviceId: "dev_phone" }

  it("answers with the run id once the row exists, without waiting for the run", async () => {
    const deps = previewDeps()
    await expect(
      startWorkflowPreviewRun({ workflowId: "wf_preview", mode: "full", triggeredBy }, deps)
    ).resolves.toMatchObject({ runId: "run_preview" })
    expect(deps.runWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run_preview",
        honorPinData: true,
        triggeredBy,
        trigger: expect.objectContaining({ kind: "trigger.manual", workflowId: "wf_preview" }),
      })
    )
    expect((deps.runWorkflow as jest.Mock).mock.calls[0][0]).not.toHaveProperty("startStepId")
  })

  it("runs pinned steps for real for a caller that shows no pins", async () => {
    const deps = previewDeps()
    await startWorkflowPreviewRun(
      { workflowId: "wf_preview", mode: "full", ignorePins: true, triggeredBy },
      deps
    )
    expect(deps.runWorkflow).toHaveBeenCalledWith(expect.objectContaining({ honorPinData: false }))
  })

  // "Run this step" used to run whatever had no data, without saying so.
  it("runs earlier steps for real only when they were agreed to", async () => {
    const deps = previewDeps({
      getWorkflow: async () =>
        workflow({
          nodes: [
            ...workflow().nodes,
            {
              id: "n_last",
              type: "flow.set",
              typeVersion: 1,
              position: { x: 400, y: 0 },
              data: { label: "last", params: { variable: "w", value: 2 } },
            },
          ],
          edges: [...workflow().edges, { id: "e2", source: "n_set", target: "n_last" }],
        }),
    })
    const request = {
      workflowId: "wf_preview",
      mode: "single-step" as const,
      stepId: "n_last",
      triggeredBy,
    }
    const refused = await rejection(startWorkflowPreviewRun(request, deps))
    // The Host answers over the wire with the reason and detail alone.
    const read = parseWorkflowRunRejection(refused.message)!
    expect(unconfirmedUpstreamOf(read)).toEqual({ runs: ["n_set"], pinned: [], reused: [] })
    await rejection(startWorkflowPreviewRun({ ...request, confirmedUpstream: ["n_other"] }, deps))
    expect(deps.runSingleNode).not.toHaveBeenCalled()

    await startWorkflowPreviewRun({ ...request, confirmedUpstream: ["n_set"] }, deps)
    expect(deps.runSingleNode).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: "n_last",
        plan: expect.objectContaining({ runs: ["n_set"] }),
      })
    )
    await expect(
      startWorkflowPreviewRun({ ...request, pinData: { n_set: { value: 1 } } }, deps)
    ).resolves.toMatchObject({ runId: "run_preview" })
  })

  it("runs the definition the client named, and no other", async () => {
    const deps = previewDeps()
    const request = { workflowId: "wf_preview", mode: "full" as const, triggeredBy }
    const refused = await rejection(
      startWorkflowPreviewRun(
        { ...request, definitionDigest: workflowDefinitionDigest(workflow({ name: "Newer" })) },
        deps
      )
    )
    expect(refused.reason).toBe("draft_changed")
    expect(deps.runWorkflow).not.toHaveBeenCalled()
    await expect(
      startWorkflowPreviewRun(
        // Each side stamps its own clock; the content is what they agree on.
        { ...request, definitionDigest: workflowDefinitionDigest(workflow({ updatedAt: 99 })) },
        deps
      )
    ).resolves.toMatchObject({ runId: "run_preview" })
  })

  it("runs from a step and runs one step the way the desktop canvas does", async () => {
    const deps = previewDeps()
    await startWorkflowPreviewRun(
      { workflowId: "wf_preview", mode: "from-step", stepId: "n_set", triggeredBy },
      deps
    )
    expect(deps.runWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ startStepId: "n_set", honorPinData: true })
    )
    await startWorkflowPreviewRun(
      { workflowId: "wf_preview", mode: "single-step", stepId: "n_set", triggeredBy },
      deps
    )
    expect(deps.runSingleNode).toHaveBeenCalledWith(
      expect.objectContaining({ nodeId: "n_set", runId: "run_preview", triggeredBy })
    )
  })

  it("starts every mode with the inputs entered in the editor", async () => {
    const deps = previewDeps()
    const inputs = { query: "V" }
    const target = { workflowId: "wf_preview", inputs, triggeredBy }
    await startWorkflowPreviewRun({ ...target, mode: "full" }, deps)
    await startWorkflowPreviewRun({ ...target, mode: "from-step", stepId: "n_set" }, deps)
    await startWorkflowPreviewRun({ ...target, mode: "single-step", stepId: "n_set" }, deps)
    const triggers = jest.mocked(deps.runWorkflow).mock.calls.map(([run]) => run.trigger.payload)
    expect(triggers).toEqual([inputs, inputs])
    expect(deps.runSingleNode).toHaveBeenCalledWith(expect.objectContaining({ inputs }))
  })

  it("lays a repro session's pins over the saved copy, for this run only", async () => {
    const saved = workflow({ pinData: { n_start: "saved", n_set: "saved" } })
    const deps = previewDeps({ getWorkflow: async () => saved })
    const target = { workflowId: "wf_preview", pinData: { n_set: "historical" }, triggeredBy }
    await startWorkflowPreviewRun({ ...target, mode: "full" }, deps)
    await startWorkflowPreviewRun({ ...target, mode: "single-step", stepId: "n_set" }, deps)
    const pinData = { n_start: "saved", n_set: "historical" }
    for (const start of [deps.runWorkflow, deps.runSingleNode]) {
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({ workflow: expect.objectContaining({ pinData }) })
      )
    }
    expect(saved.pinData).toEqual({ n_start: "saved", n_set: "saved" })
  })

  it("reports how the run ended to the process that started it", async () => {
    const ended: RunWorkflowResult = { runId: "run_preview", status: "succeeded" }
    const deps = previewDeps({
      runWorkflow: jest.fn(async (input) => {
        input.onPersisted?.(input.runId!)
        return ended
      }),
    })
    const run = await startWorkflowPreviewRun(
      { workflowId: "wf_preview", mode: "full", triggeredBy },
      deps
    )
    await expect(run.completion).resolves.toBe(ended)
  })

  it("refuses a workflow the Host does not have", async () => {
    const error = await rejection(
      startWorkflowPreviewRun(
        { workflowId: "wf_missing", mode: "full", triggeredBy },
        previewDeps({ getWorkflow: async () => undefined })
      )
    )
    expect(error.reason).toBe("workflow_not_found")
    expect(error.message.startsWith(WORKFLOW_RUN_REJECTED_SENTINEL)).toBe(true)
  })

  it.each(["single-step", "from-step"] as const)(
    "refuses to %s a step that only runs inside a loop",
    async (mode) => {
      const base = workflow()
      const at = { position: { x: 0, y: 0 } }
      const deps = previewDeps({
        getWorkflow: async () =>
          workflow({
            nodes: [
              ...base.nodes,
              {
                ...at,
                id: "n_loop",
                type: "flow.loop",
                typeVersion: 2,
                data: { label: "Loop", params: { mode: "times", times: 1 } },
              },
              {
                ...at,
                id: "n_body",
                type: "data.template",
                typeVersion: 1,
                parentId: "n_loop",
                data: { label: "Body", params: { template: "x" } },
              },
            ],
          }),
      })
      const refused = await rejection(
        startWorkflowPreviewRun(
          { workflowId: "wf_preview", mode, stepId: "n_body", triggeredBy },
          deps
        )
      )
      expect(refused.reason).toBe("step_in_loop")
    }
  )

  it("refuses an invalid graph and an unknown step before starting anything", async () => {
    const deps = previewDeps({
      getWorkflow: async () =>
        workflow({ edges: [{ id: "e1", source: "n_start", target: "n_ghost" }] }),
    })
    expect(
      (
        await rejection(
          startWorkflowPreviewRun({ workflowId: "wf_preview", mode: "full", triggeredBy }, deps)
        )
      ).reason
    ).toBe("workflow_invalid")
    expect(
      (
        await rejection(
          startWorkflowPreviewRun(
            { workflowId: "wf_preview", mode: "single-step", stepId: "n_ghost", triggeredBy },
            previewDeps()
          )
        )
      ).reason
    ).toBe("step_not_found")
    expect(
      (
        await rejection(
          startWorkflowPreviewRun(
            { workflowId: "wf_preview", mode: "from-step", triggeredBy },
            previewDeps()
          )
        )
      ).reason
    ).toBe("invalid_request")
    expect(deps.runWorkflow).not.toHaveBeenCalled()
  })

  it("hands back a run that ended before it was announced only when its row exists", async () => {
    const failed: RunWorkflowResult = {
      runId: "run_preview",
      status: "failed",
      error: { message: "concurrency limit" },
    }
    const recorded = previewDeps({
      runWorkflow: jest.fn(async () => failed),
      getRun: async () => ({ id: "run_preview" }) as WorkflowRunRow,
    })
    await expect(
      startWorkflowPreviewRun({ workflowId: "wf_preview", mode: "full", triggeredBy }, recorded)
    ).resolves.toMatchObject({ runId: "run_preview" })

    const unrecorded = previewDeps({ runWorkflow: jest.fn(async () => failed) })
    const error = await rejection(
      startWorkflowPreviewRun({ workflowId: "wf_preview", mode: "full", triggeredBy }, unrecorded)
    )
    expect(error.reason).toBe("run_not_started")
    expect(error.detail).toBe("concurrency limit")
  })
})

describe("triggerPublishedWorkflowRun", () => {
  const triggeredBy = { source: "api" as const, deviceId: "dev_phone" }

  function publishedDeps(overrides: Partial<PublishedWorkflowRunDeps>): PublishedWorkflowRunDeps {
    return {
      dispatchPlaced: jest.fn(),
      onTriggerFired: jest.fn(),
      ...overrides,
    }
  }

  it("answers a local admission with its run id while the run goes on", async () => {
    const deps = publishedDeps({
      dispatchPlaced: jest.fn((input) => {
        input.onAdmitted?.({ kind: "run", runId: "run_local" })
        return never()
      }),
    })
    await expect(
      triggerPublishedWorkflowRun({ workflowId: "wf_pub", triggeredBy }, deps)
    ).resolves.toEqual({ status: "admitted", runId: "run_local" })
    expect(deps.onTriggerFired).toHaveBeenCalledWith(
      expect.objectContaining({ workflowId: "wf_pub", kind: "trigger.manual" })
    )
    // The person who pressed Run answers from the device's own list.
    expect(deps.dispatchPlaced).toHaveBeenCalledWith(
      expect.objectContaining({ triggeredBy, attended: true })
    )
  })

  it("names the environment and the version the caller saw", async () => {
    const deps = publishedDeps({
      dispatchPlaced: jest.fn(async (input) => {
        input.onAdmitted?.({ kind: "run", runId: "run_local" })
        return { kind: "local" as const, runId: "run_local" }
      }),
    })
    await triggerPublishedWorkflowRun(
      { workflowId: "wf_pub", environment: "staging", versionId: "ver_1", triggeredBy },
      deps
    )
    expect(deps.dispatchPlaced).toHaveBeenCalledWith(
      expect.objectContaining({ environment: "staging", expectedVersionId: "ver_1" })
    )
  })

  it("reports a handoff to another Host, not a run id it does not have", async () => {
    const deps = publishedDeps({
      dispatchPlaced: jest.fn(async (input) => {
        input.onAdmitted?.({ kind: "handoff", dispatchId: "dispatch_1", targetRef: "host_b" })
        return never()
      }),
    })
    await expect(
      triggerPublishedWorkflowRun({ workflowId: "wf_pub", triggeredBy }, deps)
    ).resolves.toEqual({ status: "handed_off", dispatchId: "dispatch_1", targetRef: "host_b" })
  })

  it("refuses a workflow that is not deployed instead of reporting success", async () => {
    const deps = publishedDeps({
      dispatchPlaced: jest.fn(async () => {
        throw new WorkflowAdmissionError("deployment-not-found", "No active production deployment")
      }),
    })
    const error = await rejection(
      triggerPublishedWorkflowRun({ workflowId: "wf_pub", triggeredBy }, deps)
    )
    expect(error.reason).toBe("deployment-not-found")
    expect(parseWorkflowRunRejection(error.message)).toEqual({
      reason: "deployment-not-found",
      detail: "No active production deployment",
    })
    // The 422 detail the companion RPC carries has the sentinel trimmed off.
    expect(parseWorkflowRunRejection("deployment-not-found: gone")).toEqual({
      reason: "deployment-not-found",
      detail: "gone",
    })
    expect(parseWorkflowRunRejection("network down")).toBeNull()
  })
})

describe("listWorkflowRunEventsPage", () => {
  async function seedRun(status: WorkflowRunRow["status"]): Promise<void> {
    await getDb().workflowRuns.put({
      id: "run_remote",
      workflowId: "wf_preview",
      status,
      triggerKind: "trigger.manual",
      triggerPayload: {},
      startedAt: 1,
      workflowSnapshot: workflow(),
    })
    await appendEvents(
      ["run_started", "step_started", "step_completed"].map((type) => ({
        runId: "run_remote",
        type: type as "run_started",
        ...(type === "run_started" ? {} : { stepId: "n_set" }),
      }))
    )
  }

  it("answers an unknown run with an empty, finished page", async () => {
    await expect(listWorkflowRunEventsPage({ runId: "run_none" })).resolves.toEqual({
      run: null,
      events: [],
      nextSequence: 0,
      terminal: true,
    })
  })

  it("pages a run's events by sequence and says when a finished run is caught up", async () => {
    await seedRun("succeeded")
    const first = await listWorkflowRunEventsPage({ runId: "run_remote", limit: 2 })
    expect(first.run?.id).toBe("run_remote")
    expect(first.events.map((event) => event.type)).toEqual(["run_started", "step_started"])
    expect(first.terminal).toBe(false)
    const second = await listWorkflowRunEventsPage({
      runId: "run_remote",
      afterSequence: first.nextSequence,
      limit: 2,
    })
    expect(second.events.map((event) => event.type)).toEqual(["step_completed"])
    expect(second.terminal).toBe(true)
  })

  it("keeps a live run's stream open and refuses a missing run id", async () => {
    await seedRun("running")
    const page = await listWorkflowRunEventsPage({ runId: "run_remote" })
    expect(page.events).toHaveLength(3)
    expect(page.terminal).toBe(false)
    expect((await rejection(listWorkflowRunEventsPage({ runId: "" }))).reason).toBe(
      "invalid_request"
    )
  })
})

describe("publishWorkflowDraft", () => {
  const draft = workflow()
  const digest = workflowDefinitionDigest(draft)
  const publish = (input: Partial<Parameters<typeof publishWorkflowDraft>[0]> = {}) =>
    publishWorkflowDraft({ id: draft.id, definitionDigest: digest, ...input })

  beforeEach(async () => {
    await getDb().workflows.put({ ...draft, folderId: "root" })
  })

  it("publishes the draft the caller has, and answers what the workflow is published as", async () => {
    // The client's copy differs in nothing the author writes.
    const stored = (await getDb().workflows.get(draft.id))!
    const answer = await publish({
      definitionDigest: workflowDefinitionDigest({ ...stored, updatedAt: 12, createdAt: 3 }),
      versionName: "Baseline",
      releaseNotes: "First",
    })
    const row = (await getDb().workflows.get(draft.id))!
    expect(answer).toEqual({ published: row.published, interface: row.interface })
    const version = await getDb().workflowVersions.get(answer.published.versionId!)
    expect(version).toMatchObject({ versionName: "Baseline", releaseNotes: "First" })
  })

  it.each([
    ["a workflow this Host does not have", { id: "wf_gone" }, "workflow_not_found"],
    ["a draft other than the caller's", {}, "draft_changed"],
  ])("refuses %s", async (_, input, reason) => {
    await getDb().workflows.update(draft.id, { name: "Saved on the Host" })
    await expect(publish(input)).rejects.toMatchObject({
      name: "WorkflowRunRejectedError",
      reason,
    })
    expect(await getDb().workflowVersions.count()).toBe(0)
  })

  it("refuses a graph with errors, and says which", async () => {
    const broken = workflow({ edges: [{ id: "e1", source: "n_start", target: "n_gone" }] })
    await getDb().workflows.put({ ...broken, folderId: "root" })
    const stored = (await getDb().workflows.get(draft.id))!
    await expect(
      publish({ definitionDigest: workflowDefinitionDigest(stored) })
    ).rejects.toMatchObject({
      reason: "publish_blocked",
      detail: expect.stringContaining("n_gone"),
    })
  })
})

// Reconnecting after days away used to overwrite or delete whatever was there.
describe("a change a paired client made from what it last saw", () => {
  const SEEN = workflow({ name: "Seen", description: "Old", folderId: "root", tags: [] })
  const draftChanged = expect.objectContaining({
    name: "WorkflowRunRejectedError",
    reason: "draft_changed",
  })
  const stored = () => getDb().workflows.get(SEEN.id)
  const hostEdit = (changes: Partial<VisualWorkflow>) =>
    getDb().workflows.put({ ...SEEN, ...changes, updatedAt: 50 })

  beforeEach(async () => {
    mockUnsync.mockReset().mockResolvedValue(undefined)
    await getDb().workflows.put(SEEN)
  })

  it("is applied to that definition, whatever clock stamped it", async () => {
    await getDb().workflows.put({ ...SEEN, updatedAt: 99 })
    const baseDigests = [workflowDefinitionDigest(SEEN)]
    await expect(
      updateWorkflowForClient({ id: SEEN.id, changes: { name: "Mine" }, baseDigests })
    ).resolves.toMatchObject({ name: "Mine" })
  })

  it("is refused on another one, which stays as it is", async () => {
    await hostEdit({ name: "Theirs" })
    const mine = { ...SEEN, name: "Mine" }
    await expect(
      updateWorkflowForClient({
        id: SEEN.id,
        changes: mine,
        baseDigests: [workflowDefinitionDigest(SEEN)],
      })
    ).rejects.toEqual(draftChanged)
    expect(await stored()).toMatchObject({ name: "Theirs", updatedAt: 50 })
  })

  it("is applied once more when its answer was lost", async () => {
    const baseDigests = [workflowFieldsDigest(SEEN, ["name"])]
    const change = { id: SEEN.id, changes: { name: "Mine" }, baseDigests }
    await updateWorkflowForClient(change)
    await expect(updateWorkflowForClient(change)).resolves.toMatchObject({ name: "Mine" })
  })

  it("is held to the fields it changes, for a rename and for filing", async () => {
    await hostEdit({ description: "Theirs", tags: ["theirs"] })
    await expect(
      updateWorkflowForClient({
        id: SEEN.id,
        changes: { name: "Mine" },
        baseDigests: [workflowFieldsDigest(SEEN, ["name"])],
      })
    ).resolves.toMatchObject({ name: "Mine", description: "Theirs" })
    await expect(
      updateWorkflowForClient({
        id: SEEN.id,
        changes: { tags: ["mine"] },
        baseDigests: [workflowFieldsDigest(SEEN, ["tags"])],
      })
    ).rejects.toEqual(draftChanged)
    expect((await stored())?.tags).toEqual(["theirs"])
  })

  it("is taken from a client that does not say, and answers undefined for none", async () => {
    await hostEdit({ name: "Theirs" })
    const changes = { name: "Mine" }
    await expect(updateWorkflowForClient({ id: SEEN.id, changes })).resolves.toMatchObject(changes)
    await expect(updateWorkflowForClient({ id: "wf_gone", changes })).resolves.toBeUndefined()
  })

  it("does not delete another definition, or one that is live in more places", async () => {
    const seen = { baseDigests: [workflowDefinitionDigest(SEEN)], environments: [] }
    await hostEdit({ name: "Theirs" })
    await expect(deleteWorkflowForClient({ id: SEEN.id, ...seen })).rejects.toEqual(draftChanged)

    await getDb().workflows.put(SEEN)
    await getDb().workflowDeployments.put({
      id: "dep",
      accountId: getActiveAccountId(),
      workflowId: SEEN.id,
      environment: "production",
      status: "active",
    } as never)
    await expect(deleteWorkflowForClient({ id: SEEN.id, ...seen })).rejects.toMatchObject({
      reason: "deletion_scope_changed",
    })
    expect(await stored()).toBeDefined()

    await expect(
      deleteWorkflowForClient({ id: SEEN.id, ...seen, environments: ["production"] })
    ).resolves.toBeNull()
    expect(await stored()).toBeUndefined()
  })

  it("is deleted whatever it was, when the client does not say what it saw", async () => {
    await hostEdit({ name: "Theirs" })
    await expect(deleteWorkflowForClient({ id: SEEN.id })).resolves.toBeNull()
    expect(await stored()).toBeUndefined()
  })

  it("says what a delete left behind, and asked again only clears that", async () => {
    mockUnsync.mockRejectedValueOnce(new Error("daemon unavailable"))
    const request = {
      id: SEEN.id,
      baseDigests: [workflowDefinitionDigest(SEEN)],
      environments: [],
    }
    await expect(deleteWorkflowForClient(request)).resolves.toEqual({
      uncleared: "daemon unavailable",
    })
    expect(await stored()).toBeUndefined()
    await expect(deleteWorkflowForClient(request)).resolves.toBeNull()
    expect(mockUnsync).toHaveBeenCalledTimes(2)
  })
})
