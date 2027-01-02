import { WorkflowRunRejectedError } from "./run-rejection"
import type { FreshWorkflowRead } from "@/types/modules/ports/fresh-workflows"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { workflowDefinitionDigest } from "./definition"
import {
  runWorkflowFromLibrary,
  shownRunSource,
  startLibraryRun,
  type LibraryRunDeps,
  type LibraryRunTarget,
} from "./library-run"

const published = { versionId: "ver_1", deploymentId: "dep_1" } as never

/** The stored row of the unpublished workflow these tests run. */
const fresh = { id: "wf_1", name: "Draft", nodes: [] } as unknown as VisualWorkflow
const ready = (workflow: VisualWorkflow): FreshWorkflowRead => ({
  status: "ready",
  workflow,
  dormantSteps: 0,
})
const digestOf = (workflow: LibraryRunTarget) =>
  workflowDefinitionDigest(workflow as VisualWorkflow)

function deps(overrides: Partial<LibraryRunDeps> = {}) {
  return {
    authority: jest.fn((): "local" | "host" => "host"),
    askInputs: jest.fn(
      async (_request: { name: string }): Promise<Record<string, unknown> | undefined> => ({
        query: "V",
      })
    ),
    enqueueUnlessQueued: jest.fn(async () => ({ row: {} as never, alreadyQueued: false })),
    triggerPublished: jest.fn(async () => ({ status: "admitted" as const, runId: "run_pub" })),
    startPreview: jest.fn(async () => ({ runId: "run_preview" })),
    loadFresh: jest.fn(async (): Promise<FreshWorkflowRead> => ready(fresh)),
    getRun: jest.fn(async () => undefined),
    ...overrides,
  } satisfies LibraryRunDeps
}

describe("runWorkflowFromLibrary on a paired phone", () => {
  it("queues a published workflow's run for the Host", async () => {
    const d = deps()
    await expect(
      runWorkflowFromLibrary({ id: "wf_1", name: "Digest", nodes: [], published }, d)
    ).resolves.toEqual({ status: "queued" })
    expect(d.enqueueUnlessQueued).toHaveBeenCalledWith({
      command: "workflow_trigger_manual",
      payload: { workflowId: "wf_1", versionId: "ver_1" },
      label: "Digest",
    })
    expect(d.triggerPublished).not.toHaveBeenCalled()
  })

  it("says a run is already waiting instead of stacking another", async () => {
    const d = deps({
      enqueueUnlessQueued: jest.fn(async () => ({ row: {} as never, alreadyQueued: true })),
    })
    await expect(
      runWorkflowFromLibrary({ id: "wf_1", name: "Digest", nodes: [], published }, d)
    ).resolves.toEqual({ status: "already-queued" })
  })

  // The Host would only refuse it; the phone used to say "queued" anyway.
  it("does not queue a workflow that is not published", async () => {
    const d = deps()
    await expect(
      runWorkflowFromLibrary({ id: "wf_1", name: "Draft", nodes: [] }, d)
    ).resolves.toEqual({
      status: "not-published",
    })
    expect(d.enqueueUnlessQueued).not.toHaveBeenCalled()
  })
})

