/**
 * @jest-environment jsdom
 */

import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ComponentProps } from "react"
import type {
  AdapterInstanceRow,
  ConnectorHeartbeatRow,
  OutboundJobRow,
} from "@/lib/db/connector-types"
import { getDb } from "@/lib/db/schema"
import { countRowsRead, setupDbTestFixture } from "@/lib/db/test-fixture"

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockResend = jest.fn()
const mockDeleteOutboundJob = jest.fn()
const mockDeleteOutboundJobs = jest.fn()

jest.mock("@/lib/db/outbound-jobs", () => ({
  ...jest.requireActual("@/lib/db/outbound-jobs"),
  deleteOutboundJob: (...args: unknown[]) => mockDeleteOutboundJob(...args),
  deleteOutboundJobs: (...args: unknown[]) => mockDeleteOutboundJobs(...args),
}))

const mockDownload = jest.fn((_rows: OutboundJobRow[], _format: string) => ({
  blob: new Blob(),
  filename: "dlq",
}))
jest.mock("@/lib/connectors/dlq-export", () => ({
  buildDlqDownload: (rows: OutboundJobRow[], format: string) => mockDownload(rows, format),
}))

jest.mock("@/lib/connectors/outbound-decisions", () => ({
  resendOutboundJob: (...args: unknown[]) => mockResend(...args),
}))
let mockNow = 0
const mockTicks = new Set<() => void>()
jest.mock("@/lib/fleet/now-ticker-store", () => ({
  nowTickerStore: {
    subscribe: (tick: () => void) => {
      mockTicks.add(tick)
      return () => mockTicks.delete(tick)
    },
    getSnapshot: () => mockNow,
  },
}))
/** Let the clock reach `now`, with nothing else happening on the page. */
const passTimeTo = (now: number) =>
  act(() => {
    mockNow = now
    for (const tick of mockTicks) tick()
  })

/** Put these rows in the queue, open the tab, and wait for its first read. */
async function openTab(
  jobs: OutboundJobRow[],
  {
    adapters = [],
    heartbeats = [],
    ...props
  }: {
    adapters?: AdapterInstanceRow[]
    heartbeats?: ConnectorHeartbeatRow[]
  } & ComponentProps<typeof OutboundTab> = {}
) {
  const db = getDb()
  await db.outboundQueue.bulkPut(jobs)
  await db.adapterInstances.bulkPut(adapters)
  await db.connectorHeartbeats.bulkPut(heartbeats)
  render(<OutboundTab {...props} />)
  await screen.findAllByTestId(jobs.length ? /^outbound-row-/ : "outbound-empty")
}

const rowIds = () =>
  screen.queryAllByTestId(/^outbound-row-/).map((row) => row.dataset.testid!.slice(13))

import { OutboundTab } from "./outbound-tab"

const now = Date.now()

const pendingJob: OutboundJobRow = {
  id: "job-pending",
  adapterId: "a1",
  conversationKey: "telegram:a1:12345",
  request: { conversationRef: {}, segments: [] } as unknown as OutboundJobRow["request"],
  status: "pending",
  attempts: 0,
  createdAt: now - 5000,
  nextAttemptAt: now + 5000,
  idempotencyKey: "idem-1",
  source: "ai-run",
}

const failedJob: OutboundJobRow = {
  id: "job-failed",
  adapterId: "a1",
  conversationKey: "telegram:a1:99999",
  request: { conversationRef: {}, segments: [] } as unknown as OutboundJobRow["request"],
  status: "failed",
  attempts: 3,
  lastError: "timeout",
  createdAt: now - 30000,
  nextAttemptAt: now + 60000,
  idempotencyKey: "idem-2",
  source: "ai-run",
}

const sentJob: OutboundJobRow = {
  id: "job-sent",
  adapterId: "a2",
  conversationKey: "discord:a2:77777",
  request: { conversationRef: {}, segments: [] } as unknown as OutboundJobRow["request"],
  status: "sent",
  attempts: 1,
  createdAt: now - 10000,
  nextAttemptAt: now - 5000,
  idempotencyKey: "idem-3",
  source: "ai-run",
}

