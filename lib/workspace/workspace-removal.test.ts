import {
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
  it("round-trips through the row's metadata, beside what else is there", () => {
    const metadata = metadataWithRemovalMarker({ plugin: 1 }, marker)
    expect(metadata).toEqual({ plugin: 1, [REMOVAL_METADATA_KEY]: marker })
    expect(readRemovalMarker({ metadata })).toEqual(marker)
    expect(metadataWithRemovalMarker(metadata, undefined)).toEqual({ plugin: 1 })
    expect(metadataWithRemovalMarker({ [REMOVAL_METADATA_KEY]: marker }, undefined)).toBeUndefined()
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
