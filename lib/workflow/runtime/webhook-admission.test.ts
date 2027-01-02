jest.mock("./tauri-bridge", () => ({ respondToWebhook: jest.fn() }))
jest.mock("./webhook-reply", () => ({
  ...jest.requireActual<typeof import("./webhook-reply")>("./webhook-reply"),
  waitForWebhookReply: jest.fn(),
}))

import type { TriggerEvent } from "@cognia/plugin-contract/types/workflow/visual"
import { WorkflowAdmissionError } from "./execution-authority"
import {
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_HANDOFF_ID_HEADER,
  WEBHOOK_RUN_ID_HEADER,
  webhookAdmissionAck,
  webhookAdmissionIdOf,
  webhookAdmittedReply,
  webhookHoldsResponse,
  webhookRejectedReply,
} from "./webhook-admission"
import { waitForWebhookReply } from "./webhook-reply"

const awaited = jest.mocked(waitForWebhookReply)

beforeEach(() => awaited.mockReset())

function webhook(payload: Record<string, unknown>): TriggerEvent {
  return { workflowId: "wf", kind: "trigger.webhook", triggerId: "t", originAt: 1, payload }
}

describe("webhook admission receipts", () => {
  it("reads the admission and response correlation ids only from webhook events", () => {
    expect(webhookAdmissionIdOf(webhook({ admissionId: "wha_1" }))).toBe("wha_1")
    expect(webhookAdmissionIdOf(webhook({ admissionId: "" }))).toBeUndefined()
    expect(
      webhookAdmissionIdOf({ ...webhook({ admissionId: "wha_1" }), kind: "trigger.cron" })
    ).toBeUndefined()
    expect(webhookHoldsResponse(webhook({ correlationId: "whr_1" }))).toBe(true)
    expect(webhookHoldsResponse(webhook({ admissionId: "wha_1" }))).toBe(false)
    expect(
      webhookHoldsResponse({ ...webhook({ correlationId: "whr_1" }), kind: "trigger.cron" })
    ).toBe(false)
  })

  it("acknowledges a run or a handoff with a 2xx receipt header", () => {
    expect(webhookAdmittedReply({ kind: "run", runId: "run_1" }, webhook({}))).toEqual({
      status: 202,
      body: "",
      headers: { [WEBHOOK_RUN_ID_HEADER]: "run_1", [WEBHOOK_DELIVERY_HEADER]: "no-id" },
    })
    expect(
      webhookAdmittedReply(
        { kind: "handoff", dispatchId: "hdq_1", targetRef: "host-b" },
        webhook({})
      ).headers
    ).toEqual({ [WEBHOOK_HANDOFF_ID_HEADER]: "hdq_1", [WEBHOOK_DELIVERY_HEADER]: "no-id" })
  })

  it("says whether a request with a delivery id started its run or joined one", () => {
    const named = { ...webhook({}), occurrenceKey: "delivery-1" }
    const deliveryOf = (reused: boolean) =>
      webhookAdmittedReply(
        { kind: "run", runId: "run_1", ...(reused ? { reused: true as const } : {}) },
        named
      ).headers[WEBHOOK_DELIVERY_HEADER]
    expect(deliveryOf(false)).toBe("new")
    expect(deliveryOf(true)).toBe("duplicate")
  })

  it.each([
    ["deployment-not-found", 404],
    ["scope-denied", 403],
    ["input-schema-violation", 422],
    ["trigger-binding-invalid", 409],
    ["dependency-not-deployed", 409],
  ])("maps the %s refusal to HTTP %i with a JSON body", (code, status) => {
    const reply = webhookRejectedReply(new WorkflowAdmissionError(code, `refused: ${code}`))
    expect(reply.status).toBe(status)
    expect(reply.headers["content-type"]).toBe("application/json")
    expect(reply.headers["retry-after"]).toBeUndefined()
    expect(JSON.parse(reply.body)).toEqual({ error: `refused: ${code}`, code })
  })

  it.each(["workflow-concurrency-limit", "workflow-queue-full"])(
    "asks the sender to retry when the workflow is full: %s",
    (code) => {
      const reply = webhookRejectedReply(new WorkflowAdmissionError(code, "busy"))
      expect(reply.status).toBe(503)
      expect(reply.headers["retry-after"]).toBe("5")
    }
  )

  it("answers an unexpected failure with 503 and does not leak its message", () => {
    const reply = webhookRejectedReply(new Error("disk I/O error at /secret/path"))
    expect(reply.status).toBe(503)
    expect(reply.headers["retry-after"]).toBe("5")
    expect(reply.body).not.toContain("/secret/path")
  })

  it("sends exactly one acknowledgement per event, the first outcome", async () => {
    const respond = jest.fn().mockResolvedValue(true)
    const ack = webhookAdmissionAck(webhook({ admissionId: "wha_7" }), respond)!
    await ack.admitted({ kind: "run", runId: "run_7" })
    await ack.rejected(new Error("thrown by the run after admission"))
    expect(respond).toHaveBeenCalledTimes(1)
    expect(respond).toHaveBeenCalledWith(
      "wha_7",
      webhookAdmittedReply({ kind: "run", runId: "run_7" }, webhook({}))
    )
    expect(awaited).not.toHaveBeenCalled()
  })

  it("answers the held request of a repeated delivery with the run's reply", async () => {
    const reply = { status: 201, body: "done", headers: { "x-from": "run" } }
    awaited.mockResolvedValue(reply)
    const respond = jest.fn().mockResolvedValue(true)
    const event = webhook({ admissionId: "wha_2", correlationId: "whr_3" })
    const ack = webhookAdmissionAck({ ...event, occurrenceKey: "delivery-1" }, respond)!
    await ack.admitted({ kind: "run", runId: "run_1", reused: true })
    await ack.admitted({ kind: "run", runId: "run_1", reused: true })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(awaited).toHaveBeenCalledTimes(1)
    expect(awaited).toHaveBeenCalledWith("run_1", true)
    expect(respond.mock.calls.map(([id]) => id)).toEqual(["wha_2", "whr_3"])
    expect(respond).toHaveBeenLastCalledWith("whr_3", reply)
  })

  it("follows a first delivery too, and stops when the router no longer waits", async () => {
    awaited.mockResolvedValue(undefined)
    const event = webhook({ admissionId: "wha_4", correlationId: "whr_5" })
    const waiting = jest.fn().mockResolvedValue(true)
    await webhookAdmissionAck(event, waiting)!.admitted({ kind: "run", runId: "run_1" })
    expect(awaited).toHaveBeenCalledWith("run_1", false)
    expect(waiting).toHaveBeenCalledTimes(1)

    awaited.mockClear()
    const gone = jest.fn().mockResolvedValue(false)
    await webhookAdmissionAck(event, gone)!.admitted({ kind: "run", runId: "run_1" })
    expect(awaited).not.toHaveBeenCalled()
  })

  it("answers a held request whose run went to another Host with the handoff", async () => {
    const respond = jest.fn().mockResolvedValue(true)
    const event = webhook({ admissionId: "wha_6", correlationId: "whr_7" })
    await webhookAdmissionAck(event, respond)!.admitted({
      kind: "handoff",
      dispatchId: "hdq_1",
      targetRef: "host-b",
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const [id, reply] = respond.mock.calls.at(-1)!
    expect(id).toBe("whr_7")
    expect(reply.status).toBe(202)
    expect(JSON.parse(reply.body)).toEqual({ status: "accepted", handoffId: "hdq_1" })
  })

  it("has nothing to acknowledge for a non-webhook event or a failed IPC", async () => {
    expect(webhookAdmissionAck({ ...webhook({}), kind: "trigger.cron" })).toBeUndefined()
    const respond = jest.fn().mockRejectedValue(new Error("native plane down"))
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const ack = webhookAdmissionAck(webhook({ admissionId: "wha_8" }), respond)!
    await expect(ack.rejected(new Error("x"))).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
