import { DEFAULT_GLANCE_PANEL_SETTINGS } from "./presets"
import { homeFleetSummary, speaksOnHome } from "./home-view"
import { GLANCE_SNAPSHOT_VERSION, type GlanceFleetSlice, type GlanceSnapshotV1 } from "./snapshot"
import type { GlanceLayoutEntry, GlanceModuleId } from "@cognia/plugin-contract/types/glance/layout"

function makeFleet(overrides: Partial<GlanceFleetSlice> = {}): GlanceFleetSlice {
  return {
    updatedAt: 1_000,
    counts: { working: 0, awaiting: 0, failed: 0 },
    total: 0,
    rows: [],
    workflows: { running: 0, latest: null },
    ...overrides,
  }
}

function makeSnapshot(fleet: GlanceFleetSlice | null = null): GlanceSnapshotV1 {
  return {
    version: GLANCE_SNAPSHOT_VERSION,
    epoch: 0,
    revision: 0,
    generatedAt: 1_000,
    config: DEFAULT_GLANCE_PANEL_SETTINGS,
    workspace: null,
    when: {} as GlanceSnapshotV1["when"],
    actions: [],
    fleet,
    usage: null,
    quota: null,
    agenda: null,
    activity: null,
    recents: null,
    pet: null,
  }
}

const entry = (id: GlanceModuleId): GlanceLayoutEntry => ({ id, size: "compact", hidden: false })

