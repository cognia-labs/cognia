import "fake-indexeddb/auto"
import {
  dispatchTrigger,
  installTriggerBridge,
  isTriggerEvent,
  type TriggerBridgeInstallDeps,
} from "./trigger-bridge"
import { resetWorkflowCronCatchupForTest, settleWorkflowCronReplaysForTest } from "./cron-catchup"
import { WorkflowAdmissionError } from "./execution-authority"
import {
  dispatchPlacedWorkflowTrigger,
  type DispatchPlacedWorkflowTriggerInput,
} from "./placed-trigger"
import { createFileWatchRuns } from "./file-watch-runs"
import type { FileWatchStatus } from "./tauri-bridge"
import { fileWatchStatusOf, getWorkflowTriggerHealth } from "./trigger-registration-health"
import { webhookAdmissionAck } from "./webhook-admission"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflow, listWorkflowRuns } from "@/lib/db/workflows"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type TriggerEvent,
} from "@cognia/plugin-contract/types/workflow/visual"

jest.setTimeout(15_000)

const dbFixture = createDbTestFixture()

beforeAll(() => dbFixture.initialize())
beforeEach(() => {
  resetWorkflowCronCatchupForTest()
  return dbFixture.restore()
})
afterAll(() => dbFixture.dispose())

describe("isTriggerEvent", () => {
  it("accepts a well-formed event", () => {
    expect(
      isTriggerEvent({
        workflowId: "wf",
        kind: "trigger.cron",
        payload: {},
        originAt: 1,
      })
    ).toBe(true)
  })

  it.each([
    ["null", null],
    ["string", "wf"],
    ["missing workflowId", { kind: "trigger.cron", originAt: 0 }],
    ["missing kind", { workflowId: "wf", originAt: 0 }],
    ["missing originAt", { workflowId: "wf", kind: "trigger.cron" }],
    ["non-numeric originAt", { workflowId: "wf", kind: "trigger.cron", originAt: "x" }],
    ["non-string triggerId", { workflowId: "wf", kind: "trigger.cron", triggerId: 7, originAt: 0 }],
    [
      "non-string occurrenceKey",
      { workflowId: "wf", kind: "trigger.webhook", occurrenceKey: 7, originAt: 0 },
    ],
  ])("rejects %s", (_label, value) => {
    expect(isTriggerEvent(value as unknown)).toBe(false)
  })
})

/** Everything an install needs besides the trigger subscription under test. */
function installDeps(patch: Partial<TriggerBridgeInstallDeps> = {}) {
  const fileWatchRuns = {
    take: jest.fn(async (..._args: unknown[]) => undefined),
    onStatus: jest.fn(),
    dispose: jest.fn(),
  }
  const stopStatuses = jest.fn()
  const deps: TriggerBridgeInstallDeps = {
    listen: jest.fn(async () => jest.fn()),
    listenFileWatches: jest.fn(async () => stopStatuses),
    dispatch: jest.fn() as never,
    fileWatchRuns: () => fileWatchRuns as never,
    ...patch,
  }
  return { deps, fileWatchRuns, stopStatuses }
}

describe("installTriggerBridge file watches", () => {
  it("hands a file watch's occurrences over with the dispatch, and no others", async () => {
    let subscriber: ((raw: unknown) => unknown) | undefined
    const { deps, fileWatchRuns } = installDeps({
      listen: async (handler) => {
        subscriber = handler
        return () => undefined
      },
    })
    await installTriggerBridge(deps)
    const event = {
      workflowId: "wf1",
      kind: "trigger.file.watch",
      triggerId: "t1",
      payload: {},
      originAt: 1,
      occurrenceKey: "o1",
    } satisfies TriggerEvent
    await subscriber?.(event)
    expect(fileWatchRuns.take).toHaveBeenCalledWith(event, deps.dispatch)
    expect(deps.dispatch).not.toHaveBeenCalled()
    await subscriber?.({ ...event, kind: "trigger.cron" })
    expect(deps.dispatch).toHaveBeenCalledTimes(1)
    expect(fileWatchRuns.take).toHaveBeenCalledTimes(1)
  })

  it("keeps what a watch says about itself and follows the run it names", async () => {
    let onStatus: ((status: FileWatchStatus) => void) | undefined
    const { deps, fileWatchRuns, stopStatuses } = installDeps({
      listenFileWatches: async (handler) => {
        onStatus = handler
        return stopStatuses
      },
    })
    const off = await installTriggerBridge(deps)
    const status: FileWatchStatus = {
      workflowId: "wf1",
      triggerId: "t1",
      root: "/r",
      runId: "r1",
      problem: { code: "events-lost", since: 5 },
    }
    onStatus?.(status)
    expect(fileWatchRuns.onStatus).toHaveBeenCalledWith(status)
    expect(fileWatchStatusOf("wf1", "t1")).toBe(status)
    off()
    expect(stopStatuses).toHaveBeenCalledTimes(1)
    expect(fileWatchRuns.dispose).toHaveBeenCalledTimes(1)
  })
})