const deadletteredJob: OutboundJobRow = {
  id: "job-dead-1",
  adapterId: "a1",
  conversationKey: "telegram:a1:00001",
  request: { conversationRef: {}, segments: [] } as unknown as OutboundJobRow["request"],
  status: "deadlettered",
  attempts: 5,
  lastError: "circuit_open",
  createdAt: now - 60000,
  nextAttemptAt: now - 50000,
  idempotencyKey: "idem-dead-1",
  source: "ai-run",
}

function makeAdapter(overrides: Partial<AdapterInstanceRow> = {}): AdapterInstanceRow {
  return {
    id: "a1",
    type: "telegram",
    displayName: "Test Bot",
    enabled: true,
    transportMode: "longpoll",
    settings: {},
    credentialsRef: { keyringService: "x", accounts: [] },
    trigger: { kind: "private_chat" } as unknown as AdapterInstanceRow["trigger"],
    defaultMode: "auto",
    mediaModelPolicy: "local_extract_only",
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function heartbeatRow(
  adapterId: string,
  fields: Record<string, unknown>,
  at: number = now - 1000
): ConnectorHeartbeatRow {
  return {
    id: `aud-${adapterId}-${at}`,
    adapterId,
    kind: "adapter.heartbeat",
    at,
    fields,
  } as ConnectorHeartbeatRow
}

const restoreDb = setupDbTestFixture({ seeded: false })

beforeEach(async () => {
  await restoreDb()
  jest.clearAllMocks()
  mockResend.mockResolvedValue(true)
  mockNow = Date.now()
})

const ALL = [pendingJob, failedJob, sentJob]

describe("OutboundTab", () => {
  it("renders all jobs by default, newest first", async () => {
    await openTab(ALL)
    expect(rowIds()).toEqual(["job-pending", "job-sent", "job-failed"])
    expect(screen.getByText("telegram:a1:12345")).toBeInTheDocument()
  })

  it("shows empty state when no jobs", async () => {
    await openTab([])
    expect(screen.getByText(/no outbound jobs in flight/i)).toBeInTheDocument()
  })

  it("renders status filter chips for all statuses", async () => {
    await openTab(ALL)
    // Labels are reused from the inbox's `inbox.outboundStatus.status.*` namespace
    // (pending→Queued, deadlettered→Dead-lettered, …) instead of the raw enum.
    for (const status of [
      "Queued",
      "Sending",
      "Sent",
      "Failed",
      "Delivery unknown",
      "Dead-lettered",
    ]) {
      expect(
        screen.getByRole("button", { name: new RegExp(`filter ${status}`, "i") })
      ).toBeInTheDocument()
    }
  })

  it("renders translated status badges for each job", async () => {
    await openTab(ALL)
    // Each translated label appears in both the filter chip and the job badge.
    expect(screen.getAllByText("Queued").length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText("Failed").length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText("Sent").length).toBeGreaterThanOrEqual(2)
  })

  it("offers Retry on failed jobs and Cancel on pending ones only", async () => {
    await openTab(ALL)
    expect(screen.getAllByRole("button", { name: /^retry /i })).toHaveLength(1)
    expect(screen.getByRole("button", { name: /retry job-failed/i })).toBeInTheDocument()
    expect(screen.getAllByRole("button", { name: /^cancel /i })).toHaveLength(1)
    expect(screen.getByRole("button", { name: /cancel job-pending/i })).toBeInTheDocument()
  })

  it.each([
    ["failed", failedJob],
    ["deadlettered", deadletteredJob],
  ] as const)("clicking Retry sends a %s job again", async (status, job) => {
    await openTab([job])
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`retry ${job.id}`, "i") }))
    expect(mockResend).toHaveBeenCalledWith(job.id, status)
  })

  it("moves the times on while nothing else changes (G02)", async () => {
    const start = Math.ceil(Date.now() / 60_000) * 60_000
    mockNow = start
    await openTab([
      { ...failedJob, nextAttemptAt: start + 60_000 },
      { ...deadletteredJob, createdAt: start - 9 * 86_400_000, updatedAt: start - 3_600_000 },
    ])
    const failed = screen.getByTestId(`outbound-row-${failedJob.id}`)
    const age = screen.getByTestId(`outbound-deadletter-age-${deadletteredJob.id}`)
    expect(failed).toHaveTextContent(/next retry/i)
    // Counted from when it was given up, not from when it was written.
    expect(age).toHaveTextContent("1h")

    passTimeTo(start + 60_000)
    expect(failed).toHaveTextContent("Waiting to run")
    passTimeTo(start + 47 * 3_600_000)
    expect(age).toHaveTextContent("2d")
  })

  it("asks what became of a message nobody knows the fate of (G01)", async () => {
    await openTab([{ ...failedJob, id: "lost", status: "delivery_unknown", claimedAt: now }])
    const row = within(screen.getByTestId("outbound-row-lost"))
    expect(row.getByText("The platform did not say whether it arrived.")).toBeVisible()
    expect(row.getByRole("button", { name: "It arrived" })).toBeVisible()
    expect(row.queryByRole("button", { name: /^retry /i })).toBeNull()
  })

  it("clicking Cancel deletes the job through the helper that records its tombstone", async () => {
    await openTab(ALL)
    fireEvent.click(screen.getByRole("button", { name: /cancel job-pending/i }))
    await waitFor(() => expect(mockDeleteOutboundJob).toHaveBeenCalledWith("job-pending"))
  })

  it("shows one status when its filter is pressed", async () => {
    await openTab(ALL)
    fireEvent.click(screen.getByRole("button", { name: /filter queued/i }))
    await waitFor(() => expect(rowIds()).toEqual(["job-pending"]))
  })

  it("keeps to one connection and leaves out a job another bot took over", async () => {
    await openTab([...ALL, { ...deadletteredJob, reroutedToJobId: "job-sent" }], {
      adapterId: "a1",
    })
    expect(rowIds()).toEqual(["job-pending", "job-failed"])
  })

  it("reads and draws a long history one page at a time", async () => {
    const history = Array.from({ length: 120 }, (_, i) => ({
      ...sentJob,
      id: `sent-${i}`,
      createdAt: now - i,
    }))
    const read = await countRowsRead(getDb().outboundQueue, () => openTab(history))
    expect(read).toBe(50)
    expect(rowIds()).toHaveLength(50)

    fireEvent.click(screen.getByRole("button", { name: "Show more (50 / 120)" }))
    await waitFor(() => expect(rowIds()).toHaveLength(100))
    fireEvent.click(screen.getByRole("button", { name: "Show more (100 / 120)" }))
    await waitFor(() => expect(rowIds()).toHaveLength(120))
    expect(screen.queryByTestId("outbound-show-more")).not.toBeInTheDocument()

    // Another view starts at its first page.
    fireEvent.click(screen.getByRole("button", { name: /filter sent/i }))
    await waitFor(() => expect(rowIds()).toHaveLength(50))
  })
})

