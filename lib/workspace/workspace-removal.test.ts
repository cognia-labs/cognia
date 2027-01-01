import {
  acceptsWorkspaceMove,
  currentRemovalLeaseOwnerId,
  hasActiveRemovalLease,
  isForeignRemovalLeaseHeld,
  metadataWithRemovalMarker,
  readRemovalMarker,
  REMOVAL_METADATA_KEY,
  WorkspaceBusyError,
  WorkspaceRemovalIncompleteError,
  type ProjectRemovalMarker,
} from "./workspace-removal"

const marker: ProjectRemovalMarker = {
  mode: "delete-data",
  startedAt: 1,
  done: ["contents"],
  schedules: [{ taskId: "t", name: "T", action: "pause", remote: false }],
  residue: ["vectors"],
  failure: { stage: "cleanup", message: "remote down", at: 2 },
}

describe("removal marker", () => {
  it("closes destinations during a lease and after contents settle", () => {
    const project = { id: "target", isArchived: false }
    expect(acceptsWorkspaceMove(project)).toBe(true)
    expect(acceptsWorkspaceMove(undefined)).toBe(false)
    expect(acceptsWorkspaceMove({ ...project, isArchived: true })).toBe(false)
    const pending = {
      ...project,
      metadata: metadataWithRemovalMarker(undefined, {
        ...marker,
        done: [],
        lease: { ownerId: "other", expiresAt: 10 },
      }),
    }
    expect(acceptsWorkspaceMove(pending, 9)).toBe(false)
    expect(acceptsWorkspaceMove(pending, 10)).toBe(true)
    expect(
      acceptsWorkspaceMove({ ...project, metadata: metadataWithRemovalMarker(undefined, marker) })
    ).toBe(false)
  })

  it("round-trips through the row's metadata, beside what else is there", () => {
    const metadata = metadataWithRemovalMarker({ plugin: 1 }, marker)
    expect(metadata).toEqual({ plugin: 1, [REMOVAL_METADATA_KEY]: marker })
    expect(readRemovalMarker({ metadata })).toEqual(marker)
    expect(metadataWithRemovalMarker(metadata, undefined)).toEqual({ plugin: 1 })
    expect(metadataWithRemovalMarker({ [REMOVAL_METADATA_KEY]: marker }, undefined)).toBeUndefined()
  })

  it("keeps the apps already uninstalled, by name (W05)", () => {
    const stopped = { ...marker, done: [], uninstalledApps: ["Todo", "Timer"] }
    expect(readRemovalMarker({ metadata: metadataWithRemovalMarker(undefined, stopped) })).toEqual(
      stopped
    )
    expect(
      readRemovalMarker({
        metadata: { [REMOVAL_METADATA_KEY]: { ...marker, uninstalledApps: ["Todo", 7] } },
      })?.uninstalledApps
    ).toEqual(["Todo"])
  })

  it("reads a malformed marker as none", () => {
    for (const raw of [
      null,
      "x",
      { ...marker, mode: "nuke" },
      { ...marker, startedAt: "1" },
      { ...marker, done: ["contents", "everything"] },
      { ...marker, schedules: undefined },
    ]) {
      expect(readRemovalMarker({ metadata: { [REMOVAL_METADATA_KEY]: raw } })).toBeUndefined()
    }
    expect(readRemovalMarker(undefined)).toBeUndefined()
  })

  it("drops unknown residue steps and a malformed failure", () => {
    const read = readRemovalMarker({
      metadata: {
        [REMOVAL_METADATA_KEY]: {
          ...marker,
          residue: ["vectors", "disk"],
          failure: { stage: "x" },
        },
      },
    })
    expect(read?.residue).toEqual(["vectors"])
    expect(read?.failure).toBeUndefined()
  })
})

describe("removal errors", () => {
  it("carry what the manager needs to explain them", () => {
    expect(new WorkspaceBusyError("p", "session-running")).toMatchObject({
      code: "workspace_busy",
      projectId: "p",
      reason: "session-running",
    })
    const cause = new Error("boom")
    expect(new WorkspaceRemovalIncompleteError("p", marker, { cause })).toMatchObject({
      code: "workspace_removal_incomplete",
      marker,
      cause,
    })
  })
})

describe("cross-process removal lease (F27 / X11)", () => {
  it("parses and evaluates active vs expired and own vs foreign leases", () => {
    const project = {
      metadata: metadataWithRemovalMarker(undefined, {
        ...marker,
        lease: { ownerId: "other-process", expiresAt: 5_000 },
      }),
    }
    expect(hasActiveRemovalLease(project, 4_000)).toBe(true)
    expect(isForeignRemovalLeaseHeld(project, 4_000)).toBe(true)
    expect(hasActiveRemovalLease(project, 5_000)).toBe(false)
    expect(isForeignRemovalLeaseHeld(project, 5_000)).toBe(false)

    const own = {
      metadata: metadataWithRemovalMarker(undefined, {
        ...marker,
        lease: { ownerId: currentRemovalLeaseOwnerId, expiresAt: 5_000 },
      }),
    }
    expect(hasActiveRemovalLease(own, 4_000)).toBe(true)
    expect(isForeignRemovalLeaseHeld(own, 4_000)).toBe(false)
  })
})
