/**
 * @jest-environment jsdom
 */
/**
 * Starts one published workflow through every entry point that carries start
 * inputs, with the real authority and orchestrator, and reads the inputs back.
 */
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => new Proxy({}, { get: () => () => undefined }),
}))

import "@/lib/workflow/nodes/built-ins"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { defaultWorkflowTargetDeps } from "@/lib/ai/eval/targets/workflow-default-deps"
import { createWorkflowApp, publishWorkflowApp } from "@/lib/db/workflow-apps"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { createWorkflow } from "@/lib/db/workflows"
import { createWorkflowRunCore } from "@/lib/external-bridge/handlers/workflow"
import { executeWorkflowTask } from "@/lib/scheduler/executors/workflow-executor"
import { handleRunWorkflow } from "@/lib/slash-commands/actions/run-saved-workflow"
import { createWorkflowAppRunHandoff } from "@/lib/workflow/api/handoff-run-service"
import { createWorkflowApiRun } from "@/lib/workflow/api/workflow-api-service"
import { admitWorkflowAppRun } from "@/lib/workflow/apps/app-api-service"
import { sendChatflowMessage } from "@/lib/workflow/apps/chatflow-service"
import { formatInputArgs, inputText } from "@/lib/workflow/definition/input-args"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import { executeRunWorkflowTyped } from "@/lib/workflow/publish/run-workflow-typed-tool"
import { triggerPublishedWorkflowRun } from "@/lib/workflow/remote/host-commands"
import { runWorkflowFromLibrary } from "@/lib/workflow/remote/library-run"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"
import type { WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { retryWorkflowRun } from "./execution-authority"
import { runWorkflow } from "./orchestrator"
import { startWorkflowFromIM } from "./start-from-im"
import { startWorkflowFromRemote } from "./start-from-remote"

jest.setTimeout(60_000)

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const node = (id: string, type: string, params: Record<string, unknown>): WorkflowNode =>
  ({ id, type, typeVersion: 1, position: { x: 0, y: 0 }, data: { label: id, params } }) as never

/** Every way a published step can read a start input. */
const readersOf = (field: string) => ({
  payload: `{{ $trigger.payload.${field} }}`,
  "payload.input": `{{ $trigger.payload.input.${field} }}`,
  node: `{{ $node['start'].payload.${field} }}`,
})

async function publishEcho(field: string) {
  const inputSchema = { type: "object", properties: { [field]: { type: "string" } } }
  const workflow = await createWorkflow({
    name: "echo",
    nodes: [
      node("start", "trigger.manual", { inputSchema }),
      node("echo", "io.output", { value: readersOf(field) }),
    ],
    edges: [{ id: "e", source: "start", target: "echo" }],
  })
  const published = await publishWorkflow(workflow.id, 1)
  const version = (await getDb().workflowVersions.get(published.versionId))!
  return { workflow, published, version }
}

async function settled(runId: string) {
  for (let n = 0; n < 500; n++) {
    const run = await getDb().workflowRuns.get(runId)
    if (run && ["succeeded", "failed", "cancelled"].includes(run.status)) return run
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`run ${runId} did not settle`)
}

/** The run `start` adds, for a starter that does not answer with its id. */
async function newRun(start: () => Promise<unknown>) {
  const runs = () => getDb().workflowRuns.toCollection().primaryKeys()
  const before = new Set(await runs())
  await start()
  for (let n = 0; n < 500; n++) {
    const id = (await runs()).find((candidate) => !before.has(candidate))
    if (id) return id
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("nothing started")
}

type Echo = Awaited<ReturnType<typeof publishEcho>>
type Start = (echo: Echo, inputs: Record<string, unknown>) => Promise<string>

const actor = { authenticated: true, subjectId: "alice", externalSubjectKey: "alice" }

async function publishApp(
  { workflow, published }: Pick<Echo, "workflow" | "published">,
  kind: "workflow" | "chatflow"
) {
  const app = await createWorkflowApp({
    accountId: getActiveAccountId(),
    workflowId: workflow.id,
    kind,
    slug: "echo",
  })
  return publishWorkflowApp({
    appId: app.id,
    accountId: getActiveAccountId(),
    deploymentId: published.deploymentId,
  })
}

const STARTS: Record<string, Start> = {
  im: async ({ workflow }, inputs) => {
    const result = await startWorkflowFromIM({
      workflowId: workflow.id,
      runParams: inputs,
      triggeredFrom: { source: "im", adapterId: "a", conversationKey: "c" } as never,
    })
    if (!result.ok) throw new Error(result.reason)
    return result.runId
  },
  remote: async ({ workflow }, inputs) => {
    const result = await startWorkflowFromRemote({ workflowId: workflow.id, runParams: inputs })
    if (!result.ok) throw new Error(result.reason)
    return result.runId
  },
  "paired device": async ({ workflow }, inputs) => {
    const result = await triggerPublishedWorkflowRun({
      workflowId: workflow.id,
      input: inputs,
      triggeredBy: { source: "api" },
    })
    if (result.status !== "admitted") throw new Error(result.status)
    return result.runId
  },
  scheduler: async ({ workflow }, inputs) => {
    return newRun(async () => {
      const result = await executeWorkflowTask(
        {
          id: "task",
          name: "Task",
          type: "workflow",
          trigger: { type: "interval", intervalMs: 60_000 },
          payload: { workflowId: workflow.id, inputs },
        } as unknown as ScheduledTask,
        {
          id: "exec",
          taskId: "task",
          retryAttempt: 0,
          startedAt: new Date(),
        } as unknown as TaskExecution,
        new AbortController().signal
      )
      if (!result.success) throw new Error(result.error)
    })
  },
  "phone library": async ({ workflow }, inputs) => {
    const outcome = await runWorkflowFromLibrary((await getDb().workflows.get(workflow.id))!, {
      authority: () => "local",
      askInputs: async () => inputs,
    })
    if (outcome.status !== "started") throw new Error(outcome.status)
    return outcome.runId
  },
  "paired phone library": async ({ workflow }, inputs) => {
    const queued: Record<string, unknown>[] = []
    await runWorkflowFromLibrary((await getDb().workflows.get(workflow.id))!, {
      authority: () => "host",
      askInputs: async () => inputs,
      enqueueUnlessQueued: async ({ payload }) => {
        queued.push(payload)
        return { row: {} as never, alreadyQueued: false }
      },
    })
    const result = await triggerPublishedWorkflowRun({
      ...(queued[0] as { workflowId: string; input: unknown }),
      triggeredBy: { source: "api" },
    })
    if (result.status !== "admitted") throw new Error(result.status)
    return result.runId
  },
  "chat command": ({ workflow }, inputs) => {
    const texts = Object.entries(inputs).map(([name, value]) => [name, inputText(value)])
    return newRun(() =>
      handleRunWorkflow({
        args: `${workflow.id} ${formatInputArgs(Object.fromEntries(texts))}`,
        chatStatus: "idle",
        pushSystemMessage: () => {},
      } as never)
    )
  },
  eval: async ({ workflow }, inputs) =>
    (
      await defaultWorkflowTargetDeps().runWorkflow({
        workflowId: workflow.id,
        payload: inputs,
        traceId: "trace",
      })
    ).runId,
  "http api": async ({ published }, inputs) =>
    (
      await createWorkflowApiRun({
        accountId: getActiveAccountId(),
        deploymentId: published.deploymentId,
        caller: "api",
        scopes: ["workflow:run"],
        input: inputs,
      })
    ).runId,
  mcp: async ({ published }, inputs) =>
    (
      await createWorkflowRunCore({
        deploymentId: published.deploymentId,
        caller: "mcp",
        input: inputs,
      } as never)
    ).runId,
  "typed tool": async ({ workflow }, inputs) => {
    const result = await executeRunWorkflowTyped({ name: workflow.id, input: inputs })
    if (!result.ok) throw new Error(result.error.message)
    return result.runId
  },
  app: async (echo, inputs) => {
    await publishApp(echo, "workflow")
    return (
      await admitWorkflowAppRun({
        accountId: getActiveAccountId(),
        appSlug: "echo",
        actor,
        input: inputs,
        idempotencyKey: "k",
        responseMode: "blocking",
      })
    ).runId
  },
  "app handoff": async ({ workflow, published, version }, inputs) => {
    const reply = await createWorkflowAppRunHandoff({
      localAccountId: getActiveAccountId(),
      callerDeviceId: "dev",
      request: {
        workflowId: workflow.id,
        versionId: version.id,
        deploymentId: published.deploymentId,
        deploymentRevision: published.deploymentRevision,
        expectedVersionDigest: version.digest,
        idempotencyKey: "k",
        runId: "run_handoff",
        payload: { input: inputs, appId: "app", appReleaseId: "release" },
      },
    })
    if (reply.outcome !== "accepted") throw new Error(reply.refusal.message)
    return reply.runId
  },
  subworkflow: async ({ workflow }, inputs) => {
    const parent = await createWorkflow({
      name: "parent",
      nodes: [
        node("start", "trigger.manual", {}),
        node("call", "flow.subworkflow", { workflowId: workflow.id, input: inputs }),
      ],
      edges: [{ id: "e", source: "start", target: "call" }],
    })
    await publishWorkflow(parent.id, 1)
    await settled(await STARTS.remote({ workflow: parent } as Echo, {}))
    const child = (await getDb().workflowRuns.toArray()).find(
      (run) => run.workflowId === workflow.id
    )
    return child!.id
  },
}

describe.each(Object.keys(STARTS))("a run started by %s", (name) => {
  // `input`, `source` and `depth` are also names a starter puts beside the inputs.
  it.each(["query", "input", "source", "depth"])(
    "hands the start input `%s` to every reader",
    async (field) => {
      const echo = await publishEcho(field)
      const run = await settled(await STARTS[name](echo, { [field]: "V" }))
      expect(run).toMatchObject({
        status: "succeeded",
        output: { value: { payload: "V", "payload.input": "V", node: "V" } },
      })
    }
  )
})

it("hands the same inputs to a retry of a run the API started", async () => {
  const echo = await publishEcho("query")
  const first = await settled(await STARTS["http api"](echo, { query: "V" }))
  const retry = await retryWorkflowRun({
    runId: first.id,
    mode: "current-deployment",
    operatedBy: "alice",
  })
  expect((await settled(retry.runId)).output).toEqual(first.output)
})

it("hands a chat app's message to its workflow", async () => {
  const workflow = await createWorkflow({
    name: "chat",
    nodes: [
      node("start", "trigger.manual", {}),
      node("answer", "io.answer", {
        text: "{{ $trigger.payload.message.text }}/{{ $trigger.payload.input.message.text }}",
      }),
    ],
    edges: [{ id: "e", source: "start", target: "answer" }],
  })
  const published = await publishWorkflow(workflow.id, 1)
  await publishApp({ workflow, published }, "chatflow")
  const reply = await sendChatflowMessage({
    accountId: getActiveAccountId(),
    appSlug: "echo",
    actor,
    idempotencyKey: "k",
    content: { text: "hi" },
  })
  expect(reply.answer.text).toBe("hi/hi")
})

it("runs a draft with the inputs the caller passes", async () => {
  const { workflow } = await publishEcho("query")
  const { runId } = await runWorkflow({
    workflow,
    trigger: {
      workflowId: workflow.id,
      kind: "trigger.manual",
      payload: { query: "V" },
      originAt: 1,
    },
  })
  expect((await settled(runId)).output).toEqual({
    value: { payload: "V", "payload.input": "V", node: "V" },
  })
})

it("still refuses inputs the declared schema does not allow", async () => {
  const echo = await publishEcho("input")
  for (const name of ["remote", "http api"]) {
    await expect(STARTS[name](echo, { input: 7 })).rejects.toThrow("does not match")
  }
})