describe("speaksOnHome", () => {
  const snapshot = (fleet: GlanceFleetSlice | null) => makeSnapshot(fleet)
  const fleetEntry = entry("fleet")

  describe("fleet", () => {
    it("is quiet when every count and running workflow is zero", () => {
      expect(speaksOnHome(fleetEntry, snapshot(makeFleet()), [], null)).toBe(false)
    })

    it("is quiet while the slice is null", () => {
      expect(speaksOnHome(fleetEntry, snapshot(null), [], null)).toBe(false)
    })

    it("is quiet when the desktop cannot supply it, even with work running", () => {
      const busy = makeFleet({ counts: { working: 3, awaiting: 1, failed: 1 } })
      expect(
        speaksOnHome(fleetEntry, snapshot(busy), [], {
          kind: "unavailable",
          reason: "host-offline",
        })
      ).toBe(false)
      expect(
        speaksOnHome(fleetEntry, snapshot(busy), [], {
          kind: "unavailable",
          reason: "host-unsupported",
        })
      ).toBe(false)
    })

    it.each([
      ["working", makeFleet({ counts: { working: 1, awaiting: 0, failed: 0 } })],
      ["awaiting", makeFleet({ counts: { working: 0, awaiting: 1, failed: 0 } })],
      ["failed", makeFleet({ counts: { working: 0, awaiting: 0, failed: 1 } })],
      ["running workflows", makeFleet({ workflows: { running: 2, latest: null } })],
    ])("speaks with %s", (_label, fleet) => {
      expect(speaksOnHome(fleetEntry, snapshot(fleet), [], null)).toBe(true)
    })

    it("speaks with a host reading", () => {
      const fleet = makeFleet({ workflows: { running: 1, latest: null } })
      expect(
        speaksOnHome(fleetEntry, snapshot(fleet), [], {
          kind: "host",
          host: "Mac",
          at: 1,
          live: false,
        })
      ).toBe(true)
    })
  })

  describe("quick", () => {
    it("is quiet with no shortcuts and speaks with any", () => {
      expect(speaksOnHome(entry("quick"), snapshot(null), [], null)).toBe(false)
      expect(speaksOnHome(entry("quick"), snapshot(null), ["search"], null)).toBe(true)
    })
  })

  describe("usage, activity and recents", () => {
    // `speaksOnHome` reads one field of each slice; the rest is irrelevant here.
    const withSlices = (slices: Partial<GlanceSnapshotV1>): GlanceSnapshotV1 => ({
      ...snapshot(null),
      ...slices,
    })
    const usage = (turns: number) =>
      ({ month: { turns, tokens: 0, knownCostUsd: 0 } }) as GlanceSnapshotV1["usage"]
    const activity = (activeDays: number) => ({ activeDays }) as GlanceSnapshotV1["activity"]
    const recents = (count: number): GlanceSnapshotV1["recents"] => ({
      updatedAt: 1,
      rows: Array.from({ length: count }, (_, i) => ({
        id: `s${i}`,
        title: `S${i}`,
        updatedAt: 1,
      })),
    })

    it("are quiet on a fresh device: no slice yet, or nothing in it", () => {
      for (const id of ["usage", "activity", "recents"] as const) {
        expect(speaksOnHome(entry(id), snapshot(null), [], null)).toBe(false)
      }
      const empty = withSlices({ usage: usage(0), activity: activity(0), recents: recents(0) })
      expect(speaksOnHome(entry("usage"), empty, [], null)).toBe(false)
      expect(speaksOnHome(entry("activity"), empty, [], null)).toBe(false)
      expect(speaksOnHome(entry("recents"), empty, [], null)).toBe(false)
    })

    it("speak once there is something to show", () => {
      const busy = withSlices({ usage: usage(3), activity: activity(1), recents: recents(2) })
      expect(speaksOnHome(entry("usage"), busy, [], null)).toBe(true)
      expect(speaksOnHome(entry("activity"), busy, [], null)).toBe(true)
      expect(speaksOnHome(entry("recents"), busy, [], null)).toBe(true)
    })
  })

  describe("start", () => {
    const withStart = (start: GlanceSnapshotV1["start"]) => ({ ...snapshot(null), start })

    it("speaks while a first step is left", () => {
      const start = {
        updatedAt: 1,
        steps: [
          { id: "folder" as const, done: true },
          { id: "schedule" as const, done: false },
        ],
      }
      expect(speaksOnHome(entry("start"), withStart(start), [], null)).toBe(true)
    })

    it("leaves the home once every step is done", () => {
      const start = { updatedAt: 1, steps: [{ id: "folder" as const, done: true }] }
      expect(speaksOnHome(entry("start"), withStart(start), [], null)).toBe(false)
    })

    it("is quiet before its first read and on a snapshot built without it", () => {
      expect(speaksOnHome(entry("start"), withStart(null), [], null)).toBe(false)
      expect(speaksOnHome(entry("start"), snapshot(null), [], null)).toBe(false)
    })
  })

  it.each<GlanceModuleId>(["quota", "agenda", "pet"])("always lets %s speak", (id) => {
    expect(speaksOnHome(entry(id), snapshot(null), [], null)).toBe(true)
    expect(
      speaksOnHome(entry(id), snapshot(null), [], { kind: "unavailable", reason: "host-offline" })
    ).toBe(true)
  })
})

describe("homeFleetSummary", () => {
  it("is null without a fleet slice", () => {
    expect(homeFleetSummary(null)).toBeNull()
  })

  it("is null when nothing needs the user and nothing runs", () => {
    expect(homeFleetSummary(makeFleet())).toBeNull()
  })

  it("counts awaiting plus failed as needing the user", () => {
    expect(homeFleetSummary(makeFleet({ counts: { working: 0, awaiting: 2, failed: 1 } }))).toEqual(
      { needs: 3, running: 0 }
    )
  })

  it("counts working tasks plus running workflows as running", () => {
    expect(
      homeFleetSummary(
        makeFleet({
          counts: { working: 1, awaiting: 0, failed: 0 },
          workflows: { running: 2, latest: null },
        })
      )
    ).toEqual({ needs: 0, running: 3 })
  })

  it("reports both halves together", () => {
    expect(
      homeFleetSummary(
        makeFleet({
          counts: { working: 1, awaiting: 1, failed: 1 },
          workflows: { running: 1, latest: null },
        })
      )
    ).toEqual({ needs: 2, running: 2 })
  })
})
