/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

import type { RunCollaborationState } from "@/hooks/agent-runs/use-run-collaboration"
import type { UnifiedExecutionRow } from "@/lib/execution/monitor-model"
import { atlasApprovalFixture, atlasSourceFixture } from "./atlas/atlas-fixture"
import { isSquadRun, RunCoordinationTab } from "./run-coordination-tab"

const mockCollaboration = jest.fn<RunCollaborationState, [string | undefined]>()
jest.mock("@/hooks/agent-runs/use-run-collaboration", () => ({
  useRunCollaboration: (runId?: string) => mockCollaboration(runId),
}))
let mockMobile = false
jest.mock("@/hooks/ui/use-mobile", () => ({ useIsMobile: () => mockMobile }))
jest.mock("@/hooks/use-host-profile", () => ({ useHostProfile: () => "mobile-companion" }))
const mockHandover = jest.fn()
jest.mock("@/lib/execution/run-control-dispatch", () => ({
  dispatchTaskHandover: (input: object) => mockHandover(input),
}))
const mockAtlas = jest.fn()
jest.mock("./atlas/run-atlas", () => ({
  RunAtlas: (props: object) => {
    mockAtlas(props)
    return <div data-testid="atlas" />
  },
}))
const mockTeams = jest.fn()
jest.mock("@/components/squads/consensus-panel", () => ({
  ConsensusPanel: ({ teamId }: { teamId?: string }) => {
    mockTeams("consensus", teamId)
    return null
  },
}))
jest.mock("@/components/squads/delegations-panel", () => ({
  DelegationsPanel: ({ teamId }: { teamId?: string }) => {
    mockTeams("delegations", teamId)
    return null
  },
}))
const mockReport = jest.fn()
jest.mock("@/components/squads/activity-report/report-plugin-slot", () => ({
  ReportPluginSlot: (props: object) => {
    mockReport(props)
    return null
  },
}))

const row = (over: Partial<UnifiedExecutionRow> = {}) =>
  ({
    rowId: "r1",
    kind: "team",
    label: "Ship it",
    status: "running",
    startedAt: 0,
    source: "broker",
    sourceId: "atr-1",
    ...over,
  }) as UnifiedExecutionRow
const ready = (patch = {}): RunCollaborationState => ({
  status: "ready",
  source: atlasSourceFixture(patch),
})

beforeEach(() => {
  jest.clearAllMocks()
  mockMobile = false
  mockCollaboration.mockReturnValue(ready())
})

it("only a Squad run has coordination", () => {
  expect(isSquadRun(row())).toBe(true)
  expect(isSquadRun(row({ kind: "workflow" }))).toBe(false)
})

/** While a run is live its row can come from the broker, which knows no execution run id. */
it("finds the run from a row that has no runId", async () => {
  const onAttend = jest.fn()
  render(
    <RunCoordinationTab
      row={row({ runId: undefined })}
      interrupts={[atlasApprovalFixture] as never}
      onAttend={onAttend}
    />
  )
  expect(mockCollaboration).toHaveBeenCalledWith("execution:team:atr-1")
  await screen.findByTestId("atlas")
  expect(mockAtlas).toHaveBeenLastCalledWith(
    expect.objectContaining({
      runId: "execution:team:atr-1",
      initialView: "map",
      stale: false,
      approvals: [atlasApprovalFixture],
      onAttend,
    })
  )
  expect(mockTeams.mock.calls).toEqual([
    ["consensus", "team-1"],
    ["delegations", "team-1"],
  ])
  expect(mockReport).toHaveBeenCalledWith({
    teamId: "team-1",
    runId: "run-1",
    status: "running",
    completedTasks: 1,
    totalTokens: 2_100,
  })
})

it("a phone starts with the list", async () => {
  mockMobile = true
  render(<RunCoordinationTab row={row()} />)
  await screen.findByTestId("atlas")
  expect(mockAtlas).toHaveBeenLastCalledWith(expect.objectContaining({ initialView: "list" }))
})

it("keeps showing what was read when the Host stops answering", async () => {
  mockCollaboration.mockReturnValue({ status: "stale", source: atlasSourceFixture() })
  render(<RunCoordinationTab row={row()} />)
  await screen.findByTestId("atlas")
  expect(mockAtlas).toHaveBeenLastCalledWith(expect.objectContaining({ stale: true }))
})

/** An empty map would claim nobody did anything, which is a different statement. */
it.each([
  ["absent", /./],
  ["failed", /./],
] as const)("says why there is nothing to show: %s", (status, message) => {
  mockCollaboration.mockReturnValue({ status } as RunCollaborationState)
  render(<RunCoordinationTab row={row()} />)
  expect(screen.getByTestId("run-coordination-unavailable")).toHaveTextContent(message)
  expect(screen.queryByTestId("atlas")).not.toBeInTheDocument()
})

it("counts an instruction that was acted on as acted on, not as refused", () => {
  const instruction = (id: string, status: string) => ({ id, status, at: 0 })
  mockCollaboration.mockReturnValue(
    ready({
      instructions: [
        instruction("1", "applied"),
        instruction("2", "applied"),
        instruction("3", "delivered"),
        instruction("4", "queued"),
      ],
    })
  )
  render(<RunCoordinationTab row={row()} />)
  const banner = screen.getByTestId("run-coordination-receipts")
  expect([...banner.querySelectorAll('[data-slot="badge"]')].map((it) => it.textContent)).toEqual([
    expect.stringContaining("2"),
    expect.stringContaining("1"),
    expect.stringContaining("1"),
  ])
})

it("gives a task on the Host that runs the Squad", async () => {
  mockHandover.mockResolvedValue({ ok: true })
  render(<RunCoordinationTab row={row()} />)
  await screen.findByTestId("atlas")
  await expect(mockAtlas.mock.lastCall![0].onGive("t3", "rd")).resolves.toEqual({ ok: true })
  expect(mockHandover).toHaveBeenCalledWith({
    teamId: atlasSourceFixture().run.teamId,
    taskId: "t3",
    teammateId: "rd",
    hostProfile: "mobile-companion",
  })
})
