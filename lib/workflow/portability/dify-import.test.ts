/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { readFileSync } from "node:fs"
import { join } from "node:path"

jest.mock("@/lib/db/seed", () => ({ seedBuiltIns: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => new Proxy({}, { get: () => () => undefined }),
}))
const mockComplete = jest.fn<Promise<string>, [string, { system?: string } | undefined]>()
jest.mock("@/lib/twin/distill/llm", () => ({
  ...jest.requireActual("@/lib/twin/distill/llm"),
  createLlmClient: () => ({
    complete: (prompt: string, options?: { system?: string }) => mockComplete(prompt, options),
    getUsageSnapshot: () => ({ inputTokens: 3, outputTokens: 4, totalTokens: 7 }),
  }),
}))
const mockFetch = jest.fn<Promise<Response>, [string, RequestInit | undefined]>()
jest.mock("@/lib/network/proxy-fetch", () => ({
  ...jest.requireActual("@/lib/network/proxy-fetch"),
  proxyFetch: (url: string, init?: RequestInit) => mockFetch(url, init),
}))
const mockSearch = jest.fn()
jest.mock("@/lib/retrieval/external", () => ({
  ...jest.requireActual("@/lib/retrieval/external"),
  searchSelectedRetrieval: (...args: unknown[]) => mockSearch(...args),
}))
jest.mock("@/lib/db/knowledge-bases", () => ({
  ...jest.requireActual("@/lib/db/knowledge-bases"),
  getKnowledgeBasesByIds: async (ids: string[]) => ids.map((id) => ({ id })),
}))
const mockPluginTool = jest.fn()
jest.mock("@/lib/plugin/core/invoke-plugin-tool", () => ({
  ...jest.requireActual("@/lib/plugin/core/invoke-plugin-tool"),
  invokePluginTool: (...args: unknown[]) => mockPluginTool(...args),
}))
jest.mock("@/lib/db/plugins", () => ({
  ...jest.requireActual("@/lib/db/plugins"),
  getPlugin: async (id: string) => ({ id, enabled: true, manifest: { permissions: [] } }),
}))
const mockMcpTool = jest.fn()
jest.mock("@/lib/mcp/invoke", () => ({
  ...jest.requireActual("@/lib/mcp/invoke"),
  invokeMcpTool: (...args: unknown[]) => mockMcpTool(...args),
}))
jest.mock("@/lib/db/mcp-servers", () => ({
  ...jest.requireActual("@/lib/db/mcp-servers"),
  getMcpServer: async (id: string) => ({ id, name: id, transport: "stdio" }),
}))
jest.mock("@/lib/workflow/runtime/human-input-notify", () => ({
  notifyHumanInputRequested: jest.fn(async () => undefined),
  notifyHumanInputResolved: jest.fn(async () => undefined),
}))

import "@/lib/workflow/nodes/built-ins"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { submitHumanInput } from "@/lib/db/workflow-human-input"
import { decideWorkflowWaitpoint } from "@/lib/db/workflow-waitpoints"
import { __setModuleWorkflowNodesForTesting } from "@/lib/workflow/nodes/module-nodes"
import { saveHttpCredential } from "@/lib/credentials/http-credential-store"
import { listRunEvents } from "@/lib/workflow/runtime/event-log"
import { runWorkflow } from "@/lib/workflow/runtime/orchestrator"
import type { DifyImportResolver } from "@/types/workflow/dify-import"
import { importDifyDsl, preflightDifyDslImport } from "./dify-import"

jest.setTimeout(60_000)

const dbFixture = createDbTestFixture({ seeded: false })

beforeAll(async () => {
  await dbFixture.initialize()
  __setModuleWorkflowNodesForTesting([])
})
beforeEach(dbFixture.restore)
afterAll(async () => {
  __setModuleWorkflowNodesForTesting(null)
  await dbFixture.dispose()
})

function fixture(name: string): string {
  return readFileSync(join(__dirname, "fixtures", name), "utf8")
}

function resolver(overrides: Partial<DifyImportResolver> = {}): DifyImportResolver {
  return {
    resolvePlugin: async () => "acme/review-tools",
    resolveModel: async ({ provider, model }) => ({ provider, model }),
    resolveTool: async ({ toolName }) => ({
      kind: "plugin",
      pluginId: "acme/review-tools",
      toolName,
    }),
    resolveKnowledge: async (datasetId) => datasetId,
    ...overrides,
  }
}

