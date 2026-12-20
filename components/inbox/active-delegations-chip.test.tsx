/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars?.count !== undefined
      ? `${key}:${vars.count}`
      : vars?.completed !== undefined
        ? `${key}:${vars.completed}/${vars.total}`
        : key,
}))
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))
jest.mock("@/components/ui/tooltip")
jest.mock("@/hooks/use-host-profile", () => ({
  useHostProfile: () => "desktop",
}))

const mockDispatchRunControl = jest.fn(async (..._args: unknown[]) => ({ accepted: true }))
jest.mock("@/lib/execution/run-control-dispatch", () => ({
  dispatchRunControl: (...args: unknown[]) => mockDispatchRunControl(...args),
}))

const rows = jest.fn(async (): Promise<Array<{ status: string; runId?: string }>> => [])
const bulkRuns = jest.fn(
  async (..._args: unknown[]): Promise<Array<ExecutionRun | undefined>> => []
)
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    executionRunBindings: {
      where: () => ({ equals: () => ({ toArray: () => rows() }) }),
    },
    executionRuns: {
      bulkGet: (...args: unknown[]) => bulkRuns(...args),
    },
  }),
}))

import { ActiveDelegationsChip } from "./active-delegations-chip"

beforeEach(() => {
  rows.mockReset().mockResolvedValue([])
  bulkRuns.mockReset().mockResolvedValue([])
  mockDispatchRunControl.mockReset().mockResolvedValue({ accepted: true })
})

// The common case by far. A chip that renders "0 runs" on every conversation
// would be pure noise in a popover that already carries eight controls.
it("renders nothing when no run is in flight", async () => {
  const { container } = render(<ActiveDelegationsChip conversationKey="telegram:tg-1:9" />)
  await waitFor(() => expect(rows).toHaveBeenCalled())
  expect(container).toBeEmptyDOMElement()
})

it("counts only the live bindings and links to the cockpit", async () => {
  rows.mockResolvedValue([
    { status: "active" },
    { status: "completed" },
    { status: "disabled" },
    { status: "active" },
  ])
  render(<ActiveDelegationsChip conversationKey="telegram:tg-1:9" />)
  const chip = await screen.findByTestId("active-delegations-chip")
  expect(chip).toHaveAttribute("data-count", "2")
  expect(chip.closest("a")).toHaveAttribute("href", "/agent-runs")
})

// `/agent-runs` alone opens the list with nothing selected. One live run is
// unambiguous, so the chip names it.
it("deep-links to the run itself when exactly one is live", async () => {
  rows.mockResolvedValue([{ status: "active", runId: "run_1" }])
  render(<ActiveDelegationsChip conversationKey="telegram:tg-1:9" />)
  const chip = await screen.findByTestId("active-delegations-chip")
  expect(chip.closest("a")).toHaveAttribute("href", "/agent-runs?run=run_1")
})

it("falls back to the list when several are live, because the list is the answer", async () => {
  rows.mockResolvedValue([
    { status: "active", runId: "run_1" },
    { status: "degraded", runId: "run_2" },
  ])
  render(<ActiveDelegationsChip conversationKey="telegram:tg-1:9" />)
  const chip = await screen.findByTestId("active-delegations-chip")
  expect(chip.closest("a")).toHaveAttribute("href", "/agent-runs")
})

// A binding with no run id cannot be deep-linked, and guessing one would send
// the reader to an empty detail pane.
it("falls back to the list when the single binding has no run id", async () => {
  rows.mockResolvedValue([{ status: "active" }])
  render(<ActiveDelegationsChip conversationKey="telegram:tg-1:9" />)
  const chip = await screen.findByTestId("active-delegations-chip")
  expect(chip.closest("a")).toHaveAttribute("href", "/agent-runs")
})

// A degraded run is still running. Hiding it would take away the one route to
// the cockpit at exactly the moment the thread stopped reporting progress.
it("counts a degraded run as live", async () => {
  rows.mockResolvedValue([{ status: "degraded" }])
  render(<ActiveDelegationsChip conversationKey="telegram:tg-1:9" />)
  await waitFor(() =>
    expect(screen.getByTestId("active-delegations-chip")).toHaveAttribute("data-count", "1")
  )
})