describe("OutboundTab — derived badges (Task 2.2)", () => {
  it("renders the muted badge when the job's adapter is muted", async () => {
    await openTab([pendingJob], { adapters: [makeAdapter({ id: "a1", muted: true })] })
    expect(await screen.findByTestId("outbound-derived-paused-muted")).toBeInTheDocument()
  })

  it("renders the circuit-blocked badge when the heartbeat reports breaker open", async () => {
    await openTab([pendingJob], {
      adapters: [makeAdapter({ id: "a1" })],
      heartbeats: [heartbeatRow("a1", { breakerState: "open" })],
    })
    expect(await screen.findByTestId("outbound-derived-circuit-blocked")).toBeInTheDocument()
  })

  it("does not surface paused-* badges on sent jobs", async () => {
    // The pending row shows its badge, so the connection has been read.
    await openTab([sentJob, { ...pendingJob, adapterId: "a2" }], {
      adapters: [makeAdapter({ id: "a2", muted: true })],
    })
    await screen.findByTestId("outbound-derived-paused-muted")
    expect(
      within(screen.getByTestId("outbound-row-job-sent")).queryByTestId(/outbound-derived-paused/)
    ).not.toBeInTheDocument()
  })
})

describe("OutboundTab — row expand (Task P2.2) + deadletter age (P2.3)", () => {
  it("shows the last error and idempotency key only while the row is expanded", async () => {
    await openTab([failedJob])
    const detail = () => screen.queryByTestId(`outbound-detail-${failedJob.id}`)
    expect(detail()).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId(`outbound-toggle-${failedJob.id}`))
    expect(detail()).toHaveTextContent(/timeout/i)
    expect(detail()).toHaveTextContent("idem-2")
    fireEvent.click(screen.getByTestId(`outbound-toggle-${failedJob.id}`))
    expect(detail()).not.toBeInTheDocument()
  })

  it("renders the deadletter age label only for deadlettered jobs", async () => {
    await openTab([deadletteredJob, failedJob, pendingJob])
    expect(
      screen.getAllByTestId(/^outbound-deadletter-age-/).map((label) => label.dataset.testid)
    ).toEqual([`outbound-deadletter-age-${deadletteredJob.id}`])
  })
})

