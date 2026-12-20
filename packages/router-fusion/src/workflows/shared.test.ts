import { z } from "zod"

import type { VerificationCheck } from "../contracts/schemas"
import { aggregateVerificationChecks, createJsonFormatRepairCaller, refusedReceipt } from "./shared"

describe("router-fusion workflow shared helpers", () => {
  it("builds a refused receipt bound to the intent id and refusal code", () => {
    expect(refusedReceipt({ id: "call-1", name: "bash", arguments: {} }, "POLICY_DENIED")).toEqual({
      operationId: "refused:call-1",
      toolCallId: "call-1",
      name: "bash",
      status: "refused",
      refusalCode: "POLICY_DENIED",
      evidence: [],
      summary: "refused: POLICY_DENIED",
    })
  })

  it("aggregates checks with failed > inconclusive > passed precedence", () => {
    const mk = (status: VerificationCheck["status"]): VerificationCheck => ({
      check_id: status,
      kind: "test",
      status,
      summary: status,
      executed_by: "runtime",
      artifact_refs: [],
    })
    expect(aggregateVerificationChecks([mk("passed")])).toBe("passed")
    expect(aggregateVerificationChecks([mk("passed"), mk("inconclusive")])).toBe("inconclusive")
    expect(aggregateVerificationChecks([mk("inconclusive"), mk("failed")])).toBe("failed")
  })

  it("repairs invalid JSON once when repair budget allows", async () => {
    let repairs = 0
    const call = jest
      .fn()
      .mockResolvedValueOnce({ text: "not json" })
      .mockResolvedValueOnce({ text: JSON.stringify({ answer: 42 }) })
    const callForJson = createJsonFormatRepairCaller({
      call,
      canRepair: () => repairs < 1,
      consumeRepair: () => {
        repairs += 1
      },
    })
    const out = await callForJson(
      "lead",
      "dep-1",
      "step-1",
      [{ role: "user", content: "hi" }],
      { type: "object" },
      z.object({ answer: z.number() }),
      { reserve: 100, maxOutputTokens: 100 }
    )
    expect(out).toEqual({ answer: 42 })
    expect(repairs).toBe(1)
    expect(call).toHaveBeenCalledTimes(2)
    expect(call.mock.calls[1][2]).toBe("step-1:format_repair")
  })

  it("returns null without calling repair when repair budget is exhausted", async () => {
    const call = jest.fn().mockResolvedValueOnce({ text: "broken" })
    const callForJson = createJsonFormatRepairCaller({
      call,
      canRepair: () => false,
      consumeRepair: jest.fn(),
    })
    const out = await callForJson(
      "lead",
      "dep-1",
      "step-1",
      [{ role: "user", content: "hi" }],
      { type: "object" },
      z.object({ answer: z.number() }),
      { reserve: 100, maxOutputTokens: 100 }
    )
    expect(out).toBeNull()
    expect(call).toHaveBeenCalledTimes(1)
  })
})
