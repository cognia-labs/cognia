/**
 * @jest-environment jsdom
 */
/**
 * Runs every shipped template through the real orchestrator, along each of its
 * routes, and checks that no reference in it comes back empty. Only the model,
 * the network and the nodes that write outside the run are replaced; what the
 * replacements return is the shape the real executor returns.
 */
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => new Proxy({}, { get: () => () => undefined }),
}))
const mockComplete = jest.fn<Promise<string>, [string, { system?: string } | undefined]>()
jest.mock("@/lib/twin/distill/llm", () => ({
  ...jest.requireActual("@/lib/twin/distill/llm"),
  createLlmClient: () => ({
    complete: (prompt: string, options?: { system?: string }) => mockComplete(prompt, options),
    getUsageSnapshot: () => ({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
  }),
}))
const mockFetch = jest.fn<Promise<Response>, [string]>()
jest.mock("@/lib/network/proxy-fetch", () => ({
  ...jest.requireActual("@/lib/network/proxy-fetch"),
  proxyFetch: (url: string) => mockFetch(url),
}))
// The desktop-only templates run here too: what a node needs from the machine
// is not what this suite is about.
jest.mock("@/lib/workflow/runtime/capability-preflight", () => ({
  ...jest.requireActual("@/lib/workflow/runtime/capability-preflight"),
  preflightCapabilities: () => [],
}))

import "@/lib/workflow/nodes/built-ins"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflow } from "@/lib/db/workflows"
import { listCopilotTemplates } from "@/lib/workflow/copilot-templates"
import { computeUpstreamNodeIds } from "@/lib/workflow/editor/upstream-graph"
import { __setModuleWorkflowNodesForTesting } from "@/lib/workflow/nodes/module-nodes"
import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import {
  __resetTeamWorkflowNodesForTesting,
  installTeamWorkflowNodes,
} from "@/lib/workflow/nodes/teams/team-runtime-port"
import { validateNodeParams } from "@/lib/workflow/nodes/validate-params"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import { listRunEvents } from "@/lib/workflow/runtime/event-log"
import { evalToken, parseExpression, tokenize } from "@/lib/workflow/runtime/expression"
import { runWorkflow } from "@/lib/workflow/runtime/orchestrator"
import { startWorkflowFromRemote } from "@/lib/workflow/runtime/start-from-remote"
import type {
  VisualWorkflow,
  WorkflowNode,
  WorkflowNodeKind,
} from "@cognia/plugin-contract/types/workflow/visual"
import { buildBuiltInWorkflowTemplates } from "./seed"

jest.setTimeout(60_000)

const dbFixture = createDbTestFixture()
beforeAll(async () => {
  await dbFixture.initialize()
  __setModuleWorkflowNodesForTesting([])
  const outputs: Partial<Record<WorkflowNodeKind, Record<string, unknown>>> = {
    "action.character.send": { sessionId: "s", messageId: "m" },
    "action.connector.send": { queued: true },
    "action.connector.draft": { draftId: "d" },
    "action.team.compose": { teamId: "team-1", pattern: "parallel", started: true },
    "action.team.status": {
      teamId: "team-1",
      name: "Research",
      status: "completed",
      finalResult: "The team's result",
      taskCounts: { completed: 2 },
    },
    "action.team.run": { teamId: "team-1", status: "completed", reason: "done" },
    "action.team.delegate": { delegationId: "del", status: "completed", result: "Delegated" },
    "action.team.message": { messageId: "msg", teamId: "team-1" },
    "action.skill.invoke": { skills: [{ id: "a", name: "A" }], markdown: "### A" },
    "flow.subworkflow": { runId: "r", status: "succeeded", output: { greeting: "hello" } },
    "io.webhook.respond": { responded: true },
    "retrieval.search": { context: "A relevant passage", hits: [], count: 1 },
  }
  for (const [kind, output] of Object.entries(outputs)) {
    registerNodeExecutor({
      kind: kind as WorkflowNodeKind,
      typeVersion: 1,
      execute: async () => ({ output }),
    })
  }
})
beforeEach(dbFixture.restore)
afterAll(async () => {
  __setModuleWorkflowNodesForTesting(null)
  await dbFixture.dispose()
})

/**
 * Fields only the user can fill in: which connector, character, team and so
 * on. A template leaves them empty, and the editor asks for them.
 */
const USER_CHOICES: Partial<Record<WorkflowNodeKind, Record<string, string>>> = {
  "action.character.send": { characterId: "char-1" },
  "action.connector.draft": { sessionId: "session-1" },
  "action.connector.send": { adapterId: "adapter-1", conversationKey: "telegram:adapter-1:42" },
  "action.skill.invoke": { skillIds: "skill-1" },
  "action.team.run": { teamId: "team-1" },
  "flow.subworkflow": { workflowId: "wf-published" },
  "trigger.chat.message": { characterId: "char-1" },
  "trigger.connector.inbound": { adapterId: "adapter-1" },
}

/** What each trigger delivers; manual runs supply their own payload. */
const TRIGGER_PAYLOADS: Partial<Record<WorkflowNodeKind, Record<string, unknown>>> = {
  "trigger.chat.message": {
    messageId: "m1",
    sessionId: "session-1",
    characterId: "char-1",
    text: "How do refunds work?",
  },
  "trigger.connector.inbound": {
    adapterId: "adapter-1",
    conversationKey: "telegram:adapter-1:42",
    messageId: "m1",
    plainText: "I was charged twice",
  },
  "trigger.webhook": { method: "POST", path: "echo", headers: {}, query: {}, body: "hey" },
  "trigger.manual": {
    text: "is this a question?",
    objective: "Ship it",
    request: "Look into it",
    subject: "Draft",
    body: "The text to review",
  },
}

interface Route {
  /** The model's answer wherever a step has to pick a label. */
  answer?: string
  /** How many of the first HTTP calls fail. */
  failedCalls?: number
  /** Overrides in the trigger's payload. */
  payload?: Record<string, unknown>
}

/** The routes that together reach every node; templates not listed have one. */
const ROUTES: Record<string, Route[]> = {
  wf_builtin_conditional_reply: [{ answer: "question" }, { answer: "compliment" }],
  wf_builtin_inbound_triage: [{ answer: "urgent" }, { answer: "normal" }, { answer: "spam" }],
  wf_builtin_http_retry_fallback: [{ failedCalls: 0 }, { failedCalls: 1 }, { failedCalls: 2 }],
  wf_builtin_parallel_analysts: [{ answer: "security" }],
  wf_builtin_inbox_triage_twin: ["billing", "technical", "account", "escalation"].map((answer) => ({
    answer,
  })),
  wf_builtin_team_delegation_hub: ["research", "coding", "other"].map((answer) => ({ answer })),
}

const templates = [
  ...buildBuiltInWorkflowTemplates(),
  ...listCopilotTemplates().map((template) => template.build({})),
]
const templateById = (id: string) => templates.find((wf) => wf.id === id)!

/** The template as a user leaves it: their choices made and a model picked. */
function configured(template: VisualWorkflow): VisualWorkflow {
  const wf = structuredClone(template)
  for (const node of wf.nodes) {
    const params = node.data.params
    for (const [field, value] of Object.entries(USER_CHOICES[node.type] ?? {})) {
      if (params[field] === "") params[field] = value
    }
    if (node.type.startsWith("ai.")) {
      Object.assign(params, { provider: "openai", model: "gpt", apiKey: "k" })
    }
    if (node.type === "flow.wait") params.durationMs = 1
  }
  return wf
}

function answerWith(route: Route) {
  mockComplete.mockImplementation(async (_prompt, options) => {
    const system = options?.system ?? ""
    if (system.startsWith("Extract data")) {
      return JSON.stringify({ title: "Disk full", severity: "error", summary: "No space left" })
    }
    return /classif/i.test(system) ? (route.answer ?? "question") : "Model text"
  })
  let calls = 0
  mockFetch.mockImplementation(async () => {
    calls += 1
    return calls <= (route.failedCalls ?? 0)
      ? new Response("down", { status: 503 })
      : new Response(JSON.stringify([{ title: "First" }, { title: "Second" }]), {
          headers: { "content-type": "application/json" },
        })
  })
}

async function run(template: VisualWorkflow, route: Route) {
  answerWith(route)
  const workflow = configured(template)
  const kind = workflow.nodes.find((node) => node.type.startsWith("trigger."))!.type
  const payload = { ...TRIGGER_PAYLOADS[kind], ...route.payload }
  const result = await runWorkflow({
    workflow,
    trigger: {
      workflowId: workflow.id,
      kind,
      payload,
      originAt: 1,
    } as Parameters<typeof runWorkflow>[0]["trigger"],
  })
  const outputs: Record<string, unknown> = {}
  const inputs: Record<string, Record<string, unknown>> = {}
  for (const event of await listRunEvents(result.runId)) {
    const recorded = event.payload as { output?: unknown; inputs?: Record<string, unknown> }
    if (event.type === "step_completed") outputs[event.stepId!] = recorded.output
    if (event.type === "step_started") inputs[event.stepId!] = recorded.inputs ?? {}
  }
  return { workflow, result, outputs, inputs, payload, kind }
}

function expressionsOf(node: WorkflowNode): string[] {
  const found: string[] = []
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      for (const segment of parseExpression(value)) {
        if (segment.kind === "expr") found.push(segment.value)
      }
    } else if (value && typeof value === "object") Object.values(value).forEach(visit)
  }
  visit(node.data.params)
  return found
}

