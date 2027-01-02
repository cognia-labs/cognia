import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"

import {
  OpenApiCallError,
  OpenApiOutcomeError,
  type callOpenApiOperation,
} from "@/lib/external-services/openapi/call"
import { nodeCatalogEntry } from "@/lib/workflow/nodes/catalog"
import { getExecutor } from "@/lib/workflow/nodes/registry"
import { StepOutcomeUnknownError } from "@/lib/workflow/runtime/run-stop"
import { workflowNodeKinds } from "./workflow-nodes"

const mockCall = jest.fn<
  ReturnType<typeof callOpenApiOperation>,
  Parameters<typeof callOpenApiOperation>
>()
jest.mock("@/lib/external-services/openapi/call", () => ({
  ...jest.requireActual<object>("@/lib/external-services/openapi/call"),
  callOpenApiOperation: (...args: Parameters<typeof callOpenApiOperation>) => mockCall(...args),
}))
jest.mock("@/lib/external-services/openapi/services", () => ({
  ...jest.requireActual<object>("@/lib/external-services/openapi/services"),
  getOpenApiService: async () => ({
    provider: {
      operations: [
        { operationId: "getTicket", risk: "read" },
        { operationId: "dropTicket", risk: "destructive" },
      ],
    },
  }),
}))

const READ = "action.openapi.read"
const WRITE = "action.openapi.write"

const run = (kind: string, params: Record<string, unknown>) =>
  getExecutor(kind as never, 1)!.execute({
    runId: "run-1",
    workflowId: "wf-1",
    stepId: "step-1",
    params: { connectionId: "c1", ...params },
  } as unknown as StepExecutionContext)

const answer = (status: number, data: unknown = {}) => ({
  ok: status < 400,
  status,
  headers: {},
  data,
})

beforeEach(() => mockCall.mockReset().mockResolvedValue(answer(200, { id: "7" })))

describe("imported API steps", () => {
  it("registers both steps with a palette entry", () => {
    expect(workflowNodeKinds).toEqual([READ, WRITE])
    for (const kind of workflowNodeKinds) {
      expect(getExecutor(kind, 1)).toBeDefined()
      expect(nodeCatalogEntry(kind)).toMatchObject({
        category: "action",
        label: expect.stringContaining("imported API"),
      })
    }
    // A change must not be sent again because its step failed.
    expect(getExecutor(WRITE as never, 1)?.retryable).toBe(false)
    expect(getExecutor(READ as never, 1)?.retryable).not.toBe(false)
  })

  it("calls for the run, with input written as an object or as text", async () => {
    const args = { path: { id: "7" } }
    await expect(run(READ, { operationId: "getTicket", args })).resolves.toEqual({
      output: {
        connectionId: "c1",
        operationId: "getTicket",
        status: 200,
        ok: true,
        headers: {},
        data: { id: "7" },
      },
    })
    await run(READ, { operationId: "getTicket", args: JSON.stringify(args) })
    await run(READ, { operationId: "getTicket", args: "" })
    expect(mockCall.mock.calls.map(([input]) => input.args)).toEqual([args, args, {}])
    expect(mockCall.mock.calls[0][0].caller).toEqual({
      surface: "workflow",
      workflowId: "wf-1",
      runId: "run-1",
    })
  })

  it.each([
    ["no API", { connectionId: "", operationId: "getTicket" }],
    ["no operation", { operationId: " " }],
    ["input that is not an object", { operationId: "getTicket", args: "[1]" }],
    ["input that is not JSON", { operationId: "getTicket", args: "{" }],
  ])("refuses a step with %s", async (_name, params) => {
    await expect(run(READ, params)).rejects.toMatchObject({ retryable: false })
    expect(mockCall).not.toHaveBeenCalled()
  })

  it("keeps a change out of the step that only reads", async () => {
    await expect(run(READ, { operationId: "dropTicket" })).rejects.toThrow(WRITE)
    await expect(run(WRITE, { operationId: "getTicket" })).rejects.toThrow(READ)
    expect(mockCall).not.toHaveBeenCalled()
  })

  it("does not repeat a refusal", async () => {
    mockCall.mockRejectedValue(new OpenApiCallError("grant-required", "allow it"))
    await expect(run(WRITE, { operationId: "dropTicket" })).rejects.toMatchObject({
      message: "allow it",
      retryable: false,
    })
  })

  it("stops the run when nobody knows whether a change happened", async () => {
    mockCall.mockRejectedValue(new OpenApiOutcomeError("lost"))
    await expect(run(WRITE, { operationId: "dropTicket" })).rejects.toBeInstanceOf(
      StepOutcomeUnknownError
    )
    await expect(run(READ, { operationId: "getTicket" })).rejects.not.toBeInstanceOf(
      StepOutcomeUnknownError
    )
  })

  it("fails on an error status with the answer, and retries only what may pass", async () => {
    mockCall.mockResolvedValue(answer(404, { message: "gone" }))
    const definite = await run(READ, { operationId: "getTicket" }).catch((error) => error)
    expect(definite).toMatchObject({
      retryable: false,
      stepOutput: { status: 404, data: { message: "gone" } },
    })
    mockCall.mockResolvedValue(answer(503))
    const transient = await run(READ, { operationId: "getTicket" }).catch((error) => error)
    expect(transient).toMatchObject({ stepOutput: { status: 503 } })
    expect(transient.retryable).toBeUndefined()
  })
})
