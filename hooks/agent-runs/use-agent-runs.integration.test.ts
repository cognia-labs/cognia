/** @jest-environment jsdom */

// The cockpit's reads against the real tables: which runs reach the page is
// decided by the query, which `use-agent-runs.test.ts` replaces.

import { renderHook, waitFor } from "@testing-library/react"

import { createExecutionRun } from "@/lib/db/execution-runs"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { COCKPIT_PAGE_SIZE } from "@/lib/execution/cockpit-model"
import type { ExecutionRun, ExecutionRunKind } from "@cognia/plugin-contract/types/execution/run"
import { useExecutionCockpit, type UseExecutionCockpitOptions } from "./use-agent-runs"

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

function run(
  id: string,
  kind: ExecutionRunKind,
  updatedAt: number,
  over: { sourceId?: string; teamId?: string } = {}
): ExecutionRun {
  const { sourceId = id, teamId } = over
  const base = { kind, title: id, status: "completed" as const, startedAt: updatedAt, updatedAt }
  return {
    id,
    sourceId,
    currentRevision: 1,
    ...base,
    latestSnapshot: {
      runId: id,
      revision: 1,
      progress: { completed: 0, total: 0, trustworthy: false },
      activeSteps: [],
      recentSteps: [],
      pendingSteps: [],
      pendingStepCount: 0,
      elapsedMs: 1,
      artifacts: [],
      allowedActions: ["open_details"],
      ...(teamId ? { teamId } : {}),
      ...base,
    },
  }
}

async function shown(options: UseExecutionCockpitOptions) {
  const { result } = renderHook(() => useExecutionCockpit(options))
  await waitFor(() => expect(result.current.isLoading).toBe(false))
  return { ids: result.current.rows.map((row) => row.runId), hasMore: result.current.hasMore }
}

/** A Squad's and a Bot's one old run each, then a full page of chats. */
async function seedPushedOutHistory() {
  await createExecutionRun(run("execution:team:r1", "team", 1, { sourceId: "r1", teamId: "a" }))
  await createExecutionRun(run("execution:team:r2", "team", 2, { sourceId: "r2", teamId: "b" }))
  await createExecutionRun(run("execution:bot:d1", "bot", 3, { sourceId: "inst-1" }))
  await createExecutionRun(run("execution:bot:d2", "bot", 4, { sourceId: "inst-10" }))
  await getDb().executionRuns.bulkAdd(
    Array.from({ length: COCKPIT_PAGE_SIZE }, (_, i) => run(`chat-${i}`, "agent-turn", 100 + i))
  )
}

describe("a view about one Squad, all Squads or one Bot (O11)", () => {
  it("shows a Squad's run that a page of other runs came after, with nothing more to load", async () => {
    await seedPushedOutHistory()
    expect(await shown({ kind: "team", teamId: "a" })).toEqual({
      ids: ["execution:team:r1"],
      hasMore: false,
    })
  })

  it("shows every Squad's, for the overview", async () => {
    await seedPushedOutHistory()
    expect(await shown({ kind: "team" })).toEqual({
      ids: ["execution:team:r2", "execution:team:r1"],
      hasMore: false,
    })
  })

  it("shows a Bot's own, not another installation's whose id starts the same", async () => {
    await seedPushedOutHistory()
    expect(await shown({ kind: "bot", botInstallationId: "inst-1" })).toEqual({
      ids: ["execution:bot:d1"],
      hasMore: false,
    })
  })

  it("pages through a Squad's history, newest first", async () => {
    await getDb().executionRuns.bulkAdd(
      Array.from({ length: COCKPIT_PAGE_SIZE + 1 }, (_, i) =>
        run(`execution:team:r${i}`, "team", i + 1, { sourceId: `r${i}`, teamId: "a" })
      )
    )
    const { ids, hasMore } = await shown({ kind: "team", teamId: "a" })
    expect(ids).toHaveLength(COCKPIT_PAGE_SIZE)
    expect(ids[0]).toBe(`execution:team:r${COCKPIT_PAGE_SIZE}`)
    expect(ids).not.toContain("execution:team:r0")
    expect(hasMore).toBe(true)
  })

  it("leaves the page of every kind as it was", async () => {
    await seedPushedOutHistory()
    const { ids, hasMore } = await shown({})
    expect(ids).toHaveLength(COCKPIT_PAGE_SIZE)
    expect(ids.every((id) => id?.startsWith("chat-"))).toBe(true)
    expect(hasMore).toBe(true)
  })

  it("does not call another Squad's list empty before its history is read", async () => {
    await seedPushedOutHistory()
    const seen: Array<{ squad: string; loading: boolean; ids: (string | undefined)[] }> = []
    const { result, rerender } = renderHook(
      ({ teamId }) => {
        const state = useExecutionCockpit({ kind: "team", teamId })
        seen.push({
          squad: teamId,
          loading: state.isLoading,
          ids: state.rows.map((row) => row.runId),
        })
        return state
      },
      { initialProps: { teamId: "a" } }
    )
    await waitFor(() => expect(result.current.rows).toHaveLength(1))
    rerender({ teamId: "b" })
    await waitFor(() =>
      expect(result.current.rows.map((row) => row.runId)).toEqual(["execution:team:r2"])
    )
    expect(seen.filter((state) => !state.loading && state.ids.length === 0)).toEqual([])
  })
})
