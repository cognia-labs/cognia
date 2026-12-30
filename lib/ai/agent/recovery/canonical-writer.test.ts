import type { AgentEventEnvelope } from "@cognia/agent-config-types/agent-execution"

const append = jest.fn<Promise<number>, [string, AgentEventEnvelope[]]>()
jest.mock("@/lib/ai/agent/recovery/canonical-log", () => ({
  appendCanonicalEnvelopes: (...args: [string, AgentEventEnvelope[]]) => append(...args),
}))

import { createCanonicalEnvelopeWriter } from "./canonical-writer"

const envelope = (sequence: number) => ({ sequence }) as AgentEventEnvelope
const sequences = () => append.mock.calls.map(([, batch]) => batch.map((item) => item.sequence))

beforeEach(() => {
  append.mockReset()
  append.mockImplementation(async (_runId, batch) => batch.length)
})

it("sends what queued up behind a slow append as one batch, in order", async () => {
  let release!: () => void
  append.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(1))))
  const writer = createCanonicalEnvelopeWriter("run")
  for (let sequence = 0; sequence < 5; sequence++) await writer.push(envelope(sequence))
  expect(sequences()).toEqual([[0]])

  release()
  await writer.flush()
  expect(sequences()).toEqual([[0], [1, 2, 3, 4]])
  expect(append.mock.calls.every(([runId]) => runId === "run")).toBe(true)
})

it("flush waits for an append that is still running", async () => {
  let release!: () => void
  append.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(1))))
  const writer = createCanonicalEnvelopeWriter("run")
  await writer.push(envelope(0))
  let durable = false
  const flushed = writer.flush().then(() => (durable = true))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(durable).toBe(false)
  release()
  await flushed
  expect(durable).toBe(true)
})

it("reports a failed append to every later call and writes nothing after it", async () => {
  append.mockRejectedValueOnce(new Error("disk full"))
  const writer = createCanonicalEnvelopeWriter("run")
  await writer.push(envelope(0))
  await expect(writer.flush()).rejects.toThrow("disk full")
  await expect(writer.push(envelope(1))).rejects.toThrow("disk full")
  await expect(writer.flush()).rejects.toThrow("disk full")
  expect(append).toHaveBeenCalledTimes(1)
})

it("makes the producer wait once too much is queued", async () => {
  let release!: () => void
  append.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(1))))
  const writer = createCanonicalEnvelopeWriter("run")
  for (let sequence = 0; sequence < 256; sequence++) await writer.push(envelope(sequence))
  let accepted = false
  const blocked = writer.push(envelope(256)).then(() => (accepted = true))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(accepted).toBe(false)
  release()
  await blocked
  expect(sequences().flat()).toHaveLength(257)
})