describe("Dify 1.16 DSL import", () => {
  it("preflights the golden chatflow with exact expressions, routing, and action-only HITL", async () => {
    const result = await preflightDifyDslImport(fixture("dify-1.16-core.yml"), {
      workflowId: "wf_dify_core",
      resolver: resolver(),
      now: 10,
    })

    expect(result.ok).toBe(true)
    expect(result.profile).toBe("dify-1.16")
    expect(result.appMode).toBe("chatflow")
    expect(result.workflow).toMatchObject({
      id: "wf_dify_core",
      name: "Dify Core Import",
      variables: { REGION: "us-east" },
      interface: {
        inputSchema: {
          required: ["query"],
          properties: { query: { type: "string", title: "Query" } },
        },
      },
    })
    expect(result.workflow?.nodes.find((node) => node.id === "llm")).toMatchObject({
      type: "ai.prompt",
      typeVersion: 2,
      data: { params: { userPrompt: '{{ $trigger.payload["query"] }}', piiGate: "redact" } },
    })
    // References address a node's output directly, not through an `.out` level.
    expect(JSON.stringify(result.workflow?.nodes)).toContain("{{ $node[")
    expect(JSON.stringify(result.workflow?.nodes)).not.toContain("].out")
    expect(result.workflow?.nodes.find((node) => node.id === "human")).toMatchObject({
      type: "action.humanInput.request",
      data: {
        params: {
          fields: [],
          actions: [{ id: "approve", label: "Approve", tone: "primary" }],
          assignees: [{ kind: "initiator" }],
          timeoutMs: 259_200_000,
        },
      },
    })
    expect(result.workflow?.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: "branch", sourceHandle: "default", target: "answer" }),
        expect.objectContaining({ source: "human", sourceHandle: "approve", target: "answer" }),
      ])
    )
  })

  it("expands a Dify question classifier into classify plus deterministic switch routing", async () => {
    const result = await preflightDifyDslImport(fixture("dify-1.16-classifier-tool.yml"), {
      workflowId: "wf_dify_classifier",
      resolver: resolver(),
      now: 10,
    })

    expect(result.ok).toBe(true)
    expect(result.workflow?.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "classifier", type: "ai.classify" }),
        expect.objectContaining({ id: "classifier__route", type: "flow.switch", typeVersion: 2 }),
        expect.objectContaining({
          id: "tool",
          type: "action.plugin.invoke",
          data: expect.objectContaining({
            label: "Billing tool",
            params: expect.objectContaining({
              pluginId: "acme/review-tools",
              toolName: "lookup_invoice",
              args: { query: '{{ $trigger.payload["query"] }}' },
            }),
            importedFrom: { profile: "dify-1.16", nodeType: "tool" },
          }),
        }),
      ])
    )
    expect(result.workflow?.edges).toEqual(
      expect.arrayContaining([
        { id: "classifier__to_route", source: "classifier", target: "classifier__route" },
        expect.objectContaining({
          id: "e2",
          source: "classifier__route",
          sourceHandle: "billing",
          target: "tool",
        }),
      ])
    )
  })

  it("maps Dify Knowledge Retrieval to the native ACL-aware retriever", async () => {
    const result = await preflightDifyDslImport(fixture("dify-1.16-knowledge.yml"), {
      workflowId: "wf_dify_knowledge",
      resolver: resolver({
        resolveKnowledge: async (datasetId) => `kb_${datasetId}`,
      }),
      now: 10,
    })

    expect(result.ok).toBe(true)
    expect(result.workflow?.nodes.find((node) => node.id === "retrieve")).toMatchObject({
      type: "retrieval.search",
      typeVersion: 1,
      data: {
        params: {
          query: '{{ $trigger.payload["query"] }}',
          domains: ["kb"],
          knowledgeBaseIds: ["kb_dataset-product", "kb_dataset-support"],
          topK: 6,
          tokenBudget: 4000,
        },
      },
    })
    const params = result.workflow?.nodes.find((node) => node.id === "retrieve")?.data.params
    expect(params).not.toHaveProperty("scoreThreshold")
    // The threshold is named, not dropped silently.
    expect(result.warnings).toContainEqual(
      expect.objectContaining({
        code: "feature_not_ported",
        path: expect.stringMatching(/score_threshold$/),
      })
    )
  })

  it("blocks the entire Knowledge Retrieval import when one dataset is unresolved", async () => {
    const source = fixture("dify-1.16-knowledge.yml")
    const unresolved = resolver({
      resolveKnowledge: async (datasetId) =>
        datasetId === "dataset-product" ? "kb_product" : undefined,
    })

    const result = await preflightDifyDslImport(source, {
      workflowId: "wf_dify_missing_knowledge",
      resolver: unresolved,
    })
    expect(result.ok).toBe(false)
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing_knowledge",
          message: "Knowledge base dataset-support is not available",
        }),
      ])
    )
    await expect(
      importDifyDsl(source, {
        workflowId: "wf_dify_missing_knowledge",
        resolver: unresolved,
      })
    ).rejects.toThrow("preflight failed")
    expect(await getDb().workflows.count()).toBe(0)
  })

  it("blocks unresolved dependencies and leaves the database unchanged", async () => {
    const source = fixture("dify-1.16-core.yml")
    const unresolved = resolver({
      resolvePlugin: async () => undefined,
      resolveModel: async () => undefined,
    })

    const result = await preflightDifyDslImport(source, {
      workflowId: "wf_dify_blocked",
      resolver: unresolved,
    })
    expect(result.ok).toBe(false)
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing_plugin" }),
        expect.objectContaining({ code: "missing_model" }),
      ])
    )
    await expect(
      importDifyDsl(source, { workflowId: "wf_dify_blocked", resolver: unresolved })
    ).rejects.toThrow("preflight failed")
    expect(await getDb().workflows.count()).toBe(0)
  })

  it("rejects unsupported nodes and embedded secret environment values with zero writes", async () => {
    const source = `
version: 0.7.0
kind: app
app: { name: Unsafe, mode: workflow }
dependencies: []
workflow:
  environment_variables:
    - { name: API_TOKEN, value_type: secret, value: sk-secret }
  graph:
    nodes:
      - id: start
        position: { x: 0, y: 0 }
        data: { type: start, title: Start, variables: [] }
      - id: code
        position: { x: 200, y: 0 }
        data: { type: code, title: Code, code_language: python3, code: "print('x')" }
    edges:
      - { id: e1, source: start, target: code }
`
    const result = await preflightDifyDslImport(source, {
      workflowId: "wf_dify_unsafe",
      resolver: resolver(),
    })

    expect(result.ok).toBe(false)
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "unsupported_node" }),
        expect.objectContaining({ code: "secret_value_present" }),
      ])
    )
    expect(await getDb().workflows.count()).toBe(0)
  })

  it("imports exactly once and reports a deterministic workflow conflict", async () => {
    const source = fixture("dify-1.16-core.yml")
    await expect(
      importDifyDsl(source, { workflowId: "wf_dify_once", resolver: resolver(), now: 10 })
    ).resolves.toMatchObject({ workflowId: "wf_dify_once", appMode: "chatflow" })
    await expect(
      importDifyDsl(source, { workflowId: "wf_dify_once", resolver: resolver(), now: 20 })
    ).rejects.toThrow("already exists")
    expect(await getDb().workflows.where("id").equals("wf_dify_once").count()).toBe(1)
  })
})

