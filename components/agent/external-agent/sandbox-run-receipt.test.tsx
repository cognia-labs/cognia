import { render, screen } from "@testing-library/react"

import { SandboxRunReceipts } from "./sandbox-run-receipt"
import type { SandboxRunReceiptRow } from "@/lib/db/sandbox-run-receipts"
import type { SandboxRunReceipt } from "@/lib/sandbox/run-receipt"

const rowsRef: { value: readonly SandboxRunReceiptRow[]; runId?: string } = { value: [] }
jest.mock("@/hooks/sandbox/use-sandbox-run-receipts", () => ({
  useSandboxRunReceiptsForRun: (runId: string | undefined) => {
    rowsRef.runId = runId
    return rowsRef.value
  },
}))

function row(agentId: string, receipt: SandboxRunReceipt): SandboxRunReceiptRow {
  return {
    id: `${agentId}:${receipt.requestedAtMs}:${receipt.endedAtMs}`,
    agentId,
    runId: "run-1",
    endedAt: receipt.endedAtMs,
    receivedAt: receipt.endedAtMs,
    receipt,
  }
}

/** A session on a runtime it shares: nothing of its own measured. */
const shared: SandboxRunReceipt = {
  provider: "local",
  driver: "docker",
  requestedAtMs: 1_000,
  endedAtMs: 60_000,
  limits: [
    { dimension: "cpuMillis", requested: 1500, effective: 1500, enforced: true },
    { dimension: "diskMib", requested: 10240, enforced: false },
  ],
  start: { kind: "resumed_runtime", prepareMs: 3_200 },
  usage: {
    peakMemoryMib: { source: "unavailable", reason: "shared_runtime" },
    cpuMs: { source: "unavailable", reason: "shared_runtime" },
  },
  exit: { reason: "stopped" },
  recovery: { files: "kept", agentSession: "agent_protocol", processes: false },
}

/** A remote run the provider reported on in its own words. */
const remote: SandboxRunReceipt = {
  provider: "e2b-team",
  driver: "e2b",
  requestedAtMs: 2_000,
  endedAtMs: 90_000,
  limits: [{ dimension: "lifetimeSecs", requested: 3600, effective: 3600, enforced: true }],
  wait: { queuedMs: 12_000, reason: "provider_full", band: "derived" },
  start: { kind: "new", prepareMs: 15_000 },
  usage: {
    peakMemoryMib: { source: "exact", value: 512 },
    cpuMs: { source: "sampled", value: 42_000, samples: 3 },
  },
  exit: { reason: "provider_lost", detail: "orphaned" },
  recovery: { files: "lost", agentSession: "agent_protocol", processes: true },
}

beforeEach(() => {
  rowsRef.value = []
  rowsRef.runId = undefined
})

describe("SandboxRunReceipts", () => {
  it("renders nothing for a run that started no sandbox", () => {
    const { container } = render(<SandboxRunReceipts runId="run-1" />)
    expect(rowsRef.runId).toBe("run-1")
    expect(container).toBeEmptyDOMElement()
  })

  it("says what each sandbox the run started was held to, used and ended with", () => {
    rowsRef.value = [row("pi", shared), row("codex", remote)]
    render(<SandboxRunReceipts runId="run-1" />)
    const [first, second] = screen.getAllByTestId("sandbox-run-receipt")

    expect(first).toHaveTextContent("pi")
    expect(first).toHaveTextContent("Stopped on request")
    expect(first).toHaveTextContent(
      "Peak memory not measured: the runtime is shared with other sessions"
    )
    expect(first).toHaveTextContent("Restarted a stopped runtime in 3.2 s")
    expect(first).toHaveTextContent("CPU 1500 millicores")
    expect(first).toHaveTextContent("Disk 10240 MiB, not enforced")
    expect(first).toHaveTextContent("Its files are kept")
    expect(first).not.toHaveTextContent("Waited")

    expect(second).toHaveTextContent("Lost by the provider")
    expect(second).toHaveTextContent("The driver said: orphaned")
    expect(second).toHaveTextContent("Peak memory 512 MiB")
    expect(second).toHaveTextContent("CPU time at least 42 s, from 3 samples")
    expect(second).toHaveTextContent("Waited 12 s for the provider to have room")
    expect(second).toHaveTextContent("Time limit 3600 s")
    expect(second).toHaveTextContent("Nothing written in it survives")
    expect(second).toHaveTextContent("Its processes can continue where they stopped")
  })
})
