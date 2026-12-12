import { readSandboxReceiptEvent, receiptLimit, SANDBOX_RECEIPT_CHANNEL } from "./run-receipt"

/** The Rust wire-shape test's receipt (`sandbox_receipt.rs`), verbatim. */
const wire = {
  agentId: "agent-1",
  receipt: {
    provider: "local",
    driver: "docker",
    requestedAtMs: 1000,
    endedAtMs: 61000,
    limits: [{ dimension: "diskMib", requested: 10240, enforced: false }],
    wait: { queuedMs: 2500, reason: "provider_full", band: "person", dimension: "cpuMillis" },
    start: { kind: "warm_runtime", prepareMs: 4000 },
    usage: {
      peakMemoryMib: { source: "sampled", value: 812, samples: 11 },
      cpuMs: { source: "unavailable", reason: "shared_runtime" },
    },
    exit: { reason: "oom_killed", code: 137 },
    recovery: { files: "workspace_only", agentSession: "agent_protocol", processes: false },
  },
}

describe("readSandboxReceiptEvent", () => {
  it("reads the Host's wire shape", () => {
    expect(SANDBOX_RECEIPT_CHANNEL).toBe("external-agent://sandbox-receipt")
    const read = readSandboxReceiptEvent(wire)
    expect(read).toEqual(wire)
    expect(receiptLimit(read!.receipt, "diskMib")).toEqual({
      dimension: "diskMib",
      requested: 10240,
      enforced: false,
    })
    expect(receiptLimit(read!.receipt, "memoryMib")).toBeUndefined()
  })

  it("keeps a receipt whose Host names outcomes this app does not know", () => {
    const newer = {
      ...wire,
      receipt: {
        ...wire.receipt,
        limits: [
          ...wire.receipt.limits,
          { dimension: "gpuCount", requested: 1, enforced: true },
          { dimension: "memoryMib", requested: 4096, effective: 4096, enforced: true },
        ],
        start: { kind: "migrated", prepareMs: 10 },
        usage: { ...wire.receipt.usage, cpuMs: { source: "estimated", value: 3 } },
        exit: { reason: "preempted", detail: "spot reclaimed" },
        recovery: { files: "snapshotted", agentSession: "resumable", processes: true },
      },
    }
    const read = readSandboxReceiptEvent(newer)!.receipt
    expect(read.limits.map((limit) => limit.dimension)).toEqual(["diskMib", "memoryMib"])
    expect(read.start.kind).toBe("unknown")
    expect(read.usage.cpuMs).toEqual({ source: "unavailable", reason: "not_reported" })
    expect(read.exit).toEqual({ reason: "unknown", detail: "spot reclaimed" })
    expect(read.recovery).toEqual({ files: "unknown", agentSession: "unknown", processes: true })
  })

  it("refuses anything that is not a receipt", () => {
    expect(readSandboxReceiptEvent(null)).toBeNull()
    expect(readSandboxReceiptEvent({ agentId: "a" })).toBeNull()
    expect(readSandboxReceiptEvent({ ...wire, agentId: "" })).toBeNull()
    expect(
      readSandboxReceiptEvent({ ...wire, receipt: { ...wire.receipt, endedAtMs: -1 } })
    ).toBeNull()
  })
})
