/**
 * @jest-environment jsdom
 */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { ProjectMiningRun } from "@cognia/memory/types"
import { ProjectBackfillCard, type ProjectBackfillService } from "./project-backfill-card"

const mockToastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...a: unknown[]) => mockToastError(...a) } }))

function run(over: Partial<ProjectMiningRun> = {}): ProjectMiningRun {
  return {
    id: "r1",
    projectId: "p1",
    status: "preconsent",
    estimate: {
      sessions: 12,
      learnableSessions: 12,
      messages: 240,
      windows: 20,
      estimatedInputTokens: 52_800,
    },
    createdAt: 1,
    updatedAt: 1,
    sessionsScanned: 0,
    jobsEnqueued: 0,
    claimsProduced: 0,
    ...over,
  }
}

function service(over: Partial<ProjectBackfillService> = {}): ProjectBackfillService {
  return {
    load: async () => undefined,
    propose: async () => run(),
    confirm: async () => undefined,
    pause: async () => undefined,
    resume: async () => undefined,
    cancel: async () => undefined,
    ...over,
  }
}

function setup(over: Partial<Parameters<typeof ProjectBackfillCard>[0]> = {}) {
  render(<ProjectBackfillCard projectId="p1" pollMs={0} service={service()} {...over} />)
}

beforeEach(() => mockToastError.mockReset())

it("says which precondition is missing when there is no workspace", () => {
  setup({ projectId: undefined })
  expect(screen.getByText(/Open a workspace to sweep its history/)).toBeTruthy()
})

it("offers only an estimate before a run exists, never a start button", async () => {
  // A sweep costs real money, so nothing here may start one in a single click.
  setup()
  await waitFor(() => expect(screen.getByTestId("memory-backfill-propose")).toBeTruthy())
  expect(screen.queryByTestId("memory-backfill-confirm")).toBeNull()
})

it("proposes a run and then shows the cost before asking for consent", async () => {
  const user = userEvent.setup()
  let current: ProjectMiningRun | undefined
  setup({
    service: service({
      load: async () => current,
      propose: async () => {
        current = run()
        return current
      },
    }),
  })
  await user.click(await screen.findByTestId("memory-backfill-propose"))
  await waitFor(() => expect(screen.getByTestId("memory-backfill-confirm")).toBeTruthy())
  expect(screen.getByText(/12 conversations/)).toBeTruthy()
  expect(screen.getByText(/20 model calls/)).toBeTruthy()
})

it("states the estimate is honest in both directions", async () => {
  setup({ service: service({ load: async () => run() }) })
  await waitFor(() => expect(screen.getByText(/skipped before they reach a model/)).toBeTruthy())
})

it("starts the sweep only on an explicit confirm", async () => {
  const user = userEvent.setup()
  const confirm = jest.fn(async () => undefined)
  setup({ service: service({ load: async () => run(), confirm }) })
  await user.click(await screen.findByTestId("memory-backfill-confirm"))
  expect(confirm).toHaveBeenCalledWith("r1")
})

it("lets a user walk away from the estimate without starting anything", async () => {
  const user = userEvent.setup()
  const cancel = jest.fn(async () => undefined)
  const confirm = jest.fn()
  setup({ service: service({ load: async () => run(), confirm, cancel }) })
  await user.click(await screen.findByTestId("memory-backfill-cancel"))
  expect(cancel).toHaveBeenCalledWith("r1")
  expect(confirm).not.toHaveBeenCalled()
})

it("reports progress against the estimate once the sweep is running", async () => {
  setup({
    service: service({
      load: async () => run({ status: "running", sessionsScanned: 5, claimsProduced: 7 }),
    }),
  })
  await waitFor(() =>
    expect(screen.getByTestId("memory-backfill-progress").textContent).toMatch(
      /5 of 12 conversations checked/
    )
  )
  expect(screen.getByTestId("memory-backfill-progress").textContent).toMatch(/7 facts learned/)
})

