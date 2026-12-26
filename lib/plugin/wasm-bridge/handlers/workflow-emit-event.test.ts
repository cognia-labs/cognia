import type { PluginTriggerRejection } from "@cognia/plugin-contract/types/plugin/plugin-workflow"

import { MAX_PAYLOAD_BYTES } from "../protocol"

const mockDispatchPluginTrigger = jest.fn()

jest.mock("@/lib/plugin/bridge/plugin-trigger-dispatch", () => ({
  dispatchPluginTrigger: (...args: unknown[]) => mockDispatchPluginTrigger(...(args as [])),
}))

import { workflowEmitEvent } from "./workflow-emit-event"

const signal = () => new AbortController().signal
const payload = (over: Record<string, unknown> = {}) => ({
  workflowId: "wf-1",
  kind: "tick",
  payload: { n: 1 },
  ...over,
})

beforeEach(() => {
  jest.clearAllMocks()
  mockDispatchPluginTrigger.mockResolvedValue({ accepted: true, runId: "run-1", duplicate: false })
})

describe("success", () => {
  it("returns the receipt of an accepted event", async () => {
    await expect(workflowEmitEvent("p", payload(), signal())).resolves.toEqual({
      accepted: true,
      runId: "run-1",
      duplicate: false,
    })
  })

  it("forwards the plugin id, workflow, kind, payload, triggerId and eventId", async () => {
    await workflowEmitEvent(
      "acme.plugin",
      payload({ triggerId: "node-7", eventId: "delivery-7" }),
      signal()
    )
    expect(mockDispatchPluginTrigger).toHaveBeenCalledWith({
      pluginId: "acme.plugin",
      workflowId: "wf-1",
      kind: "tick",
      payload: { n: 1 },
      triggerId: "node-7",
      eventId: "delivery-7",
    })
  })

  it("omits ids that are not strings", async () => {
    await workflowEmitEvent("p", payload({ triggerId: 7, eventId: null }), signal())
    expect(mockDispatchPluginTrigger).toHaveBeenCalledWith(
      expect.objectContaining({ triggerId: undefined, eventId: undefined })
    )
  })
})

describe("rejection", () => {
  // dispatchPluginTrigger never throws: every refusal comes back as
  // { accepted: false }. A naive `await` + `return` would report all of these
  // as delivered.
  it.each([
    "not-registered",
    "not-deployed",
    "trigger-node-not-found",
    "ambiguous-trigger",
    "trigger-binding-invalid",
    "paused",
    "at-capacity",
    "muted",
    "dispatch-failed",
  ] satisfies PluginTriggerRejection[])(
    "maps %s to WORKFLOW_REJECTED and names it",
    async (reason) => {
      mockDispatchPluginTrigger.mockResolvedValue({ accepted: false, reason })
      const refused = workflowEmitEvent("p", payload(), signal())
      await expect(refused).rejects.toMatchObject({ code: "WORKFLOW_REJECTED" })
      await expect(refused).rejects.toThrow(reason)
    }
  )
})

describe("validation", () => {
  it.each([
    ["missing workflowId", { workflowId: undefined }],
    ["blank workflowId", { workflowId: "   " }],
    ["non-string workflowId", { workflowId: 5 }],
    ["missing kind", { kind: undefined }],
    ["blank kind", { kind: "" }],
  ])("rejects %s as INVALID_REQUEST", async (_label, over) => {
    await expect(workflowEmitEvent("p", payload(over), signal())).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    })
    expect(mockDispatchPluginTrigger).not.toHaveBeenCalled()
  })

  it("rejects an oversized payload before dispatching", async () => {
    const big = payload({ payload: { blob: "x".repeat(MAX_PAYLOAD_BYTES) } })
    await expect(workflowEmitEvent("p", big, signal())).rejects.toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
    })
    expect(mockDispatchPluginTrigger).not.toHaveBeenCalled()
  })

  it("rejects an unserializable payload", async () => {
    const cyclic: Record<string, unknown> = payload()
    cyclic.self = cyclic
    await expect(workflowEmitEvent("p", cyclic, signal())).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    })
  })
})

describe("cancellation", () => {
  it("reports CANCELLED when the request was aborted during dispatch", async () => {
    const controller = new AbortController()
    mockDispatchPluginTrigger.mockImplementation(async () => {
      controller.abort()
      return { accepted: true, runId: "run-1", duplicate: false }
    })
    await expect(workflowEmitEvent("p", payload(), controller.signal)).rejects.toMatchObject({
      code: "CANCELLED",
    })
  })
})