describe("installTriggerBridge", () => {
  it("discards malformed frames, dispatches valid frames, and disposes the listener", async () => {
    let subscriber: ((raw: unknown) => void) | undefined
    const dispose = jest.fn()
    const listen = jest.fn(async (handler: (raw: unknown) => void) => {
      subscriber = handler
      return dispose
    })
    const dispatch = jest.fn().mockResolvedValue(undefined)
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const event: TriggerEvent = {
      workflowId: "workflow-1",
      kind: "trigger.cron",
      payload: {},
      originAt: 1,
    }

    const off = await installTriggerBridge(installDeps({ listen, dispatch }).deps)
    await subscriber?.(null)
    await subscriber?.(event)
    off()

    expect(warn).toHaveBeenCalledWith("workflow trigger bridge: discarding malformed event", null)
    expect(dispatch).toHaveBeenCalledWith(event)
    expect(dispose).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it("contains listener dispatch failures", async () => {
    let subscriber: ((raw: unknown) => void) | undefined
    const listen = jest.fn(async (handler: (raw: unknown) => void) => {
      subscriber = handler
      return jest.fn()
    })
    const dispatch = jest.fn().mockRejectedValue("offline")
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined)

    await installTriggerBridge(installDeps({ listen, dispatch }).deps)
    await subscriber?.({
      workflowId: "workflow-1",
      kind: "trigger.webhook",
      payload: {},
      originAt: 1,
    })

    expect(error).toHaveBeenCalledWith(
      "workflow trigger bridge: dispatch failed",
      expect.objectContaining({ workflowId: "workflow-1", error: "offline" })
    )
    error.mockRestore()
  })
})

describe("dispatchTrigger", () => {
  it("routes the canonical trigger ingress through placement with a durable key", async () => {
    const dispatchPlaced = jest
      .fn()
      .mockResolvedValue({ kind: "remote", dispatchId: "dispatch-1", targetRef: "cloud-a" })
    const trigger: TriggerEvent = {
      workflowId: "workflow-remote",
      kind: "trigger.cron",
      triggerId: "cron-1",
      payload: { scheduledAt: 100 },
      originAt: 100,
    }

    await dispatchTrigger(trigger, { triggeredBy: { source: "schedule" } }, { dispatchPlaced })

    expect(dispatchPlaced).toHaveBeenCalledWith(
      expect.objectContaining({
        event: trigger,
        triggeredBy: { source: "schedule" },
        idempotencyKey: expect.any(String),
      })
    )
  })

  it("keys a webhook on its delivery id, and leaves one without an id unkeyed", async () => {
    const dispatchPlaced = jest.fn().mockResolvedValue({ kind: "local" })
    const base: TriggerEvent = {
      workflowId: "workflow-hook",
      kind: "trigger.webhook",
      triggerId: "hook-1",
      payload: {},
      originAt: 1_700_000_000_100,
    }

    await dispatchTrigger(base, undefined, { dispatchPlaced })
    await dispatchTrigger({ ...base, originAt: 1_700_000_000_200 }, undefined, { dispatchPlaced })
    await dispatchTrigger({ ...base, occurrenceKey: "guid-1" }, undefined, { dispatchPlaced })

    const keys = dispatchPlaced.mock.calls.map(([input]) => input.idempotencyKey)
    // Same second, no delivery id: two runs, neither able to absorb the other.
    expect(keys[0]).toBeUndefined()
    expect(keys[1]).toBeUndefined()
    expect(keys[2]).toBe("trg:workflow-hook:hook-1:occ:guid-1")
  })

  it("propagates unexpected placement failures for triggers without an embedded id", async () => {
    const dispatchPlaced = jest.fn().mockRejectedValue(new Error("placement unavailable"))

    await expect(
      dispatchTrigger(
        {
          workflowId: "workflow-error",
          kind: "trigger.webhook",
          payload: "legacy-non-object" as never,
          originAt: 100,
        },
        undefined,
        { dispatchPlaced }
      )
    ).rejects.toThrow("placement unavailable")
  })

  it("runs a workflow from its real cron trigger node", async () => {
    const wf = await createWorkflow({
      name: "cron workflow",
      nodes: [
        {
          id: "n_cron",
          type: "trigger.cron",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "cron", params: { cron: "* * * * *" } },
        },
        {
          id: "n_set",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: { label: "set", params: { variable: "x", value: 1 } },
        },
      ],
      edges: [{ id: "e1", source: "n_cron", target: "n_set" }],
    })
    await publishWorkflow(wf.id, 1)

    await dispatchTrigger({
      workflowId: wf.id,
      kind: "trigger.cron",
      payload: { triggerId: "n_cron" },
      originAt: Date.now(),
    })

    const [run] = await listWorkflowRuns({ workflowId: wf.id })
    expect(run.status).toBe("succeeded")
  })

  it("activates only the trigger node identified by a legacy Rust payload", async () => {
    const wf = await createWorkflow({
      name: "multi-trigger workflow",
      nodes: [
        {
          id: "n_cron",
          type: "trigger.cron",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "cron", params: { cron: "* * * * *" } },
        },
        {
          id: "n_other_cron",
          type: "trigger.cron",
          typeVersion: 1,
          position: { x: 0, y: 200 },
          data: { label: "other cron", params: { cron: "0 * * * *" } },
        },
        {
          id: "n_cron_out",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: { label: "cron output", params: { variable: "branch", value: "cron" } },
        },
        {
          id: "n_other_cron_out",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 200, y: 200 },
          data: { label: "other output", params: { variable: "branch", value: "other" } },
        },
      ],
      edges: [
        { id: "e_cron", source: "n_cron", target: "n_cron_out" },
        { id: "e_other", source: "n_other_cron", target: "n_other_cron_out" },
      ],
    })
    await publishWorkflow(wf.id, 1)

    await dispatchTrigger({
      workflowId: wf.id,
      kind: "trigger.cron",
      payload: { triggerId: "n_cron" },
      originAt: Date.now(),
    })

    const [run] = await listWorkflowRuns({ workflowId: wf.id })
    expect(run.output).toEqual({ variable: "branch", value: "cron" })
    expect(run.triggerId).toBe("n_cron")
  })

  it("ignores a stale trigger id instead of running another workflow root", async () => {
    const wf = await createWorkflow({
      name: "stale trigger workflow",
      nodes: [
        {
          id: "n_cron",
          type: "trigger.cron",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "cron", params: { cron: "* * * * *" } },
        },
      ],
      edges: [],
    })
    await publishWorkflow(wf.id, 1)

    await dispatchTrigger({
      workflowId: wf.id,
      kind: "trigger.cron",
      triggerId: "n_deleted",
      payload: {},
      originAt: Date.now(),
    })

    expect(await listWorkflowRuns({ workflowId: wf.id })).toEqual([])
  })

  it("runs the workflow when the id resolves", async () => {
    const wf = await createWorkflow({
      name: "x",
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
          data: { label: "set", params: { variable: "x", value: 1 } },
        },
      ],
      edges: [{ id: "e1", source: "n_start", target: "n_set" }],
    })
    await publishWorkflow(wf.id, 1)
    const trigger: TriggerEvent = {
      workflowId: wf.id,
      kind: "trigger.cron",
      payload: { firedAt: 0 },
      originAt: Date.now(),
    }
    await dispatchTrigger(trigger)
    const runs = await getDb().workflowRuns.toArray()
    expect(runs.length).toBe(1)
    expect(runs[0].workflowId).toBe(wf.id)
    expect(runs[0].triggerKind).toBe("trigger.cron")
    expect(runs[0].status).toBe("succeeded")
  })

  it("persists opts.triggeredBy onto the run row (ADR-0060)", async () => {
    const wf = await createWorkflow({
      name: "x",
      nodes: [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
      ],
      edges: [],
    })
    await publishWorkflow(wf.id, 1)
    await dispatchTrigger(
      { workflowId: wf.id, kind: "trigger.manual", payload: {}, originAt: Date.now() },
      { triggeredBy: { source: "api", deviceId: "dev-42" } }
    )
    const runs = await getDb().workflowRuns.toArray()
    expect(runs.length).toBe(1)
    expect(runs[0].triggeredBy).toEqual({ source: "api", deviceId: "dev-42" })
    expect(runs[0].triggeredBySource).toBe("api")
  })

  it("records an automatic trigger occurrence as source trigger, not ui (WF-22)", async () => {
    const wf = await createWorkflow({
      name: "cron origin",
      nodes: [
        {
          id: "n_cron",
          type: "trigger.cron",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "cron", params: { cron: "* * * * *" } },
        },
      ],
      edges: [],
    })
    await publishWorkflow(wf.id, 1)
    await dispatchTrigger({
      workflowId: wf.id,
      kind: "trigger.cron",
      triggerId: "n_cron",
      payload: {},
      originAt: 5,
    })
    const [run] = await getDb().workflowRuns.toArray()
    expect(run.triggeredBy).toEqual({ source: "trigger" })
    expect(run.triggeredBySource).toBe("trigger")
  })

  it("fails a risky ungated node closed on an automatic trigger instead of waiting (WF-22)", async () => {
    const wf = await createWorkflow({
      name: "risky cron",
      nodes: [
        {
          id: "n_cron",
          type: "trigger.cron",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "cron", params: { cron: "* * * * *" } },
        },
        {
          id: "n_send",
          type: "action.connector.send",
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: {
            label: "send",
            params: { adapterId: "lark", conversationKey: "c", content: "hi" },
          },
        },
      ],
      edges: [{ id: "e1", source: "n_cron", target: "n_send" }],
    })
    await getDb().workflows.update(wf.id, {
      settings: { ...(await getDb().workflows.get(wf.id))!.settings, riskGating: true },
    })
    await publishWorkflow(wf.id, 1)
    await dispatchTrigger({
      workflowId: wf.id,
      kind: "trigger.cron",
      triggerId: "n_cron",
      payload: {},
      originAt: 6,
    })
    const [run] = await getDb().workflowRuns.toArray()
    expect(run.status).toBe("failed")
    expect(run.error?.message).toContain("source=trigger")
    expect(await getDb().workflowWaitpoints.count()).toBe(0)
  })

  it("preserves trigger binding and origin time on the run", async () => {
    const wf = await createWorkflow({
      name: "bound trigger",
      nodes: [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
      ],
      edges: [],
    })
    await publishWorkflow(wf.id, 1)

    await dispatchTrigger({
      workflowId: wf.id,
      kind: "trigger.manual",
      payload: {},
      originAt: 1234,
      binding: {
        adapterId: "lark",
        sessionId: "session-1",
        conversationKey: "chat-1",
        sourceMessageId: "message-1",
      },
    })

    const [run] = await listWorkflowRuns({ workflowId: wf.id })
    expect(run.triggerBinding).toEqual({
      adapterId: "lark",
      sessionId: "session-1",
      conversationKey: "chat-1",
      sourceMessageId: "message-1",
    })
    expect((run as typeof run & { triggerOriginAt?: number }).triggerOriginAt).toBe(1234)
  })

  it("fires the onWorkflowTriggerFired plugin hook before running", async () => {
    const wf = await createWorkflow({
      name: "x",
      nodes: [
        {
          id: "n_start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
      ],
      edges: [],
    })
    await publishWorkflow(wf.id, 1)
    const spy = jest.spyOn(getPluginEventHooks(), "dispatchWorkflowTriggerFired")
    const payload = { firedAt: 7 }
    await dispatchTrigger({ workflowId: wf.id, kind: "trigger.cron", payload, originAt: 1 })
    expect(spy).toHaveBeenCalledWith(wf.id, "trigger.cron", payload)
    spy.mockRestore()
  })

  it.each([
    ["here", undefined, { kind: "run", runId: expect.any(String) }],
    [
      "on another Host",
      { mode: "pinned", ref: "other-host" },
      { kind: "handoff", dispatchId: expect.any(String), targetRef: "other-host" },
    ],
  ] as const)(
    "fires the hook once for an occurrence that runs %s",
    async (_label, runOn, receipt) => {
      const wf = await createWorkflow({
        name: "hook",
        nodes: [
          {
            id: "trg_hook",
            type: "trigger.webhook",
            typeVersion: 1,
            position: { x: 0, y: 0 },
            data: { label: "hook", params: { path: "hook" } },
          },
        ],
        edges: [],
        settings: { ...DEFAULT_WORKFLOW_SETTINGS, ...(runOn ? { runOn } : {}) },
      })
      await publishWorkflow(wf.id, 1)
      const spy = jest.spyOn(getPluginEventHooks(), "dispatchWorkflowTriggerFired")
      const event: TriggerEvent = {
        workflowId: wf.id,
        kind: "trigger.webhook",
        triggerId: "trg_hook",
        payload: {},
        originAt: 1,
        occurrenceKey: "delivery-1",
      }
      const first = await dispatchTrigger(event)
      const again = await dispatchTrigger({ ...event, originAt: 2 })
      expect(first).toEqual({ kind: "admitted", receipt })
      expect(again).toEqual({
        kind: "admitted",
        receipt: { ...(first as { receipt: object }).receipt, reused: true },
      })
      expect(spy).toHaveBeenCalledTimes(1)
      spy.mockRestore()
    }
  )

  it("runs a file-watch occurrence once, also when it is offered to a later process", async () => {
    const wf = await createWorkflow({
      name: "watch",
      nodes: [
        {
          id: "watch",
          type: "trigger.file.watch",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "watch", params: { root: "/repo" } },
        },
      ],
      edges: [],
    })
    await publishWorkflow(wf.id, 1)
    const event: TriggerEvent = {
      workflowId: wf.id,
      kind: "trigger.file.watch",
      triggerId: "watch",
      payload: {},
      originAt: 1,
      occurrenceKey: "file-watch:1",
    }
    const answers: unknown[] = []
    for (let process = 0; process < 2; process += 1) {
      const runs = createFileWatchRuns({
        ack: async (_workflowId, _triggerId, answer) => void answers.push(answer),
        waitForEnd: async () => new Promise(() => undefined),
        readWrites: async () => [],
      })
      await runs.take(event, dispatchTrigger)
      runs.dispose()
    }
    const [run, ...others] = await listWorkflowRuns({ workflowId: wf.id })
    expect(others).toEqual([])
    const admitted = { state: "admitted", occurrenceKey: "file-watch:1", runId: run.id }
    expect(answers).toEqual([admitted, admitted])
  })

  it("says that a workflow with no published version ran nothing", async () => {
    const trigger: TriggerEvent = {
      workflowId: "wf_does_not_exist",
      kind: "trigger.cron",
      payload: {},
      originAt: Date.now(),
    }
    await expect(dispatchTrigger(trigger)).resolves.toEqual({
      kind: "ignored",
      reason: "not-deployed",
    })
    const runs = await getDb().workflowRuns.toArray()
    expect(runs).toEqual([])
  })
})