it("offers pause while running and resume while paused, never both", async () => {
  const { rerender } = render(
    <ProjectBackfillCard
      projectId="p1"
      pollMs={0}
      service={service({ load: async () => run({ status: "running" }) })}
    />
  )
  await waitFor(() => expect(screen.getByTestId("memory-backfill-pause")).toBeTruthy())
  expect(screen.queryByTestId("memory-backfill-resume")).toBeNull()

  rerender(
    <ProjectBackfillCard
      projectId="p2"
      pollMs={0}
      service={service({ load: async () => run({ status: "paused" }) })}
    />
  )
  await waitFor(() => expect(screen.getByTestId("memory-backfill-resume")).toBeTruthy())
  expect(screen.queryByTestId("memory-backfill-pause")).toBeNull()
})

it("says so when an action fails instead of leaving a dead button", async () => {
  const user = userEvent.setup()
  setup({
    service: service({
      load: async () => run(),
      confirm: async () => {
        throw new Error("dexie closed")
      },
    }),
  })
  await user.click(await screen.findByTestId("memory-backfill-confirm"))
  await waitFor(() => expect(mockToastError).toHaveBeenCalled())
})

it("surfaces failed runs with a retry action instead of silently disappearing (A3)", async () => {
  const user = userEvent.setup()
  const propose = jest.fn(async () => run({ id: "r2", status: "preconsent" }))
  setup({
    service: service({
      load: async () =>
        run({
          status: "failed",
          sessionsScanned: 5,
          claimsProduced: 2,
          errorCode: "mining_jobs_failed",
        }),
      propose,
    }),
  })
  await waitFor(() => expect(screen.getByTestId("memory-backfill-failed")).toBeTruthy())
  expect(screen.getByTestId("memory-backfill-failed").textContent).toMatch(/did not finish cleanly/)
  await user.click(screen.getByTestId("memory-backfill-retry"))
  expect(propose).toHaveBeenCalledWith("p1")
})

it("offers to finish what a failed sweep left, and says what that is", async () => {
  const user = userEvent.setup()
  const resume = jest.fn(async () => undefined)
  setup({
    service: service({
      load: async () =>
        run({
          status: "failed",
          outcomes: { learned: 4, nothing: 0, denied: 2, outdated: 0, failed: 1 },
          unfinishedSessionIds: ["s1"],
          sessionsExcluded: 3,
        }),
      resume,
    }),
  })
  const outcomes = await screen.findByTestId("memory-backfill-outcomes")
  expect(outcomes.textContent).toBe(
    "4 stretches taught or confirmed something · 2 stretches were not allowed · 1 stretch failed · " +
      "3 conversations left out by their memory settings · 1 conversation could not be read"
  )
  await user.click(screen.getByTestId("memory-backfill-finish-rest"))
  expect(resume).toHaveBeenCalledWith("r1")
})

it("keeps the result of a finished sweep readable, so refused is not taken for learned", async () => {
  setup({
    service: service({
      load: async () =>
        run({
          status: "succeeded",
          sessionsScanned: 12,
          outcomes: { learned: 0, nothing: 0, denied: 9, outdated: 0, failed: 0 },
        }),
    }),
  })
  expect((await screen.findByTestId("memory-backfill-outcomes")).textContent).toBe(
    "9 stretches were not allowed"
  )
  expect(screen.getByTestId("memory-backfill-propose")).toBeTruthy()
})

it("shows how much may be learned from, and starts nothing when that is none", async () => {
  setup({
    service: service({
      load: async () => run({ estimate: { ...run().estimate, learnableSessions: 0 } }),
    }),
  })
  expect((await screen.findByTestId("memory-backfill-coverage")).textContent).toMatch(
    /Learning is off for every conversation here/
  )
  expect(screen.getByTestId("memory-backfill-confirm")).toHaveProperty("disabled", true)
})