/** A delegation settles on one branch, and only that one has a result. */
const EITHER_OR = new Set([
  "$node['n_twin'].result",
  "$node['n_external'].result",
  "$node['n_background'].result",
])

describe("shipped templates", () => {
  it.each(templates.map((wf) => [wf.id, wf] as const))(
    "%s leaves nothing invalid but the user's own choices",
    (_id, template) => {
      const invalid = template.nodes.flatMap((node) =>
        Object.keys(validateNodeParams(node.type, node.data.params).fields).map((field) => ({
          field,
          userChoice: node.data.params[field] === "" && field in (USER_CHOICES[node.type] ?? {}),
          node: node.id,
        }))
      )
      expect(invalid.filter((entry) => !entry.userChoice)).toEqual([])
    }
  )

  it.each(templates.map((wf) => [wf.id, wf] as const))(
    "%s runs to the end, and every reference in it resolves",
    async (id, template) => {
      const reached = new Set<string>()
      for (const route of ROUTES[id] ?? [{}]) {
        const { workflow, result, outputs, payload, kind } = await run(template, route)
        expect({ status: result.status, error: result.error }).toEqual({ status: "succeeded" })

        const graph = workflow.nodes.map((node) => ({ id: node.id, kind: node.type }))
        for (const node of workflow.nodes) {
          if (!Object.hasOwn(outputs, node.id)) continue
          reached.add(node.id)
          const upstreamIds = computeUpstreamNodeIds(node.id, graph, workflow.edges)
          const scope = {
            upstream: Object.fromEntries(
              Object.entries(outputs).filter(([nodeId]) => upstreamIds.has(nodeId))
            ),
            trigger: { workflowId: id, kind, payload, originAt: 1 },
            staticData: {},
            params: {},
          } as Parameters<typeof evalToken>[1]
          for (const expression of expressionsOf(node)) {
            const head = tokenize(expression)[0]
            expect({ node: node.id, expression, valid: head !== undefined }).toMatchObject({
              valid: true,
            })
            // Bound to the item while the node runs; covered by the output checks below.
            if (head.kind === "ident" && head.name === "$item") continue
            if (EITHER_OR.has(expression)) continue
            const value = evalToken(expression, scope)
            expect({ node: node.id, expression, empty: value == null || value === "" }).toEqual({
              node: node.id,
              expression,
              empty: false,
            })
          }
        }
      }
      expect([...reached].sort()).toEqual(template.nodes.map((node) => node.id).sort())
    }
  )
})