describe("runWorkflowFromLibrary on a standalone phone", () => {
  const local = () => deps({ authority: () => "local" })

  it("runs the published deployment here and answers with the run", async () => {
    const d = local()
    await expect(
      runWorkflowFromLibrary({ id: "wf_1", name: "Digest", nodes: [], published }, d)
    ).resolves.toEqual({ status: "started", workflowId: "wf_1", runId: "run_pub" })
    expect(d.triggerPublished).toHaveBeenCalledWith({
      workflowId: "wf_1",
      versionId: "ver_1",
      triggeredBy: { source: "ui" },
    })
    expect(d.enqueueUnlessQueued).not.toHaveBeenCalled()
  })

  it("previews the saved draft of an unpublished workflow, like the desktop library", async () => {
    const d = local()
    await expect(
      runWorkflowFromLibrary({ id: "wf_1", name: "Draft", nodes: [] }, d)
    ).resolves.toEqual({
      status: "started",
      workflowId: "wf_1",
      runId: "run_preview",
    })
    expect(d.startPreview).toHaveBeenCalledWith(
      {
        workflowId: "wf_1",
        mode: "full",
        definitionDigest: digestOf(fresh),
        triggeredBy: { source: "ui" },
      },
      { getWorkflow: expect.any(Function) }
    )
  })

  it("reports a handoff to another Host and an admission refusal", async () => {
    const handedOff = deps({
      authority: () => "local",
      triggerPublished: jest.fn(async () => ({
        status: "handed_off" as const,
        dispatchId: "dsp_1",
        targetRef: "host-b",
      })),
    })
    await expect(
      runWorkflowFromLibrary({ id: "wf_1", name: "Digest", nodes: [], published }, handedOff)
    ).resolves.toEqual({ status: "handed-off", targetRef: "host-b" })

    const refused = deps({
      authority: () => "local",
      triggerPublished: jest.fn(async () => {
        throw new WorkflowRunRejectedError("input-schema-violation", "missing field q")
      }),
    })
    await expect(
      runWorkflowFromLibrary({ id: "wf_1", name: "Digest", nodes: [], published }, refused)
    ).resolves.toEqual({
      status: "refused",
      reason: "input-schema-violation",
      detail: "missing field q",
    })

    const broken = deps({
      authority: () => "local",
      triggerPublished: jest.fn(async () => {
        throw new Error("database closed")
      }),
    })
    await expect(
      runWorkflowFromLibrary({ id: "wf_1", name: "Digest", nodes: [], published }, broken)
    ).rejects.toThrow("database closed")
  })
})

describe("runWorkflowFromLibrary with declared start inputs", () => {
  const inputSchema = { type: "object", properties: { query: { type: "string" } } }
  const live = { id: "wf_1", name: "Digest", nodes: [], published, interface: { inputSchema } }
  const draft = {
    id: "wf_1",
    name: "Draft",
    nodes: [{ type: "trigger.manual", data: { params: { inputSchema } } }] as never,
  }

  it("asks for them and sends them with the queued run", async () => {
    const d = deps()
    await expect(runWorkflowFromLibrary(live, d)).resolves.toEqual({ status: "queued" })
    expect(d.askInputs).toHaveBeenCalledWith({ name: "Digest", schema: inputSchema })
    expect(d.enqueueUnlessQueued).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: { workflowId: "wf_1", versionId: "ver_1", input: { query: "V" } },
      })
    )
  })

  it("hands them to a run on a standalone phone, published or not", async () => {
    const d = deps({ authority: () => "local" })
    await runWorkflowFromLibrary(live, d)
    expect(d.triggerPublished).toHaveBeenCalledWith(
      expect.objectContaining({ workflowId: "wf_1", input: { query: "V" } })
    )
    await runWorkflowFromLibrary(draft, d)
    expect(d.startPreview).toHaveBeenCalledWith(
      expect.objectContaining({ workflowId: "wf_1", inputs: { query: "V" } }),
      expect.anything()
    )
  })

  it("starts nothing when the form is closed", async () => {
    for (const authority of ["host", "local"] as const) {
      const d = deps({ authority: () => authority, askInputs: jest.fn(async () => undefined) })
      await expect(runWorkflowFromLibrary(live, d)).resolves.toEqual({ status: "cancelled" })
      expect(d.enqueueUnlessQueued).not.toHaveBeenCalled()
      expect(d.triggerPublished).not.toHaveBeenCalled()
    }
  })

  it("does not ask for a run that cannot be queued, or when nothing is declared", async () => {
    const d = deps()
    await expect(runWorkflowFromLibrary(draft, d)).resolves.toEqual({ status: "not-published" })
    await runWorkflowFromLibrary({ ...live, interface: {} }, d)
    expect(d.askInputs).not.toHaveBeenCalled()
    expect(d.enqueueUnlessQueued).toHaveBeenCalledWith(
      expect.objectContaining({ payload: { workflowId: "wf_1", versionId: "ver_1" } })
    )
  })
})