describe("dispatchTrigger webhook admission receipts (WF-08)", () => {
  async function publishedWebhookWorkflow() {
    const wf = await createWorkflow({
      name: "hook",
      nodes: [
        {
          id: "n_hook",
          type: "trigger.webhook",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "hook", params: { path: "hook" } },
        },
      ],
      edges: [],
    })
    await publishWorkflow(wf.id, 1)
    return wf
  }

  function hookEvent(
    workflowId: string,
    admissionId: string,
    occurrenceKey?: string
  ): TriggerEvent {
    return {
      workflowId,
      kind: "trigger.webhook",
      triggerId: "n_hook",
      originAt: 10,
      ...(occurrenceKey ? { occurrenceKey } : {}),
      payload: { method: "POST", path: "hook", body: {}, admissionId },
    }
  }

  function depsWith(respond: jest.Mock) {
    return {
      dispatchPlaced: dispatchPlacedWorkflowTrigger,
      admissionAck: (event: TriggerEvent) => webhookAdmissionAck(event, respond),
    }
  }

  it("acknowledges the reserved run id before the run finishes", async () => {
    const wf = await publishedWebhookWorkflow()
    const respond = jest.fn().mockResolvedValue(true)
    await dispatchTrigger(hookEvent(wf.id, "wha_1"), undefined, depsWith(respond))
    const [run] = await getDb().workflowRuns.toArray()
    expect(respond).toHaveBeenCalledTimes(1)
    expect(respond).toHaveBeenCalledWith("wha_1", {
      status: 202,
      body: "",
      headers: { "x-cognia-run-id": run.id, "x-cognia-delivery": "no-id" },
    })
  })

  it("acknowledges a redelivery with the same delivery id with the same run", async () => {
    const wf = await publishedWebhookWorkflow()
    const respond = jest.fn().mockResolvedValue(true)
    await dispatchTrigger(hookEvent(wf.id, "wha_1", "delivery-1"), undefined, depsWith(respond))
    await dispatchTrigger(hookEvent(wf.id, "wha_2", "delivery-1"), undefined, depsWith(respond))
    const runs = await getDb().workflowRuns.toArray()
    expect(runs).toHaveLength(1)
    expect(respond.mock.calls.map(([id, reply]) => [id, reply.headers["x-cognia-run-id"]])).toEqual(
      [
        ["wha_1", runs[0].id],
        ["wha_2", runs[0].id],
      ]
    )
  })

  it("returns a refusal to the sender instead of a success when the workflow is not deployed", async () => {
    const respond = jest.fn().mockResolvedValue(true)
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    await dispatchTrigger(hookEvent("wf_missing", "wha_9"), undefined, depsWith(respond))
    warn.mockRestore()
    expect(respond).toHaveBeenCalledTimes(1)
    const [id, reply] = respond.mock.calls[0]
    expect(id).toBe("wha_9")
    expect(reply.status).toBe(404)
    expect(JSON.parse(reply.body).code).toBe("deployment-not-found")
    expect(await getDb().workflowRuns.count()).toBe(0)
  })

  it("sends nothing for an event that did not come from a held webhook request", async () => {
    const wf = await publishedWebhookWorkflow()
    const respond = jest.fn().mockResolvedValue(true)
    const event = hookEvent(wf.id, "wha_x")
    await dispatchTrigger(
      { ...event, payload: { method: "POST", path: "hook", body: {} } },
      undefined,
      depsWith(respond)
    )
    expect(respond).not.toHaveBeenCalled()
  })
})