describe("published templates", () => {
  // A published run asks the team runtime which knowledge a team may read. The
  // team nodes themselves are replaced above.
  beforeAll(() => installTeamWorkflowNodes(async () => ({}) as never))
  afterAll(__resetTeamWorkflowNodesForTesting)

  /** Publishes the template with the user's choices made, and runs that version. */
  async function runPublished(template: VisualWorkflow, route: Route) {
    answerWith(route)
    const { name, nodes, edges, settings } = configured(template)
    const { id: workflowId } = await createWorkflow({ name, nodes, edges, settings })
    const { versionId } = await publishWorkflow(workflowId, 1)
    const kind = nodes.find((node) => node.type.startsWith("trigger."))!.type
    const started = await startWorkflowFromRemote({
      workflowId,
      runParams: { ...TRIGGER_PAYLOADS[kind], ...route.payload },
    })
    if (!started.ok) throw new Error(started.reason)
    for (let n = 0; n < 500; n++) {
      const row = await getDb().workflowRuns.get(started.runId)
      if (row && ["succeeded", "failed", "cancelled"].includes(row.status)) {
        const events = await listRunEvents(started.runId)
        const output = (stepId: string) =>
          events.find((event) => event.type === "step_completed" && event.stepId === stepId)
            ?.payload as { output?: unknown } | undefined
        return { row, versionId, output: (stepId: string) => output(stepId)?.output }
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error(`run ${started.runId} did not settle`)
  }

  it.each(templates.map((wf) => [wf.id, wf] as const))(
    "%s publishes once the user's choices are made",
    async (_id, template) => {
      const { name, nodes, edges, settings } = configured(template)
      const { id } = await createWorkflow({ name, nodes, edges, settings })
      await expect(publishWorkflow(id, 1)).resolves.toMatchObject({ versionId: expect.any(String) })
    }
  )

  it.each<[string, Route, string, unknown]>([
    ["wf_builtin_http_pipeline", {}, "n_rows", [{ title: "First" }, { title: "Second" }]],
    [
      "wf_builtin_parallel_analysts",
      { answer: "security" },
      "n_format",
      { winner: "security", text: "**Winner: security**\n\nModel text" },
    ],
    [
      "wf_builtin_inbox_triage_twin",
      { answer: "billing", payload: { plainText: "Write to me@example.com" } },
      "n_redact",
      { redacted: "Write to [email]", originalLength: 23 },
    ],
  ])("the published %s runs its code node", async (id, route, codeNodeId, expected) => {
    const { row, versionId, output } = await runPublished(templateById(id), route)
    expect({ status: row.status, versionId: row.versionId }).toEqual({
      status: "succeeded",
      versionId,
    })
    expect(output(codeNodeId)).toEqual(expected)
  })

  it("covers every shipped template with a code node", () => {
    expect(
      templates
        .filter((wf) => wf.nodes.some((node) => node.type === "data.code"))
        .map((wf) => wf.id)
        .sort()
    ).toEqual([
      "wf_builtin_http_pipeline",
      "wf_builtin_inbox_triage_twin",
      "wf_builtin_parallel_analysts",
    ])
  })
})

describe("what the templates produce", () => {
  it("hello world stores the greeting the model wrote", async () => {
    const { outputs } = await run(templateById("wf_builtin_hello_world"), {})
    expect(outputs.n_save).toEqual({ variable: "lastGreeting", value: "Model text" })
  })

  it("the HTTP pipeline hands the model the titles, not the whole response", async () => {
    const { outputs, inputs } = await run(templateById("wf_builtin_http_pipeline"), {})
    expect(outputs.n_titles).toEqual(["First", "Second"])
    expect(inputs.n_summary.userPrompt).toBe('Headlines:\n["First","Second"]')
  })

  it("the loop collects each item's title", async () => {
    const { outputs } = await run(templateById("wf_builtin_loop_over_items"), {})
    expect(outputs.n_print).toEqual({ rendered: 'Processed 2 items:\n["First","Second"]' })
  })

  it("the HTTP retry only alerts once both attempts have failed", async () => {
    const template = templateById("wf_builtin_http_retry_fallback")
    const steps = async (failedCalls: number) =>
      Object.keys((await run(template, { failedCalls })).outputs)
    expect(await steps(0)).toEqual(["n_start", "n_http_1", "n_use_1"])
    expect(await steps(1)).toEqual(["n_start", "n_http_1", "n_wait", "n_http_2", "n_use_2"])
    const both = await run(template, { failedCalls: 2 })
    expect(both.inputs.n_fallback.userPrompt).toContain("Attempt 1: HTTP 503\nAttempt 2: HTTP 503")
    expect(both.inputs.n_alert.content).toBe("Model text")
    expect(both.outputs).not.toHaveProperty("n_use_2")
  })

  it("the analyst panel forwards the report the classifier picked", async () => {
    const { inputs, outputs } = await run(templateById("wf_builtin_parallel_analysts"), {
      answer: "security",
    })
    expect(outputs.n_format).toEqual({
      winner: "security",
      text: "**Winner: security**\n\nModel text",
    })
    expect(inputs.n_send.content).toBe("**Winner: security**\n\nModel text")
    expect(outputs.n_log).toMatchObject({ value: "security" })
  })

  it("inbound triage drafts the urgent, answers the normal and drops the spam", async () => {
    const template = templateById("wf_builtin_inbound_triage")
    const last = async (answer: string) =>
      Object.keys((await run(template, { answer })).outputs).at(-1)
    expect(await last("urgent")).toBe("n_draft")
    expect(await last("normal")).toBe("n_default")
    expect(await last("spam")).toBe("n_switch")
  })

  it("inbox triage never passes on an address it was asked to mask", async () => {
    const { inputs } = await run(templateById("wf_builtin_inbox_triage_twin"), {
      answer: "billing",
      payload: { plainText: "Refund me, or write to me@example.com" },
    })
    expect(inputs.n_reply_billing.content).toBe(
      "Context:\nA relevant passage\n\nUser:\nRefund me, or write to [email]"
    )
  })
})