it("renders nothing when every binding has settled", async () => {
  rows.mockResolvedValue([{ status: "completed" }, { status: "disabled" }])
  const { container } = render(<ActiveDelegationsChip conversationKey="telegram:tg-1:9" />)
  await waitFor(() => expect(rows).toHaveBeenCalled())
  expect(container).toBeEmptyDOMElement()
})

it("expands inline background progress tracking with pause, resume, and stop controls (F5)", async () => {
  rows.mockResolvedValue([
    { status: "active", runId: "del_running" },
    { status: "active", runId: "del_paused" },
  ])
  bulkRuns.mockResolvedValue([
    {
      id: "del_running",
      kind: "delegation",
      sourceId: "direct:job_1",
      title: "Draft weekly brief",
      status: "running",
      currentRevision: 3,
      startedAt: 1,
      updatedAt: 2,
      latestSnapshot: {
        runId: "del_running",
        kind: "delegation",
        title: "Draft weekly brief",
        status: "running",
        revision: 3,
        startedAt: 1,
        updatedAt: 2,
        elapsedMs: 1,
        progress: { completed: 1, total: 2, trustworthy: true },
        activeSteps: [{ id: "s2", title: "Write", status: "in_progress" }],
        recentSteps: [{ id: "s1", title: "Collect", status: "completed" }],
        pendingSteps: [],
        pendingStepCount: 0,
        artifacts: [],
        milestones: [],
        allowedActions: ["pause", "stop", "steer", "open_details"],
      },
    } as ExecutionRun,
    {
      id: "del_paused",
      kind: "delegation",
      sourceId: "direct:job_2",
      title: "Triage inbox",
      status: "paused",
      currentRevision: 4,
      startedAt: 1,
      updatedAt: 3,
      latestSnapshot: {
        runId: "del_paused",
        kind: "delegation",
        title: "Triage inbox",
        status: "paused",
        revision: 4,
        startedAt: 1,
        updatedAt: 3,
        elapsedMs: 2,
        progress: { completed: 0, total: 0, trustworthy: true },
        activeSteps: [],
        recentSteps: [],
        pendingSteps: [],
        pendingStepCount: 0,
        artifacts: [],
        milestones: [],
        allowedActions: ["resume", "stop", "open_details"],
      },
    } as ExecutionRun,
  ])

  render(<ActiveDelegationsChip conversationKey="lark:lark-1:oc_bg" />)
  const toggle = await screen.findByTestId("active-delegations-controls-trigger")
  fireEvent.click(toggle)

  const panel = await screen.findByTestId("active-delegations-panel")
  expect(panel).toBeInTheDocument()
  expect(screen.getByTestId("active-delegation-row-del_running")).toHaveAttribute(
    "data-status",
    "running"
  )
  expect(screen.getByText("stepsProgress:1/2")).toBeInTheDocument()
  expect(screen.getByTestId("active-delegation-row-del_paused")).toHaveAttribute(
    "data-status",
    "paused"
  )

  fireEvent.click(screen.getByTestId("active-delegation-pause-del_running"))
  await waitFor(() =>
    expect(mockDispatchRunControl).toHaveBeenCalledWith({
      runId: "del_running",
      action: "pause",
      surface: "inbox",
      hostProfile: "desktop",
    })
  )

  fireEvent.click(screen.getByTestId("active-delegation-resume-del_paused"))
  await waitFor(() =>
    expect(mockDispatchRunControl).toHaveBeenCalledWith({
      runId: "del_paused",
      action: "resume",
      surface: "inbox",
      hostProfile: "desktop",
    })
  )

  fireEvent.click(screen.getByTestId("active-delegation-stop-del_paused"))
  await waitFor(() =>
    expect(mockDispatchRunControl).toHaveBeenCalledWith({
      runId: "del_paused",
      action: "stop",
      surface: "inbox",
      hostProfile: "desktop",
    })
  )
})