describe("dispatchTrigger cron slots", () => {
  const SLOT = Date.UTC(2027, 5, 1, 9)
  const MINUTE = 60_000

  async function publishCron(params: Record<string, unknown> = {}) {
    const wf = await createWorkflow({
      name: "Live cron",
      nodes: [
        {
          id: "trg_cron",
          type: "trigger.cron",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "Cron", params: { cron: "* * * * *", timezone: "UTC", ...params } },
        },
      ],
      edges: [],
    })
    await publishWorkflow(wf.id, Date.now())
    const scheduleKey = `${params.cron ?? "* * * * *"}\0UTC`
    await getDb().workflows.update(wf.id, {
      triggerCronState: { trg_cron: { watermarkAt: SLOT - MINUTE, scheduleKey } },
    })
    return wf.id
  }
  const fire = (workflowId: string, slot: number, firedAt = slot): TriggerEvent => ({
    workflowId,
    kind: "trigger.cron",
    triggerId: "trg_cron",
    originAt: slot,
    payload: { triggerId: "trg_cron", scheduledFor: slot, firedAt },
  })
  const cronState = async (id: string) =>
    (await getDb().workflows.get(id))?.triggerCronState?.trg_cron

  it("settles a slot when it is admitted, while its run goes on (T06)", async () => {
    const id = await publishCron()
    let finish!: () => void
    const running = new Promise<void>((resolve) => (finish = resolve))
    let admitted!: () => void
    const reserved = new Promise<void>((resolve) => (admitted = resolve))
    const dispatchPlaced = jest.fn(async (input: DispatchPlacedWorkflowTriggerInput) => {
      await input.onAdmitted?.({ kind: "run", runId: "r1" })
      admitted()
      await running
      return { kind: "local" as const, runId: "r1" }
    })
    const first = dispatchTrigger(fire(id, SLOT), undefined, { dispatchPlaced })
    await reserved
    expect(await cronState(id)).toMatchObject({ watermarkAt: SLOT, lastTriggeredSlotAt: SLOT })
    expect((await cronState(id))?.owedSlots).toBeUndefined()

    const second = dispatchTrigger(fire(id, SLOT + MINUTE), undefined, { dispatchPlaced })
    finish()
    await Promise.all([first, second])
    expect(dispatchPlaced.mock.calls.map(([input]) => input.event.originAt)).toEqual([
      SLOT,
      SLOT + MINUTE,
    ])
    expect((await cronState(id))?.lastMissed).toBeUndefined()
  })

  it("keeps a slot owed when its dispatch fails before admission (ADV-03)", async () => {
    const id = await publishCron()
    const dispatchPlaced = jest.fn().mockRejectedValue(new Error("storage down"))
    await expect(
      dispatchTrigger(fire(id, SLOT), undefined, { dispatchPlaced: dispatchPlaced as never })
    ).rejects.toThrow("storage down")
    expect((await cronState(id))?.owedSlots).toEqual([SLOT])
  })

  it("refuses a slot the workflow is too busy for, and keeps no debt of it", async () => {
    const id = await publishCron()
    const dispatchPlaced = jest
      .fn()
      .mockRejectedValue(new WorkflowAdmissionError("workflow-concurrency-limit", "busy"))
    await expect(
      dispatchTrigger(fire(id, SLOT), undefined, { dispatchPlaced: dispatchPlaced as never })
    ).rejects.toThrow("busy")
    expect((await cronState(id))?.owedSlots).toBeUndefined()
  })

  it("replays missed slots after the live one, through the same dispatch", async () => {
    const id = await publishCron({ missedRunPolicy: "bounded-all", maxMissedRuns: 5 })
    const dispatchPlaced = jest.fn().mockResolvedValue({ kind: "local", runId: "r" })
    await dispatchTrigger(fire(id, SLOT + 2 * MINUTE), undefined, {
      dispatchPlaced: dispatchPlaced as never,
    })
    await settleWorkflowCronReplaysForTest()
    expect(dispatchPlaced.mock.calls.map(([input]) => input.event.originAt)).toEqual([
      SLOT + 2 * MINUTE,
      SLOT,
      SLOT + MINUTE,
    ])
  })

  it("leaves the ledger alone for a run a person starts from the cron node", async () => {
    const id = await publishCron()
    const before = await cronState(id)
    const dispatchPlaced = jest.fn().mockResolvedValue({ kind: "local", runId: "r" })
    await dispatchTrigger(
      fire(id, SLOT),
      { triggeredBy: { source: "desktop" } },
      { dispatchPlaced: dispatchPlaced as never }
    )
    expect(dispatchPlaced).toHaveBeenCalledTimes(1)
    expect(await cronState(id)).toEqual(before)
  })

  it("admits no automatic occurrence of a paused trigger, whatever started it (T04)", async () => {
    const id = await publishCron()
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    await getDb().workflows.update(id, { triggerPauses: { trg_cron: SLOT } })
    // No slot named: straight to admission, which reads the pause itself.
    const event = { ...fire(id, SLOT), payload: { catchUp: true, scheduledFor: SLOT } }
    await dispatchTrigger(event)
    expect(await listWorkflowRuns({ workflowId: id })).toHaveLength(0)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("is paused"))

    await dispatchTrigger(event, { triggeredBy: { source: "desktop" } })
    expect(await listWorkflowRuns({ workflowId: id })).toHaveLength(1)
    warn.mockRestore()
  })
})

describe("installTriggerBridge health (T08)", () => {
  it("records a failed subscription and rejects, then a working one until it is disposed", async () => {
    const refused = installDeps({
      listen: jest.fn().mockRejectedValue(new Error("event plane refused")),
    })
    await expect(installTriggerBridge(refused.deps)).rejects.toThrow("event plane refused")
    // The half that was up is taken down with it.
    expect(refused.stopStatuses).toHaveBeenCalledTimes(1)
    expect(getWorkflowTriggerHealth().listener).toMatchObject({
      status: "failed",
      error: "event plane refused",
    })
    const stop = jest.fn()
    const working = installDeps({ listen: jest.fn().mockResolvedValue(stop) })
    const dispose = await installTriggerBridge(working.deps)
    expect(getWorkflowTriggerHealth().listener).toMatchObject({ status: "listening" })
    dispose()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(getWorkflowTriggerHealth().listener).toBeNull()
  })
})
