import type { ServerResponse } from "node:http"
import { observeProxyAnswer, openProxyLedger } from "./proxy-ledger"
const db = { mode: "read-only", ensureFusionSnapshot: jest.fn(), flush: jest.fn() }
jest.mock("./db/bootstrap", () => ({
  cliStoreMayHoldRows: () => true,
  ensureCliDb: async () => db,
}))
jest.mock("@/lib/router-fusion/gate/current-settings", () => ({
  currentRouterFusionGateSettings: async () => ({
    routerFusion: { enabled: true, surfaces: { gatewayPassthroughLedger: true } },
  }),
}))
const reservePassthroughCall = jest.fn()
const settlePassthroughCall = jest.fn()
jest.mock("@/lib/router-fusion/gate/load-engine", () => ({
  loadRouterFusionHost: async () => ({ reservePassthroughCall, settlePassthroughCall }),
}))
it("never claims a reservation on a follower or a host without FusionDB persistence", async () => {
  for (const mode of ["read-only", "writer"]) {
    db.mode = mode
    db.ensureFusionSnapshot.mockResolvedValue(false)
    const setHeader = jest.fn()
    const reserve = await openProxyLedger({ setHeader } as unknown as ServerResponse)
    expect(reserve).toBeNull()
    expect(setHeader).toHaveBeenCalledWith("x-cognia-ledger", "bypassed")
    expect(reservePassthroughCall).not.toHaveBeenCalled()
  }
})
it("releases an unpersisted reservation before bypassing on a failed flush", async () => {
  db.mode = "writer"
  db.ensureFusionSnapshot.mockResolvedValue(true)
  db.flush.mockRejectedValueOnce(new Error("disk unavailable"))
  reservePassthroughCall.mockResolvedValue({ kind: "reserved", runId: "r", attemptId: "a" })
  settlePassthroughCall.mockResolvedValue({ sealed: true })
  const setHeader = jest.fn()
  const res = { setHeader } as unknown as ServerResponse
  const reserve = await openProxyLedger(res)
  await expect(reserve!("openai", '{"model":"fixture"}', res)).resolves.toBeNull()
  expect(settlePassthroughCall).toHaveBeenCalledWith(
    expect.objectContaining({ outcome: "failed", errorClass: "not_sent" })
  )
  expect(setHeader).toHaveBeenCalledWith("x-cognia-ledger", "bypassed")
})
it("holds exactly once on an abort or a missing terminal event", async () => {
  for (const status of [undefined, 200]) {
    const settle = jest.fn(async () => {})
    const attempt = observeProxyAnswer(true, settle)
    attempt.observe(Buffer.from('data: {"usage":{"input_tokens":3,"output_tokens":4}}\n'))
    await attempt.finish(status)
    await attempt.finish(200)
    expect(settle).toHaveBeenCalledTimes(1)
    expect(settle).toHaveBeenCalledWith(expect.objectContaining({ outcome: "unknown" }))
  }
})
it("reads a chat usage block split across arbitrary response chunks and does not double-count cache", async () => {
  const settle = jest.fn(async () => {})
  const attempt = observeProxyAnswer(true, settle)
  const raw = Buffer.from(
    'data: {"usage":{"prompt_tokens":12,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":8}}}\r\n\r\ndata: [DONE]\r\n'
  )
  for (const byte of raw) attempt.observe(Buffer.from([byte]))
  await attempt.finish(200)
  expect(settle).toHaveBeenCalledWith({
    outcome: "succeeded",
    usage: { inputTokens: 12, outputTokens: 5, cacheReadTokens: 8 },
  })
})
it("classifies HTTP failures and reads non-stream usage", async () => {
  const settle = jest.fn(async () => {})
  const attempt = observeProxyAnswer(false, settle)
  attempt.observe(Buffer.from('{"usage":{"input_tokens":5,"output_tokens":3}}'))
  await attempt.finish(429)
  expect(settle).toHaveBeenCalledWith({
    outcome: "failed",
    errorClass: "rate_limited",
    usage: { inputTokens: 5, outputTokens: 3 },
  })
})

it("holds a stream that ends with an in-band error instead of releasing its reservation", async () => {
  const settle = jest.fn(async () => {})
  const attempt = observeProxyAnswer(true, settle)
  attempt.observe(Buffer.from('data: {"type":"response.failed"}\n\n'))
  await attempt.finish(200)
  expect(settle).toHaveBeenCalledWith(expect.objectContaining({ outcome: "unknown" }))
})

it("redelivers a transiently bypassed settlement without repeating the reservation", async () => {
  db.mode = "writer"
  db.ensureFusionSnapshot.mockResolvedValue(true)
  reservePassthroughCall
    .mockReset()
    .mockResolvedValue({ kind: "reserved", runId: "r", attemptId: "a" })
  settlePassthroughCall
    .mockReset()
    .mockRejectedValueOnce(new Error("temporary write failure"))
    .mockResolvedValue({ sealed: true })
  const res = { setHeader: jest.fn() } as unknown as ServerResponse
  const reserve = await openProxyLedger(res)
  const attempt = await reserve!("openai", '{"model":"fixture"}', res)
  attempt!.observe(Buffer.from('{"usage":{"prompt_tokens":3,"completion_tokens":5}}'))
  await Promise.all([attempt!.finish(200), attempt!.finish()])
  expect(reservePassthroughCall).toHaveBeenCalledTimes(1)
  expect(settlePassthroughCall).toHaveBeenCalledTimes(2)
  expect(settlePassthroughCall.mock.calls[0]).toEqual(settlePassthroughCall.mock.calls[1])
})

it("releases without charging a client that disconnected while the reservation was made", async () => {
  db.mode = "writer"
  db.ensureFusionSnapshot.mockResolvedValue(true)
  const response = { setHeader: jest.fn(), destroyed: false }
  const res = response as unknown as ServerResponse
  reservePassthroughCall.mockReset().mockImplementation(async () => {
    response.destroyed = true
    return { kind: "reserved", runId: "run", attemptId: "attempt" }
  })
  settlePassthroughCall.mockReset().mockResolvedValue({ sealed: true })
  const reserve = await openProxyLedger(res)
  await expect(reserve!("openai", '{"model":"fixture"}', res)).resolves.toBeNull()
  expect(settlePassthroughCall).toHaveBeenCalledTimes(1)
  expect(settlePassthroughCall).toHaveBeenCalledWith(
    expect.objectContaining({ outcome: "failed", errorClass: "not_sent" })
  )
  expect(response.setHeader).not.toHaveBeenCalled()
})