describe("OutboundTab — bulk actions on dead letters (Task 5.2)", () => {
  // More than one page, plus two that nothing here may resend or drop.
  const dead = Array.from({ length: 60 }, (_, i) => ({
    ...deadletteredJob,
    id: `dead-${i}`,
    createdAt: now - i,
  }))
  const reviewed: OutboundJobRow = {
    ...deadletteredJob,
    id: "reviewed",
    pendingReceipt: { id: "r", acceptedAt: 1 },
  }
  const mirrored: OutboundJobRow = { ...deadletteredJob, id: "mirrored", syncedFromHost: true }
  const deadIds = dead.map((job) => job.id)
  const openDead = async () => {
    await openTab([sentJob, ...dead, reviewed, mirrored])
    fireEvent.click(screen.getByRole("button", { name: /filter dead-lettered/i }))
    await screen.findByTestId("outbound-bulk-retry-trigger")
  }

  it("shows the bulk actions only on the dead-letter view, with the full count", async () => {
    await openTab([sentJob, ...dead])
    expect(screen.queryByTestId("outbound-bulk-retry-trigger")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /filter dead-lettered/i }))
    expect(await screen.findByTestId("outbound-bulk-retry-trigger")).toHaveTextContent("60")
    expect(rowIds()).toHaveLength(50)
  })

  it("clears every dead letter, those not on screen too, in one deletion", async () => {
    const user = userEvent.setup()
    await openDead()
    await user.click(screen.getByTestId("outbound-clear-trigger"))
    await user.click(await screen.findByTestId("outbound-clear-confirm"))
    await waitFor(() => expect(mockDeleteOutboundJobs).toHaveBeenCalledTimes(1))
    expect(mockDeleteOutboundJobs).toHaveBeenCalledWith(deadIds)
  })

  it("sends every dead letter again", async () => {
    await openDead()
    fireEvent.click(screen.getByTestId("outbound-bulk-retry-trigger"))
    fireEvent.click(await screen.findByTestId("outbound-bulk-retry-confirm"))
    await waitFor(() => expect(mockResend).toHaveBeenCalledTimes(60))
    expect(mockResend.mock.calls).toEqual(deadIds.map((id) => [id, "deadlettered"]))
  })

  it("leaves out what a person chose not to send, but clears it with the rest", async () => {
    const kept = { ...deadletteredJob, id: "kept", lastErrorCode: "connection_off_kept_as_record" }
    const givenUp = { ...deadletteredJob, id: "given-up", lastErrorCode: "delivery_abandoned" }
    await openTab([deadletteredJob, kept, givenUp])
    fireEvent.click(screen.getByRole("button", { name: /filter dead-lettered/i }))
    expect(await screen.findByTestId("outbound-bulk-retry-trigger")).toHaveTextContent("1")
    expect(screen.getByTestId("outbound-clear-trigger")).toHaveTextContent("3")
    fireEvent.click(screen.getByTestId("outbound-bulk-retry-trigger"))
    fireEvent.click(await screen.findByTestId("outbound-bulk-retry-confirm"))
    await waitFor(() => expect(mockResend).toHaveBeenCalledTimes(1))
    expect(mockResend).toHaveBeenCalledWith(deadletteredJob.id, "deadlettered")
  })

  it("exports the whole view", async () => {
    URL.createObjectURL = jest.fn(() => "blob:dlq")
    URL.revokeObjectURL = jest.fn()
    // jsdom cannot follow the download link.
    const follow = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    await openDead()
    fireEvent.click(screen.getByTestId("outbound-export-csv"))
    follow.mockRestore()
    const [rows, format] = mockDownload.mock.calls[0]
    expect(format).toBe("csv")
    expect(rows.map((row) => row.id).sort()).toEqual([...deadIds, "mirrored", "reviewed"].sort())
  })
})
