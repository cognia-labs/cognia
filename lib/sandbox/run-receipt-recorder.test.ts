import { startSandboxReceiptRecorder } from "./run-receipt-recorder"
import type { RecordSandboxRunReceiptInput } from "@/lib/db/sandbox-run-receipts"

const receipt = {
  provider: "local",
  driver: "docker",
  requestedAtMs: 1,
  endedAtMs: 2,
  limits: [],
  start: { kind: "new", prepareMs: 1 },
  usage: {
    peakMemoryMib: { source: "exact", value: 10 },
    cpuMs: { source: "sampled", value: 5, samples: 1 },
  },
  exit: { reason: "completed", code: 0 },
  recovery: { files: "workspace_only", agentSession: "agent_protocol", processes: false },
}

function harness(runs: Record<string, string | undefined>) {
  const handlers: Record<"placements" | "receipts", ((payload: unknown) => void) | undefined> = {
    placements: undefined,
    receipts: undefined,
  }
  const stopped: string[] = []
  const recorded: RecordSandboxRunReceiptInput[] = []
  const listen = (name: "placements" | "receipts") => async (handler: (p: unknown) => void) => {
    handlers[name] = handler
    return () => {
      stopped.push(name)
    }
  }
  const started = startSandboxReceiptRecorder(
    { placements: listen("placements"), receipts: listen("receipts") },
    {
      runFor: (id) => runs[id],
      record: async (input) => {
        recorded.push(input)
        return {
          id: "x",
          agentId: input.agentId,
          endedAt: 2,
          receivedAt: 0,
          receipt: input.receipt,
        }
      },
    }
  )
  return {
    started,
    stopped,
    recorded,
    placement: (agentId: string, kind = "sandbox") =>
      handlers.placements!({ agentId, placement: { kind } }),
    receipt: (agentId: string) => handlers.receipts!({ agentId, receipt }),
    rawReceipt: (payload: unknown) => handlers.receipts!(payload),
  }
}

describe("startSandboxReceiptRecorder", () => {
  it("files a receipt under the run that held the agent when its sandbox started", async () => {
    const runs: Record<string, string | undefined> = { a: "run-1" }
    const h = harness(runs)
    await h.started
    h.placement("a")
    // The turn ended, and another started, before the receipt came.
    runs.a = "run-2"
    h.receipt("a")
    await Promise.resolve()
    expect(h.recorded).toEqual([{ agentId: "a", runId: "run-1", receipt }])
  })

  it("files a sandbox started while no turn held the agent under no run", async () => {
    const runs: Record<string, string | undefined> = {}
    const h = harness(runs)
    await h.started
    h.placement("a")
    runs.a = "run-late"
    h.receipt("a")
    // A waiting placement started nothing.
    h.placement("b", "waiting")
    runs.b = "run-b"
    h.receipt("b")
    await Promise.resolve()
    expect(h.recorded).toEqual([
      { agentId: "a", receipt },
      { agentId: "b", runId: "run-b", receipt },
    ])
  })

  it("ignores malformed receipts and stops both subscriptions", async () => {
    const h = harness({})
    const stop = await h.started
    h.placement("a")
    h.rawReceipt({ agentId: "a", receipt: { ...receipt, exit: undefined } })
    h.rawReceipt("not an event")
    await Promise.resolve()
    stop()
    expect(h.recorded).toEqual([])
    expect(h.stopped.sort()).toEqual(["placements", "receipts"])
  })
})
