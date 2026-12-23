import type { FleetSession, FleetStatus } from "@/lib/fleet/types"

import { fleetPageView, fleetSessionRowIds, isFleetPageFilter } from "./fleet-page"
import type { GlanceFleetRow, GlanceFleetSlice, GlanceFleetState } from "./snapshot"

const agent = (id: string, status: FleetStatus, over: Partial<FleetSession> = {}): FleetSession =>
  ({ agent: "claude-code", sessionId: id, status, lastEventAt: 0, ...over }) as FleetSession

const row = (id: string, state: GlanceFleetState): GlanceFleetRow => ({
  id,
  title: id,
  agent: null,
  agentLabel: null,
  state,
  statusKey: null,
  startedAt: 0,
  updatedAt: 0,
  waitingSince: null,
})

const summary = (
  rows: GlanceFleetRow[],
  over: Partial<GlanceFleetSlice> = {}
): GlanceFleetSlice => {
  const count = (state: GlanceFleetState) => rows.filter((r) => r.state === state).length
  return {
    updatedAt: 0,
    counts: { working: count("working"), awaiting: count("awaiting"), failed: count("failed") },
    total: rows.length,
    rows,
    workflows: { running: 0, latest: null },
    ...over,
  }
}

const ids = (view: ReturnType<typeof fleetPageView>) => ({
  sessions: view.sessions.map((s) => s.sessionId),
  elsewhere: view.elsewhere.map((r) => r.id),
})

describe("fleetPageView", () => {
  // Glance says: 3 waiting, 2 running, 1 failed.
  const sessions = [agent("pay", "waiting-permission"), agent("web", "working")]
  const slice = summary([
    row("chat:login", "awaiting"),
    row("run:audit", "awaiting"),
    row("external:claude-code:pay", "awaiting"),
    row("external:claude-code:web", "working"),
    row("chat:weekly", "working"),
    row("scheduled:backup", "failed"),
  ])

  it("lists each task once and agrees with Glance's counts", () => {
    const view = fleetPageView({ sessions, slice })
    expect(ids(view)).toEqual({
      sessions: ["pay", "web"],
      elsewhere: ["chat:login", "run:audit", "chat:weekly", "scheduled:backup"],
    })
    expect(view.counts).toEqual({ awaiting: 3, working: 2, failed: 1 })
    expect(view.unlisted).toBe(0)
  })

  it.each([
    ["awaiting", ["pay"], ["chat:login", "run:audit"]],
    ["working", ["web"], ["chat:weekly"]],
    ["failed", [], ["scheduled:backup"]],
  ] as const)("shows what Glance counted as %s", (filter, own, elsewhere) => {
    expect(ids(fleetPageView({ sessions, slice, filter }))).toEqual({ sessions: own, elsewhere })
  })

  it("reads an agent whose turn failed as Glance does", () => {
    const failed = agent("x", "idle", { lastError: { kind: "turn" } } as Partial<FleetSession>)
    const view = fleetPageView({ sessions: [failed], slice: null, filter: "failed" })
    expect(ids(view).sessions).toEqual(["x"])
    expect(view.counts.failed).toBe(1)
  })

  it("reports what the summary counted but did not send, less what is listed here", () => {
    const capped = summary([row("chat:a", "awaiting"), row("chat:b", "working")], {
      counts: { awaiting: 4, working: 1, failed: 0 },
      total: 9,
    })
    // `pay` waits here and is not among the rows sent: it is one of the four.
    const own = [agent("pay", "waiting-permission")]
    expect(fleetPageView({ sessions: own, slice: capped }).unlisted).toBe(6)
    const waiting = fleetPageView({ sessions: own, slice: capped, filter: "awaiting" })
    expect(waiting.unlisted).toBe(2)
    expect(waiting.counts.awaiting).toBe(4)
  })

  it("goes by this page's own reading of an agent the summary has out of date", () => {
    const old = summary([row("external:claude-code:pay", "awaiting")])
    const view = fleetPageView({ sessions: [agent("pay", "working")], slice: old })
    expect(view.counts).toEqual({ awaiting: 0, working: 1, failed: 0 })
    expect(view.elsewhere).toEqual([])
    expect(view.unlisted).toBe(0)
  })

  it("works from the monitored agents alone", () => {
    const view = fleetPageView({ sessions, slice: null })
    expect(view.counts).toEqual({ awaiting: 1, working: 1, failed: 0 })
    expect(view.elsewhere).toEqual([])
  })

  it("knows whether the linked row is on screen", () => {
    const has = (rowId: string, filter?: "failed") =>
      fleetPageView({ sessions, slice, rowId, filter }).hasLinkedRow
    expect(has("external:claude-code:pay")).toBe(true)
    expect(has("chat:login")).toBe(true)
    expect(has("chat:login", "failed")).toBe(false)
    expect(has("chat:gone")).toBe(false)
    expect(fleetPageView({ sessions, slice }).hasLinkedRow).toBe(false)
  })
})

it("accepts both ids a run of our own can be filed under", () => {
  const own = agent("s1", "working", { agent: "cognia", executionRunId: "r1" } as never)
  expect(fleetSessionRowIds(own)).toEqual(["run:r1", "chat:s1"])
  expect(fleetSessionRowIds(agent("s1", "working"))).toEqual(["external:claude-code:s1"])
})

it("knows its filters", () => {
  expect(isFleetPageFilter("failed")).toBe(true)
  expect(isFleetPageFilter("done")).toBe(false)
  expect(isFleetPageFilter(null)).toBe(false)
})
