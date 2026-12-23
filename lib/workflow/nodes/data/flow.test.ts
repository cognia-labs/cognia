/** @jest-environment jsdom */
jest.mock("@/lib/network/proxy-fetch", () => ({ proxyFetch: jest.fn() }))
jest.mock("@/lib/workflow/runtime/tauri-bridge", () => ({ respondToWebhook: jest.fn() }))

import { readFileSync } from "node:fs"
import { join } from "node:path"

import "./flow"
import { getExecutor } from "../registry"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { LOCAL_PERSON_RUN, startToolExecutionRun } from "@/lib/execution/acting-authority"
import { PersonalSinkWithheldError } from "@/lib/execution/personal-sink"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { respondToWebhook } from "@/lib/workflow/runtime/tauri-bridge"
import { parseWorkflowsImport } from "@/lib/workflow/editor/workflow-json"
import { collectWorkflowPublishProblems } from "@/lib/workflow/publish/publish-validation"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

describe("flow-data-nodes registration", () => {
  it.each([
    ["data.aggregate", 1],
    ["data.code", 1],
    ["data.template", 1],
    ["data.transform", 1],
    ["flow.branch", 2],
    ["flow.break", 1],
    ["flow.catch", 1],
    ["flow.continue", 1],
    ["flow.join", 1],
    ["flow.set", 1],
    ["flow.split", 1],
    ["flow.subworkflow", 1],
    ["flow.switch", 2],
    ["flow.wait", 1],
    ["io.http", 1],
    ["io.output", 1],
    ["io.answer", 1],
    ["io.webhook.respond", 1],
  ])("registers %s@%s", (kind, version) => {
    expect(getExecutor(kind as never, version)).toBeDefined()
  })

  it.each([
    ["flow.branch", 1],
    ["flow.switch", 1],
    ["flow.loop", 1],
    ["flow.loop", 2],
  ])("registers no %s@%s executor", (kind, version) => {
    expect(getExecutor(kind as never, version)).toBeUndefined()
  })
})

it.each(["io.http", "io.webhook.respond"])(
  "withholds the %s personal payload before its transport",
  async (kind) => {
    await startToolExecutionRun(undefined, {
      runId: "execution:workflow:workflow-run",
      localAuthorization: LOCAL_PERSON_RUN,
    })
    await getDb().executionRuns.update("execution:workflow:workflow-run", {
      personalMarks: [{ person: { kind: "local-person" }, source: "calendar", markedAt: 1 }],
    })
    const ctx = {
      runId: "workflow-run",
      workflowId: "workflow",
      stepId: "step",
      upstream: {},
      params:
        kind === "io.http"
          ? { url: "https://api.test/write", method: "POST", body: "private summary" }
          : { body: "private summary" },
      trigger: { payload: { correlationId: "inbound-request" } },
      log: jest.fn(),
    }
    await expect(getExecutor(kind as never, 1)!.execute(ctx as never)).rejects.toBeInstanceOf(
      PersonalSinkWithheldError
    )
    expect(proxyFetch).not.toHaveBeenCalled()
    expect(respondToWebhook).not.toHaveBeenCalled()
  }
)

describe("a manual start whose inputs share a name with run metadata", () => {
  const ctx = (params: unknown, payload: unknown, parentRunId?: string) =>
    ({
      runId: "run",
      workflowId: "workflow",
      stepId: "step",
      upstream: {},
      params,
      trigger: { workflowId: "workflow", kind: "trigger.manual", payload, originAt: 1 },
      ...(parentRunId ? { lineage: { rootRunId: "run_0", parentRunId } } : {}),
      log: jest.fn(),
    }) as never

  it("limits nested calls by the runs that called, not by an input named depth", async () => {
    for (let n = 0; n < 10; n++) {
      await getDb().workflowRuns.add({
        id: `run_${n}`,
        lineage: { rootRunId: "run_0", ...(n > 0 ? { parentRunId: `run_${n - 1}` } : {}) },
      } as never)
    }
    const call = getExecutor("flow.subworkflow", 1)!
    const params = { workflowId: "wf_missing" }
    await expect(call.execute(ctx(params, { depth: 0 }, "run_9"))).rejects.toThrow(
      "recursion depth 10 exceeds limit 10"
    )
    await expect(call.execute(ctx(params, { depth: 99 }, "run_8"))).rejects.toThrow(
      "wf_missing is not deployed"
    )
  })

  it("does not answer a held webhook named by an input", async () => {
    jest.mocked(respondToWebhook).mockClear()
    const result = await getExecutor("io.webhook.respond", 1)!.execute(
      ctx({ body: "hi" }, { correlationId: "someone-elses-request" })
    )
    expect(result.output).toMatchObject({ body: "hi", deliveryDeferred: true })
    expect(respondToWebhook).not.toHaveBeenCalled()
  })
})

// Keep the original recovery fixture as an isolation regression.
describe("the Brain-exit workflow fixture (ADR-0260 S5)", () => {
  const fixture = readFileSync(
    join(process.cwd(), "tests/e2e/fixtures/recovery/exit-workflow.json"),
    "utf8"
  )

  class Exited extends Error {
    constructor(readonly code: unknown) {
      super(`process.exit(${String(code)})`)
    }
  }

  function codeNode() {
    const [workflow] = parseWorkflowsImport(fixture)
    const node = workflow.nodes?.find((candidate) => candidate.type === "data.code")
    if (!node) throw new Error("the fixture has no data.code node")
    return { workflow: workflow as VisualWorkflow, node }
  }

  function run(params: unknown) {
    return getExecutor("data.code" as never, 1)!.execute({
      runId: "workflow-run",
      workflowId: "wf_recovery_exit",
      stepId: "exit",
      upstream: {},
      params,
      trigger: {},
      log: jest.fn(),
    } as never)
  }

  afterEach(() => jest.restoreAllMocks())

  it("imports as a valid workflow whose code node is data.code@1", () => {
    const { node } = codeNode()
    expect(node.typeVersion).toBe(1)
  })

  it("keeps the host process out of the guest", async () => {
    const exit = jest.spyOn(process, "exit").mockImplementation((code) => {
      throw new Exited(code)
    })
    jest.spyOn(console, "log").mockImplementation(() => {})
    const { node } = codeNode()
    await expect(run(node.data.params)).rejects.toThrow("no host process to exit here")
    expect(exit).not.toHaveBeenCalled()
  })

  it("cannot be published, so only a draft run or an older version runs it", () => {
    const { workflow } = codeNode()
    expect(collectWorkflowPublishProblems(workflow)).toContainEqual(
      expect.objectContaining({ code: "legacyCodeNode", nodeId: "exit" })
    )
  })
})

it("bounds HTTP reads and excludes the original URL from error messages", async () => {
  jest.mocked(proxyFetch).mockResolvedValueOnce({
    ok: false,
    status: 403,
    statusText: "Forbidden",
    headers: new Map(),
    text: async () => "",
  } as unknown as Response)
  await startToolExecutionRun(undefined, {
    runId: "execution:workflow:http1",
    localAuthorization: LOCAL_PERSON_RUN,
  })
  const url = "https://example.org/private"
  await expect(
    getExecutor("io.http" as never, 1)!.execute({
      params: { url },
      runId: "http1",
      trigger: {},
      upstream: {},
    } as never)
  ).rejects.toThrow(/^HTTP 403$/)
  expect(proxyFetch).toHaveBeenCalledWith(
    url,
    expect.objectContaining({ blockPrivateHosts: true, maxResponseBytes: expect.any(Number) })
  )
})