/** A one-step-per-line Dify workflow: `start -> ...nodes`, wired in order unless `edges` is given. */
function dsl(
  nodes: Array<Record<string, unknown> & { id: string }>,
  options: { mode?: string; edges?: object[]; env?: object[] } = {}
): string {
  const start = {
    id: "start",
    type: "start",
    variables: [
      { variable: "query", type: "text-input" },
      { variable: "count", type: "number" },
    ],
  }
  const all = [start, ...nodes]
  return JSON.stringify({
    version: "0.7.0",
    kind: "app",
    app: { name: "Imported", mode: options.mode ?? "workflow" },
    workflow: {
      environment_variables: options.env ?? [],
      graph: {
        nodes: all.map(({ id, parentId, ...data }: Record<string, unknown>) => ({
          id,
          ...(parentId ? { parentId } : {}),
          position: { x: 0, y: 0 },
          data: { title: id, ...data },
        })),
        edges:
          options.edges ??
          all.slice(1).map((node, i) => ({
            id: `e${i}`,
            source: all[i].id,
            sourceHandle: "source",
            target: node.id,
          })),
      },
    },
  })
}

const MODEL = { provider: "openai", name: "gpt-4.1", mode: "chat" }
/** An End node returning every listed selector under its last name. */
const end = (...selectors: string[][]) => ({
  id: "end",
  type: "end",
  outputs: selectors.map((value_selector) => ({
    variable: value_selector.slice(1).join("."),
    value_selector,
  })),
})

async function preflight(source: string, overrides?: Partial<DifyImportResolver>) {
  return preflightDifyDslImport(source, {
    workflowId: "wf_dify_run",
    resolver: resolver(overrides),
    now: 10,
  })
}

async function importAndRun(
  source: string,
  options: { payload?: unknown; resolver?: Partial<DifyImportResolver> } = {}
) {
  const imported = await preflight(source, options.resolver)
  expect(imported.blockers).toEqual([])
  const workflow = structuredClone(imported.workflow!)
  for (const node of workflow.nodes) {
    if (node.type.startsWith("ai.")) node.data.params.apiKey = "k"
  }
  const result = await runWorkflow({
    workflow,
    trigger: {
      workflowId: workflow.id,
      kind: "trigger.manual",
      payload: options.payload ?? { query: "refund", count: 2 },
      originAt: 1,
    } as Parameters<typeof runWorkflow>[0]["trigger"],
  })
  expect({ status: result.status, error: result.error }).toEqual({ status: "succeeded" })
  const inputs: Record<string, Record<string, unknown>> = {}
  const outputs: Record<string, unknown> = {}
  for (const event of await listRunEvents(result.runId)) {
    const recorded = event.payload as { output?: unknown; inputs?: Record<string, unknown> }
    if (event.type === "step_completed") outputs[event.stepId!] = recorded.output
    if (event.type === "step_started") inputs[event.stepId!] = recorded.inputs ?? {}
  }
  return { ...imported, inputs, outputs }
}

/** The pending request, once the run has reached it. */
async function humanInputRequest() {
  const table = getDb().workflowHumanInputRequests
  let request = await table.toCollection().first()
  while (!request) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    request = await table.toCollection().first()
  }
  return request
}

const reasons = (issues: { reason: string }[]) => issues.map((issue) => issue.reason)

const extraction = (reply: object) => async (_prompt: string, options?: { system?: string }) =>
  options?.system?.startsWith("Extract data") ? JSON.stringify(reply) : "Model text"

