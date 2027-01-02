/** @jest-environment jsdom */
jest.mock("@/lib/network/proxy-fetch", () => ({ proxyFetch: jest.fn() }))
jest.mock("@/lib/workflow/runtime/tauri-bridge", () => ({
  ...jest.requireActual("@/lib/workflow/runtime/tauri-bridge"),
  respondToWebhook: jest.fn(),
}))

import { readFileSync } from "node:fs"
import { join } from "node:path"

import "./flow"
import { getExecutor } from "../registry"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { LOCAL_PERSON_RUN, startToolExecutionRun } from "@/lib/execution/acting-authority"
import { PersonalSinkWithheldError } from "@/lib/execution/personal-sink"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { mayRunAgain } from "@/lib/workflow/runtime/step-repeat"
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

  it("can be published, because the guest cannot reach the host", () => {
    expect(collectWorkflowPublishProblems(codeNode().workflow)).toEqual([])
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

describe("flow.wait for a duration", () => {
  const DAY = 86_400_000
  const wait = (durationMs: number, signal = new AbortController().signal) =>
    getExecutor("flow.wait", 1)!.execute({
      runId: "run_wait",
      workflowId: "wf_wait",
      stepId: "pause",
      stepKey: "loop#2#pause",
      upstream: {},
      params: { durationMs },
      trigger: { payload: {}, originAt: 1 },
      signal,
      log: jest.fn(),
    } as never)
  const row = () => getDb().workflowWaitpoints.get("wpe_run_wait_loop#2#pause")

  it("records when it ends, and waits longer than a timer can count", async () => {
    const stop = new AbortController()
    const before = Date.now()
    const waiting = wait(30 * DAY, stop.signal)
    const settled = jest.fn()
    waiting.then(settled, settled)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(settled).not.toHaveBeenCalled()
    const pending = await row()
    expect(pending).toMatchObject({ kind: "timer", status: "pending", stepId: "pause" })
    expect(pending!.expiresAt).toBeGreaterThanOrEqual(before + 30 * DAY)
    // Stopping the run ends the wait with it.
    stop.abort(new Error("cancelled"))
    await expect(waiting).rejects.toThrow(/aborted/)
    expect((await row())?.status).toBe("cancelled")
  })

  it("waits only for what is left when the run resumes", async () => {
    const now = Date.now()
    await getDb().workflowWaitpoints.put({
      id: "wpe_run_wait_loop#2#pause",
      kind: "timer",
      status: "pending",
      runId: "run_wait",
      workflowId: "wf_wait",
      stepId: "pause",
      key: "timer",
      createdAt: now - DAY,
      notBefore: 1,
      expiresAt: now + 40,
      updatedAt: now - DAY,
    })
    await expect(wait(DAY)).resolves.toEqual({ output: { waitedMs: DAY } })
    expect(Date.now() - now).toBeGreaterThanOrEqual(35)
    expect(Date.now() - now).toBeLessThan(5_000)
    expect((await row())?.status).toBe("timed_out")
  })
})

describe("io.http after an answer that does not say whether the request was carried out", () => {
  const executor = () => getExecutor("io.http" as never, 1)!
  const failedRequest = async (params: Record<string, unknown>, status: number) => {
    await startToolExecutionRun(undefined, {
      runId: "execution:workflow:http-again",
      localAuthorization: LOCAL_PERSON_RUN,
    })
    jest.mocked(proxyFetch).mockResolvedValue({
      ok: false,
      status,
      headers: new Map(),
      text: async () => "",
    } as never)
    return executor()
      .execute({
        runId: "http-again",
        workflowId: "wf",
        stepId: "http",
        params: { url: "https://api.test/orders", ...params },
        upstream: {},
        trigger: { workflowId: "wf", kind: "trigger.manual", payload: {}, originAt: 1 },
        signal: new AbortController().signal,
        log: () => undefined,
        resolveSecret: async () => undefined,
      } as never)
      .then(
        () => undefined,
        (error: { retryable?: boolean }) => error
      )
  }

  // A gateway answers 503 when the server behind it dropped the connection.
  it.each([500, 502, 503, 504])(
    "leaves a write that got %i to what its author said",
    async (code) => {
      const error = await failedRequest({ method: "POST" }, code)
      expect(error).toMatchObject({ message: `HTTP ${code}` })
      expect(error?.retryable).toBeUndefined()
      expect(mayRunAgain(executor(), { data: { label: "", params: {} } }, { method: "POST" })).toBe(
        false
      )
    }
  )

  it.each([
    ["a read", { method: "GET" }],
    [
      "a write the receiver can tell apart",
      { method: "POST", headers: { "Idempotency-Key": "k" } },
    ],
  ])("sends %s again", async (_what, params) => {
    expect((await failedRequest(params, 503))?.retryable).toBe(true)
  })

  it("does not repeat a refusal", async () => {
    expect((await failedRequest({ method: "GET" }, 404))?.retryable).toBe(false)
  })
})