describe("startLibraryRun runs what the person saw (W04, W05, W07)", () => {
  const here = (over: Partial<LibraryRunDeps> = {}) => deps({ authority: () => "local", ...over })
  const workflow = { id: "wf_1", name: "Digest" }
  const live = { kind: "published", versionId: "ver_1" } as const

  it.each(["deployment-changed", "deployment-not-found"])(
    "answers that it changed when admission says %s",
    async (reason) => {
      const d = here({
        triggerPublished: jest.fn(async () => {
          throw new WorkflowRunRejectedError(reason, "gone")
        }),
      })
      await expect(startLibraryRun({ workflow, source: live }, d)).resolves.toEqual({
        status: "changed",
      })
      expect(d.startPreview).not.toHaveBeenCalled()
    }
  )

  it("does not run a draft that was saved again or published since", async () => {
    const source = { kind: "draft", definitionDigest: "old" } as const
    const saved = here({
      startPreview: jest.fn(async () => {
        throw new WorkflowRunRejectedError("draft_changed", "another definition")
      }),
    })
    await expect(startLibraryRun({ workflow, source }, saved)).resolves.toEqual({
      status: "changed",
    })
    const nowPublished = here({
      loadFresh: async () => ready({ ...fresh, published: { at: 1, toolName: "d" } }),
    })
    await expect(startLibraryRun({ workflow, source }, nowPublished)).resolves.toEqual({
      status: "changed",
    })
    expect(nowPublished.startPreview).not.toHaveBeenCalled()
  })

  it("passes the environment on, and never queues another one than production", async () => {
    const staging = { ...live, environment: "staging" } as const
    const d = here()
    await startLibraryRun({ workflow, source: staging }, d)
    expect(d.triggerPublished).toHaveBeenCalledWith(
      expect.objectContaining({ environment: "staging", versionId: "ver_1" })
    )
    const paired = deps()
    await expect(startLibraryRun({ workflow, source: staging }, paired)).resolves.toEqual({
      status: "not-published",
    })
    expect(paired.enqueueUnlessQueued).not.toHaveBeenCalled()
  })

  it("tells a run that waits for a slot from one that started", async () => {
    const d = here({
      getRun: jest.fn(async () => ({ status: "pending", queuedAt: 5 }) as never),
    })
    await expect(startLibraryRun({ workflow, source: live }, d)).resolves.toEqual({
      status: "started",
      workflowId: "wf_1",
      runId: "run_pub",
      waiting: true,
    })
  })

  it("runs what a playbook compiles to now, and nothing it cannot", async () => {
    const compiled = { ...fresh, derivedFrom: { kind: "playbook", skillId: "review" } } as never
    expect(shownRunSource(compiled)).toEqual({ kind: "draft" })
    const startPreview = jest.fn(async () => ({ runId: "run_preview" }))
    const d = here({ loadFresh: async () => ready(compiled), startPreview })
    await startLibraryRun({ workflow, source: { kind: "draft" }, ignorePins: true }, d)
    const [input, overrides] = startPreview.mock.calls[0] as unknown as [
      { ignorePins?: true },
      { getWorkflow: () => Promise<unknown> },
    ]
    expect(input.ignorePins).toBe(true)
    await expect(overrides.getWorkflow()).resolves.toBe(compiled)

    const outcomes: [FreshWorkflowRead, unknown][] = [
      [{ status: "not-found" }, { status: "missing" }],
      [
        { status: "source-unavailable", workflow: compiled },
        { status: "source-unavailable", skillId: "review" },
      ],
      [
        { status: "ready", workflow: compiled, dormantSteps: 1 },
        { status: "dormant", count: 1 },
      ],
    ]
    for (const [loaded, outcome] of outcomes) {
      const blocked = here({ loadFresh: async () => loaded })
      await expect(
        startLibraryRun({ workflow, source: { kind: "draft" } }, blocked)
      ).resolves.toEqual(outcome)
      expect(blocked.startPreview).not.toHaveBeenCalled()
    }
  })
})