describe("a Dify workflow run after import", () => {
  beforeEach(() => {
    mockComplete.mockReset().mockResolvedValue("Model text")
    mockFetch.mockReset().mockImplementation(
      async () =>
        new Response(JSON.stringify([{ name: "A" }, { name: "B" }]), {
          headers: { "content-type": "application/json", "X-Page": "1" },
        })
    )
    mockSearch.mockReset().mockResolvedValue({
      hits: [
        {
          id: "h1",
          domain: "kb",
          source: "faq.md",
          title: "Refunds",
          content: "30 days",
          score: 0.9,
        },
        {
          id: "h2",
          domain: "kb",
          source: "tos.md",
          title: "Terms",
          content: "Be nice",
          score: 0.4,
        },
      ],
      degraded: [],
      failedDomains: [],
    })
    mockPluginTool.mockReset().mockResolvedValue({ result: { total: 12 } })
    mockMcpTool.mockReset().mockResolvedValue({
      isError: false,
      content: [{ type: "text", text: "12 euros" }],
      structuredContent: { total: 12 },
    })
  })

  it("answers the golden chatflow with the model's text", async () => {
    const { outputs, warnings } = await importAndRun(fixture("dify-1.16-core.yml"))
    expect(outputs.answer).toMatchObject({ answer: { text: "Model text" } })
    expect(warnings).toEqual([])
  })

  it("answers the golden chatflow once a human approves the review", async () => {
    const running = importAndRun(fixture("dify-1.16-core.yml"), {
      payload: { query: "please review" },
    })
    const request = await humanInputRequest()
    await submitHumanInput({
      requestId: request.id,
      actor: { id: "alice", isInitiator: true },
      actionId: "approve",
      values: {},
    })
    const { outputs } = await running
    expect(outputs.answer).toMatchObject({ answer: { text: "Model text" } })
  })

  it("reads an llm node's text and token counts", async () => {
    const { outputs, inputs } = await importAndRun(
      dsl([
        {
          id: "llm",
          type: "llm",
          model: MODEL,
          prompt_template: [{ role: "user", text: "About {{#start.query#}} x{{#start.count#}}" }],
        },
        end(
          ["llm", "text"],
          ["llm", "usage", "prompt_tokens"],
          ["llm", "usage", "completion_tokens"],
          ["llm", "usage", "total_tokens"]
        ),
      ])
    )
    expect(inputs.llm.userPrompt).toBe("About refund x2")
    expect(outputs.end).toEqual({
      value: {
        text: "Model text",
        "usage.prompt_tokens": 3,
        "usage.completion_tokens": 4,
        "usage.total_tokens": 7,
      },
    })
  })

  it("reads an llm node's structured output", async () => {
    mockComplete.mockResolvedValue('{"mood":{"name":"calm"}}')
    const schema = { type: "object", properties: { mood: { type: "object" } }, required: ["mood"] }
    const { outputs } = await importAndRun(
      dsl([
        {
          id: "llm",
          type: "llm",
          model: MODEL,
          prompt_template: [{ role: "user", text: "How is it?" }],
          structured_output_enabled: true,
          structured_output: { schema },
        },
        end(["llm", "structured_output", "mood", "name"]),
      ])
    )
    expect(outputs.end).toEqual({ value: { "structured_output.mood.name": "calm" } })
  })

  it("prompts with the instructions when a workflow's llm node has nothing else", async () => {
    const { inputs } = await importAndRun(
      dsl([
        {
          id: "llm",
          type: "llm",
          model: MODEL,
          prompt_template: [{ role: "system", text: "Summarise {{#start.query#}}" }],
        },
        end(["llm", "text"]),
      ])
    )
    expect(inputs.llm).toMatchObject({ systemPrompt: "", userPrompt: "Summarise refund" })
  })

  const CHAT_INPUT = { message: { text: "Hi" }, conversation: { id: "conv-1" } }
  it.each([
    ["under `input`", { input: CHAT_INPUT }],
    ["as the payload", CHAT_INPUT],
  ])("reads the message and conversation a chat run gets %s", async (_shape, payload) => {
    const { inputs, outputs } = await importAndRun(
      dsl(
        [
          {
            id: "llm",
            type: "llm",
            model: MODEL,
            prompt_template: [{ role: "system", text: "Be concise." }],
          },
          {
            id: "answer",
            type: "answer",
            answer: "{{#sys.query#}} -> {{#llm.text#}} ({{#sys.conversation_id#}})",
          },
        ],
        { mode: "advanced-chat" }
      ),
      { payload }
    )
    expect(inputs.llm).toMatchObject({ systemPrompt: "Be concise.", userPrompt: "Hi" })
    expect(outputs.answer).toMatchObject({ answer: { text: "Hi -> Model text (conv-1)" } })
  })

  it("reads a retrieval's results as an llm node's context and item by item", async () => {
    const { inputs, outputs, warnings } = await importAndRun(
      dsl(
        [
          {
            id: "kb",
            type: "knowledge-retrieval",
            query_variable_selector: ["start", "query"],
            dataset_ids: ["docs"],
            retrieval_mode: "single",
          },
          {
            id: "llm",
            type: "llm",
            model: MODEL,
            context: { enabled: true, variable_selector: ["kb", "result"] },
            prompt_template: [
              { role: "system", text: "Use:\n{{#context#}}" },
              { role: "user", text: "{{#start.query#}}" },
            ],
          },
          {
            id: "each",
            type: "iteration",
            iterator_selector: ["kb", "result"],
            output_selector: ["line", "output"],
          },
          {
            id: "line",
            parentId: "each",
            type: "template-transform",
            template: "{{ index }} {{ row.title }}: {{ row.content }} ({{ score }})",
            variables: [
              { variable: "index", value_selector: ["each", "index"] },
              { variable: "row", value_selector: ["each", "item"] },
              { variable: "score", value_selector: ["each", "item", "metadata", "score"] },
            ],
          },
          end(["each", "output"]),
        ],
        {
          edges: [
            { id: "e1", source: "start", target: "kb" },
            { id: "e2", source: "kb", target: "llm" },
            { id: "e3", source: "llm", target: "each" },
            { id: "e4", source: "each", target: "end" },
          ],
        }
      )
    )
    expect(inputs.llm.systemPrompt).toBe("Use:\n[1] Refunds\n30 days\n\n[2] Terms\nBe nice")
    expect(outputs.end).toEqual({
      value: { output: ["0 Refunds: 30 days (0.9)", "1 Terms: Be nice (0.4)"] },
    })
    expect(warnings).toEqual([
      expect.objectContaining({
        code: "reference_differs",
        message: expect.stringContaining("kb.result"),
      }),
    ])
  })

  it("reads the class a classifier picked", async () => {
    mockComplete.mockResolvedValue("Billing")
    const { outputs, inputs } = await importAndRun(
      dsl(
        [
          {
            id: "classify",
            type: "question-classifier",
            model: MODEL,
            query_variable_selector: ["start", "query"],
            classes: [
              { id: "c1", name: "Billing", label: "Money" },
              { id: "c2", name: "Support" },
            ],
          },
          {
            id: "route",
            type: "if-else",
            cases: [
              {
                case_id: "billing",
                logical_operator: "and",
                conditions: [
                  {
                    variable_selector: ["classify", "class_name"],
                    comparison_operator: "is",
                    value: "Billing",
                  },
                ],
              },
            ],
          },
          end(["classify", "class_name"], ["classify", "class_id"], ["classify", "class_label"]),
        ],
        {
          edges: [
            { id: "e1", source: "start", target: "classify" },
            { id: "e2", source: "classify", sourceHandle: "c1", target: "route" },
            { id: "e3", source: "route", sourceHandle: "billing", target: "end" },
          ],
        }
      )
    )
    expect(inputs.classify.input).toBe("refund")
    expect(outputs.end).toEqual({
      value: { class_name: "Billing", class_id: "c1", class_label: "Money" },
    })
  })

  it("reads an http response, its body as text", async () => {
    const { outputs } = await importAndRun(
      dsl(
        [
          {
            id: "http",
            type: "http-request",
            method: "get",
            url: "https://a.example/{{#start.query#}}",
          },
          {
            id: "check",
            type: "if-else",
            cases: [
              {
                case_id: "ok",
                logical_operator: "and",
                conditions: [
                  {
                    variable_selector: ["http", "status_code"],
                    comparison_operator: "=",
                    value: "200",
                  },
                  {
                    variable_selector: ["http", "body"],
                    comparison_operator: "contains",
                    value: '"A"',
                  },
                ],
              },
            ],
          },
          { id: "answer", type: "answer", answer: "{{#http.status_code#}}" },
          end(["http", "body"], ["http", "headers", "X-Page"]),
        ],
        {
          edges: [
            { id: "e1", source: "start", target: "http" },
            { id: "e2", source: "http", target: "check" },
            { id: "e3", source: "check", sourceHandle: "ok", target: "answer" },
            { id: "e4", source: "answer", target: "end" },
          ],
        }
      )
    )
    expect(mockFetch.mock.calls[0][0]).toBe("https://a.example/refund")
    expect(outputs.answer).toMatchObject({ answer: { text: "200" } })
    expect(outputs.end).toEqual({
      value: { body: '[{"name":"A"},{"name":"B"}]', "headers.X-Page": "1" },
    })
  })

  it("reads the parameters an extractor found, and whether it found them all", async () => {
    mockComplete.mockImplementation(extraction({ city: "Oslo", nights: "3", tags: ["sea", "sun"] }))
    const { inputs, outputs } = await importAndRun(
      dsl(
        [
          {
            id: "extract",
            type: "parameter-extractor",
            model: MODEL,
            query: ["start", "query"],
            parameters: [
              { name: "city", type: "string", description: "Where", required: true },
              { name: "nights", type: "number", description: "How long" },
              { name: "tags", type: "array[string]", description: "Wishes" },
            ],
          },
          {
            id: "check",
            type: "if-else",
            cases: [
              {
                case_id: "ok",
                logical_operator: "and",
                conditions: [
                  {
                    variable_selector: ["extract", "__is_success"],
                    comparison_operator: "=",
                    value: "1",
                  },
                  {
                    variable_selector: ["extract", "city"],
                    comparison_operator: "is not",
                    value: "{{#start.query#}}",
                  },
                ],
              },
            ],
          },
          end(["extract", "city"], ["extract", "nights"], ["extract", "tags"]),
        ],
        {
          edges: [
            { id: "e1", source: "start", target: "extract" },
            { id: "e2", source: "extract", target: "check" },
            { id: "e3", source: "check", sourceHandle: "ok", target: "end" },
          ],
        }
      )
    )
    expect(inputs.extract).toMatchObject({
      input: "refund",
      schema: { city: "string", nights: "number", tags: "array" },
      hint: "city: Where\nnights: How long\ntags: Wishes Type: array[string].",
    })
    expect(outputs.end).toEqual({ value: { city: "Oslo", nights: 3, tags: ["sea", "sun"] } })
  })

  it("fills a plugin tool's arguments and reads its result", async () => {
    const { outputs, warnings } = await importAndRun(
      dsl(
        [
          {
            id: "tool",
            type: "tool",
            provider_id: "p",
            tool_name: "invoice",
            tool_parameters: {
              text: {
                type: "mixed",
                value: "{{#start.query#}} in {{#env.REGION#}}/{{#env.LIMIT#}}",
              },
              count: { type: "variable", value: ["start", "count"] },
              fixed: { type: "constant", value: true },
              old: "{{#start.query#}}",
            },
          },
          end(["tool", "text"], ["tool", "json"], ["tool", "total"]),
        ],
        {
          env: [
            { name: "REGION", value: "eu", value_type: "string" },
            { name: "LIMIT", value: 5, value_type: "number" },
          ],
        }
      )
    )
    expect(mockPluginTool.mock.calls[0][2]).toEqual({
      text: "refund in eu/5",
      count: 2,
      fixed: true,
      old: "refund",
    })
    expect(outputs.end).toEqual({
      value: { text: '{"total":12}', json: { total: 12 }, total: 12 },
    })
    expect(warnings.map((warning) => warning.code)).toEqual(Array(3).fill("reference_differs"))
  })

  it("reads an MCP tool's text and structured result", async () => {
    const { outputs } = await importAndRun(
      dsl([
        { id: "tool", type: "tool", provider_id: "p", tool_name: "invoice", tool_parameters: {} },
        end(["tool", "text"], ["tool", "json"], ["tool", "total"]),
      ]),
      {
        resolver: {
          resolveTool: async ({ toolName }) => ({ kind: "mcp", serverId: "srv", toolName }),
        },
      }
    )
    expect(outputs.end).toEqual({ value: { text: "12 euros", json: { total: 12 }, total: 12 } })
  })

  it("shows a human the earlier output and reads what they submit", async () => {
    const running = importAndRun(
      dsl(
        [
          {
            id: "llm",
            type: "llm",
            model: MODEL,
            prompt_template: [{ role: "user", text: "Draft" }],
          },
          {
            id: "human",
            type: "human-input",
            form_content: "Draft: {{#llm.text#}}\n{{#$output.note#}}",
            inputs: [{ type: "paragraph", output_variable_name: "note" }],
            user_actions: [{ id: "ok", title: "Approve" }],
          },
          end(["human", "note"], ["human", "__action_id"]),
        ],
        {
          edges: [
            { id: "e1", source: "start", target: "llm" },
            { id: "e2", source: "llm", target: "human" },
            { id: "e3", source: "human", sourceHandle: "ok", target: "end" },
          ],
        }
      )
    )
    const request = await humanInputRequest()
    expect(request.message).toBe("Draft: Model text\n")
    await submitHumanInput({
      requestId: request.id,
      actor: { id: "alice", isInitiator: true },
      actionId: "ok",
      values: { note: "Ship it" },
    })
    const { outputs } = await running
    expect(outputs.end).toEqual({ value: { note: "Ship it", __action_id: "ok" } })
  })

  it("puts a list into an answer as text", async () => {
    mockComplete.mockImplementation(extraction({ tags: ["sea", "sun"] }))
    const { outputs } = await importAndRun(
      dsl(
        [
          { id: "http", type: "http-request", method: "get", url: "https://a.example" },
          {
            id: "extract",
            type: "parameter-extractor",
            model: MODEL,
            query: ["http", "body"],
            parameters: [{ name: "tags", type: "array[string]", description: "Tags" }],
          },
          { id: "answer", type: "answer", answer: "{{#extract.tags#}}" },
        ],
        { mode: "advanced-chat" }
      )
    )
    expect(outputs.answer).toMatchObject({ answer: { text: '["sea","sun"]' } })
  })

  /** `start -> step`, then `ok` on success and `failed` on its fail branch. */
  const withFailBranch = (step: Record<string, unknown> & { id: string }, failed = "failed") =>
    dsl(
      [
        { ...step, error_strategy: "fail-branch" },
        { id: "ok", type: "template-transform", template: "ok", variables: [] },
        {
          id: "failed",
          type: "template-transform",
          template: failed,
          variables: [{ variable: "error", value_selector: [step.id, "error_message"] }],
        },
      ],
      {
        edges: [
          { id: "e1", source: "start", target: step.id },
          { id: "e2", source: step.id, sourceHandle: "source", target: "ok" },
          { id: "e3", source: step.id, sourceHandle: "fail-branch", target: "failed" },
        ],
      }
    )

  const http = (settings: Record<string, unknown> = {}) => ({
    id: "http",
    type: "http-request",
    method: "post",
    url: "https://a.example/items",
    authorization: { type: "no-auth", config: null },
    headers: "",
    params: "",
    body: { type: "none", data: [] },
    ...settings,
  })
  const sent = () => {
    const [url, init] = mockFetch.mock.calls[0]
    return { url, body: init?.body, headers: init?.headers as Record<string, string> }
  }

  describe("error handling", () => {
    it("takes the fail branch only when the step fails", async () => {
      const source = withFailBranch(http(), "{{ error }}")
      const succeeded = await importAndRun(source)
      expect(succeeded.outputs).toHaveProperty("ok")
      expect(succeeded.outputs).not.toHaveProperty("failed")

      mockFetch.mockResolvedValue(new Response("no", { status: 404 }))
      const failed = await importAndRun(source)
      expect(failed.outputs).not.toHaveProperty("ok")
      expect(failed.outputs.failed).toEqual({ rendered: "HTTP 404" })
    })

    it("takes a classifier's fail branch instead of a class", async () => {
      mockComplete.mockResolvedValue("Neither")
      const { outputs } = await importAndRun(
        dsl(
          [
            {
              id: "classify",
              type: "question-classifier",
              model: MODEL,
              query_variable_selector: ["start", "query"],
              classes: [{ id: "c1", name: "Billing" }],
              error_strategy: "fail-branch",
            },
            { id: "billing", type: "template-transform", template: "billing", variables: [] },
            { id: "failed", type: "template-transform", template: "failed", variables: [] },
          ],
          {
            edges: [
              { id: "e1", source: "start", target: "classify" },
              { id: "e2", source: "classify", sourceHandle: "c1", target: "billing" },
              { id: "e3", source: "classify", sourceHandle: "fail-branch", target: "failed" },
            ],
          }
        )
      )
      expect(outputs).toHaveProperty("failed")
      expect(outputs).not.toHaveProperty("billing")
    })

    it("goes on with the default values, under the names the references read", async () => {
      mockFetch.mockResolvedValue(new Response("no", { status: 404 }))
      const { outputs } = await importAndRun(
        dsl([
          http({
            error_strategy: "default-value",
            default_value: [
              { key: "body", type: "string", value: "nothing" },
              { key: "status_code", type: "number", value: "0" },
              { key: "headers", type: "object", value: '{"X-Page":"9"}' },
            ],
          }),
          end(["http", "body"], ["http", "status_code"], ["http", "headers", "X-Page"]),
        ])
      )
      expect(outputs.end).toEqual({
        value: { body: "nothing", status_code: 0, "headers.X-Page": "9" },
      })
    })

    it("retries as often as Dify does, and not at all when its retry is off", async () => {
      const failing = () =>
        mockFetch.mockReset().mockImplementation(async () => new Response("", { status: 503 }))
      failing()
      await importAndRun(withFailBranch(http()))
      expect(mockFetch).toHaveBeenCalledTimes(1)
      failing()
      await importAndRun(
        withFailBranch(
          http({ retry_config: { retry_enabled: true, max_retries: 2, retry_interval: 1 } })
        )
      )
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it("reports a strategy, a default value or an open branch it cannot carry over", async () => {
      const open = await preflight(dsl([http({ error_strategy: "fail-branch" })]))
      expect(open.ok).toBe(true)
      expect(reasons(open.warnings)).toContain("failBranchOpen")

      const retrieval = await preflight(
        dsl([
          {
            id: "kb",
            type: "knowledge-retrieval",
            query_variable_selector: ["start", "query"],
            dataset_ids: ["docs"],
            error_strategy: "default-value",
          },
        ])
      )
      expect(reasons(retrieval.blockers)).toEqual(["errorStrategyUnsupported"])

      const broken = await preflight(
        dsl([
          http({
            error_strategy: "default-value",
            default_value: [{ key: "headers", type: "object", value: "{" }],
          }),
        ])
      )
      expect(reasons(broken.blockers)).toEqual(["defaultValueUnsupported"])
    })
  })

  describe("http request settings", () => {
    it("sends the headers, with the content type of the body", async () => {
      await importAndRun(
        dsl([
          http({
            headers: "X-Query: {{#start.query#}}\nX-Empty\naccept:text/plain\n",
            body: { type: "raw-text", data: [{ type: "text", value: "Hi {{#start.query#}}" }] },
          }),
        ])
      )
      expect(sent()).toEqual({
        url: "https://a.example/items",
        body: "Hi refund",
        headers: {
          "X-Query": "refund",
          "X-Empty": "",
          Accept: "text/plain",
          "Content-Type": "text/plain",
        },
      })
    })

    it("puts the parameters into the url", async () => {
      const { warnings } = await importAndRun(
        dsl([
          http({
            method: "get",
            url: "https://a.example/items?page=1",
            params: "tag: a&b\nq:{{#start.query#}}\n",
          }),
        ])
      )
      expect(sent().url).toBe("https://a.example/items?page=1&tag=a%26b&q=refund")
      expect(reasons(warnings)).toContain("httpEncoding")
    })

    it.each([
      [
        "json",
        [{ id: "1", key: "", type: "text", value: '{"q":"{{#start.query#}}"}' }],
        '{"q":"refund"}',
        "application/json",
      ],
      [
        "x-www-form-urlencoded",
        [
          { key: "a b", type: "text", value: "1&2" },
          { key: "q", type: "text", value: "{{#start.query#}}" },
        ],
        "a%20b=1%262&q=refund",
        "application/x-www-form-urlencoded",
      ],
      ["json", '{"old":true}', '{"old":true}', "application/json"],
    ])("sends a %s body", async (type, data, body, contentType) => {
      await importAndRun(dsl([http({ body: { type, data } })]))
      expect(sent()).toMatchObject({ body, headers: { "Content-Type": contentType } })
    })

    it.each([
      [
        "httpHeaderName",
        { authorization: { type: "api-key", config: { type: "custom", header: "a b" } } },
      ],
      ["httpBody", { body: { type: "form-data", data: [{ key: "f", type: "file", file: [] }] } }],
      ["httpBody", { body: { type: "binary", data: [{ type: "file", file: ["start", "doc"] }] } }],
      ["httpMethod", { method: "head" }],
      ["httpHeaderName", { headers: "{{#start.query#}}: 1" }],
      ["httpSecret", { headers: "Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz" }],
    ])("blocks the import with %s", async (reason, settings) => {
      const result = await preflight(dsl([http(settings)]))
      expect(reasons(result.blockers)).toEqual([reason])
      expect(result.blockers[0].node).toBe("http")
    })

    it.each([
      [
        "httpKeyNotImported",
        { authorization: { type: "api-key", config: { type: "bearer", api_key: "k" } } },
      ],
      ["httpCredential", { headers: "Authorization: Bearer {{#start.query#}}" }],
      ["httpBodyUnsent", { method: "get", body: { type: "json", data: "{}" } }],
      ["httpJson", { body: { type: "json", data: "{'a': 1}" } }],
      ["httpTimeout", { timeout: { connect: 5, max_connect_timeout: 0 } }],
      ["httpCertificate", { ssl_verify: false }],
      ["httpStatus", {}],
    ])("warns with %s", async (reason, settings) => {
      const result = await preflight(dsl([http(settings)]))
      expect(result.ok).toBe(true)
      expect(reasons(result.warnings)).toContain(reason)
    })
  })

  describe("a request with an API key", () => {
    const FILE_KEY = "key-from-the-file"
    const ENTERED_KEY = "entered-by-hand-1"
    const CREDENTIAL_ID = "wfcred_0123456789abcdef"
    const request = (config: object) =>
      dsl([http({ authorization: { type: "api-key", config: { api_key: FILE_KEY, ...config } } })])

    it.each([
      [{ type: "bearer" }, { type: "bearer" }],
      [
        { type: "bearer", header: "X-Auth" },
        { type: "bearer", header: "X-Auth" },
      ],
      [{ type: "basic", header: "" }, { type: "basic" }],
      [
        { type: "custom", header: "X-API-Key" },
        { type: "header", header: "X-API-Key" },
      ],
      [{ type: "custom" }, { type: "header", header: "Authorization" }],
    ])("imports %j without the key", async (config, auth) => {
      const { workflow, ok } = await preflight(request(config))
      expect(ok).toBe(true)
      expect(workflow!.nodes.find((node) => node.id === "http")!.data.params.auth).toEqual(auth)
      expect(JSON.stringify(workflow)).not.toContain(FILE_KEY)
    })

    /** The imported workflow, with a key the user stored for `origin` bound to the step. */
    async function withStoredKey(origin: string) {
      await saveHttpCredential(CREDENTIAL_ID, { value: ENTERED_KEY, origin })
      const { workflow } = await preflight(request({ type: "bearer" }))
      const step = workflow!.nodes.find((node) => node.id === "http")!
      step.data.credentialRefs = { auth: CREDENTIAL_ID }
      return runWorkflow({
        workflow: workflow!,
        trigger: {
          workflowId: workflow!.id,
          kind: "trigger.manual",
          payload: { query: "refund" },
          originAt: 1,
        } as Parameters<typeof runWorkflow>[0]["trigger"],
      })
    }

    it("sends the stored key, and keeps it out of everything the run records", async () => {
      mockFetch.mockImplementation(
        async (_url, init) =>
          new Response(JSON.stringify({ echo: init?.headers }), {
            headers: { "content-type": "application/json" },
          })
      )
      const result = await withStoredKey("https://a.example")
      expect({ status: result.status, error: result.error }).toEqual({ status: "succeeded" })
      expect(sent().headers).toMatchObject({ Authorization: `Bearer ${ENTERED_KEY}` })
      const recorded = JSON.stringify([
        await listRunEvents(result.runId),
        await getDb().workflowRuns.get(result.runId),
        result,
      ])
      expect(recorded).toContain("***")
      expect(recorded).not.toContain(ENTERED_KEY)
    })

    it("fails before sending when the key belongs to another site", async () => {
      const result = await withStoredKey("https://other.example")
      expect(result.status).toBe("failed")
      expect(result.error?.message).toContain("may only be sent to https://other.example")
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe("model settings", () => {
    const llm = (settings: Record<string, unknown>) =>
      dsl([
        {
          id: "llm",
          type: "llm",
          model: MODEL,
          prompt_template: [{ role: "user", text: "Hi" }],
          ...settings,
        },
        end(["llm", "text"]),
      ])

    it("sends a completion prompt", async () => {
      const { inputs, outputs } = await importAndRun(
        llm({
          model: { ...MODEL, mode: "completion" },
          prompt_template: { text: "Finish: {{#start.query#}}", edition_type: "basic" },
        })
      )
      expect(inputs.llm).toMatchObject({ systemPrompt: "", userPrompt: "Finish: refund" })
      expect(outputs.end).toEqual({ value: { text: "Model text" } })
    })

    const jinja2_variables = [{ variable: "q", value_selector: ["start", "query"] }]

    it("fills in a Jinja prompt, of a chat or a completion model", async () => {
      const chat = await importAndRun(
        llm({
          prompt_config: { jinja2_variables },
          prompt_template: [
            { role: "system", text: "Be brief." },
            { role: "user", edition_type: "jinja2", text: "old", jinja2_text: "About {{ q }}" },
          ],
        })
      )
      expect(chat.inputs.llm).toMatchObject({
        systemPrompt: "Be brief.",
        userPrompt: "About refund",
      })
      const completion = await importAndRun(
        llm({
          prompt_config: { jinja2_variables },
          prompt_template: { edition_type: "jinja2", text: "", jinja2_text: "On {{ q }}" },
        })
      )
      expect(completion.inputs.llm.userPrompt).toBe("On refund")

      const loop = await preflight(
        llm({
          prompt_config: { jinja2_variables },
          prompt_template: [
            { role: "user", edition_type: "jinja2", jinja2_text: "{% if q %}x{% endif %}" },
          ],
        })
      )
      expect(reasons(loop.blockers)).toEqual(["jinjaUnsupported"])
    })

    it("keeps the temperature and the JSON format, and names the other parameters", async () => {
      mockComplete.mockResolvedValue("{}")
      const { inputs, warnings } = await importAndRun(
        llm({
          model: {
            ...MODEL,
            completion_params: {
              temperature: 0.2,
              response_format: "json_object",
              top_p: 0.5,
              max_tokens: 100,
              seed: null,
            },
          },
        })
      )
      expect(inputs.llm).toMatchObject({ temperature: 0.2, responseFormat: "json" })
      expect(warnings).toEqual([
        expect.objectContaining({
          reason: "modelParameters",
          values: { names: "top_p, max_tokens" },
          node: "llm",
        }),
      ])
      const hot = await preflight(
        llm({ model: { ...MODEL, completion_params: { temperature: 3 } } })
      )
      expect(reasons(hot.blockers)).toEqual(["paramsInvalid"])
    })

    it("reports the inputs of a model that are not carried over", async () => {
      const { warnings } = await preflight(
        llm({
          prompt_template: [
            { role: "user", text: "Hi" },
            { role: "assistant", text: "Hello" },
          ],
          memory: { window: { enabled: false } },
          vision: { enabled: true },
        })
      )
      expect(reasons(warnings)).toEqual(["assistantPrompt", "memory", "vision"])
    })

    it("gives a classifier and an extractor their instructions", async () => {
      mockComplete.mockImplementation(async (_prompt, options) =>
        options?.system?.startsWith("Extract data") ? '{"city":"Oslo"}' : "Billing"
      )
      const { inputs, warnings } = await importAndRun(
        dsl(
          [
            {
              id: "classify",
              type: "question-classifier",
              model: { ...MODEL, completion_params: { temperature: 0.7 } },
              query_variable_selector: ["start", "query"],
              classes: [{ id: "c1", name: "Billing" }],
              instruction: "A {{#start.query#}} is billing.",
            },
            {
              id: "extract",
              type: "parameter-extractor",
              model: MODEL,
              query: ["start", "query"],
              parameters: [{ name: "city", type: "string", description: "Where" }],
              instruction: "Read {{#start.query#}} closely.",
            },
          ],
          {
            edges: [
              { id: "e1", source: "start", target: "classify" },
              { id: "e2", source: "classify", sourceHandle: "c1", target: "extract" },
            ],
          }
        )
      )
      expect(inputs.classify.hint).toBe("A refund is billing.")
      expect(inputs.extract.hint).toBe("Read refund closely.\ncity: Where")
      expect(mockComplete.mock.calls.map(([, options]) => options?.system)).toEqual([
        expect.stringContaining("A refund is billing."),
        expect.stringContaining("Read refund closely."),
      ])
      expect(warnings).toEqual([
        expect.objectContaining({
          reason: "modelParametersFixed",
          values: { names: "temperature" },
        }),
      ])
    })
  })

  it("takes the timeout branch when nobody answers", async () => {
    const running = importAndRun(
      dsl(
        [
          {
            id: "human",
            type: "human-input",
            form_content: "Ok?",
            inputs: [],
            user_actions: [{ id: "ok", title: "Approve" }],
            timeout: 1,
            timeout_unit: "hour",
          },
          { id: "approved", type: "template-transform", template: "approved", variables: [] },
          { id: "late", type: "template-transform", template: "late", variables: [] },
        ],
        {
          edges: [
            { id: "e1", source: "start", target: "human" },
            { id: "e2", source: "human", sourceHandle: "ok", target: "approved" },
            { id: "e3", source: "human", sourceHandle: "__timeout__", target: "late" },
          ],
        }
      )
    )
    const { id, expiresAt } = await humanInputRequest()
    await decideWorkflowWaitpoint(id, {
      outcome: "timed_out",
      respondedBy: "timeout",
      resolvedAt: expiresAt,
    })
    const { outputs } = await running
    expect(outputs.late).toEqual({ rendered: "late" })
    expect(outputs).not.toHaveProperty("approved")
  })
})
