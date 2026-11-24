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
import type { VisualWorkflow } from "@/types/workflow/visual"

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

// ADR-0260 S5 repro: a workflow that ends the Host process running it. The
// fixture is the file a person would import; the headless Brain runs
// `data.code@1` in its own process, so `process.exit` there ends the Brain,
// and a run left in flight would replay into the next start unless the boot
// replay gate holds it.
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

  it("reaches the Host process through the in-process executor", async () => {
    const exit = jest.spyOn(process, "exit").mockImplementation((code) => {
      throw new Exited(code)
    })
    jest.spyOn(console, "log").mockImplementation(() => {})
    const { node } = codeNode()
    await expect(run(node.data.params)).rejects.toThrow("data.code failed: process.exit(70)")
    expect(exit).toHaveBeenCalledWith(70)
  })

  it("cannot be published, so only a draft run or an older version runs it", () => {
    const { workflow } = codeNode()
    expect(collectWorkflowPublishProblems(workflow)).toContainEqual(
      expect.objectContaining({ code: "legacyCodeNode", nodeId: "exit" })
    )
  })
})
