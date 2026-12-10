import {
  CHANGE_DIFF_AVAILABILITIES,
  RUN_CHANGE_KINDS,
  appliedFilesOfPatch,
  buildUndoSelectionArgs,
  defaultUndoSelectionPaths,
  hasAppliedPatchChanges,
  hasUnappliedPatchChanges,
  isSensitiveResourcePath,
  patchFileAppliedCoverage,
  projectPatchSetChanges,
  type ChangeDiffAvailability,
} from "./run-changes"
import type { ChangeKind, PatchSet } from "./types"

type Covers<Union extends string, List extends readonly string[]> =
  Exclude<Union, List[number]> extends never ? true : never

/** Fails to compile if a union member has no entry in the exported list. */
const availabilitiesCovered: Covers<ChangeDiffAvailability, typeof CHANGE_DIFF_AVAILABILITIES> =
  true
const kindsCovered: Covers<ChangeKind, typeof RUN_CHANGE_KINDS> = true

type PatchFile = PatchSet["files"][number]

function hunk(over: Partial<PatchFile["hunks"][number]> = {}): PatchFile["hunks"][number] {
  return {
    id: "hunk:1:abc",
    header: "@@ -1,2 +1,3 @@",
    forwardPatchHash: "f",
    inversePatchHash: "i",
    additions: 2,
    deletions: 1,
    ...over,
  }
}

function file(over: Partial<PatchFile> = {}): PatchFile {
  return {
    path: "src/app.ts",
    oldPath: null,
    kind: "modified",
    resourceKind: "file",
    beforeHash: "b",
    afterHash: "a",
    beforeMode: 33188,
    afterMode: 33188,
    binary: false,
    hunks: [hunk()],
    ...over,
  }
}

function patchSet(files: PatchFile[]): PatchSet {
  return {
    patchId: "patch:1",
    taskId: "task:1",
    runId: "run:s1:2",
    state: "ready",
    baseRevision: 4,
    appliedRevision: null,
    reversible: true,
    files,
    createdAt: 1_700_000_000_000,
  }
}

describe("isSensitiveResourcePath", () => {
  it.each([
    ".env",
    "app/.env",
    ".env.local",
    "config/credentials.json",
    "credentials.yaml",
    "credentials.yml",
    "keys/id_rsa",
    "id_ed25519",
    ".ssh/known_hosts",
    "certs/server.pem",
    "certs/server.key",
    "bundle.p12",
    "bundle.pfx",
  ])("treats %s as sensitive", (path) => {
    expect(isSensitiveResourcePath(path)).toBe(true)
  })

  it.each(["src/env.ts", "README.md", "environment.tsx", "a/keyboard.ts", "notes.keynote"])(
    "leaves %s alone",
    (path) => {
      expect(isSensitiveResourcePath(path)).toBe(false)
    }
  )

  it("normalizes Windows separators and case", () => {
    expect(isSensitiveResourcePath("App\\Config\\.ENV")).toBe(true)
    expect(isSensitiveResourcePath("certs\\Server.PEM")).toBe(true)
  })

  it("does not treat a leading-dot name as an extension match", () => {
    // ".key" is a dotfile named `.key`, not a file with a `key` extension —
    // `lastIndexOf(".") <= 0` guards it. It is still not sensitive by name.
    expect(isSensitiveResourcePath(".key")).toBe(false)
  })
})

describe("projectPatchSetChanges", () => {
  it("marks a modified text file with hunks as available and counts its lines", () => {
    const result = projectPatchSetChanges(patchSet([file()]))
    expect(result.files).toEqual([
      expect.objectContaining({
        path: "src/app.ts",
        kind: "modified",
        availability: "available",
        hunkCount: 1,
        stats: { additions: 2, deletions: 1 },
      }),
    ])
    expect(result.totals).toEqual({ files: 1, additions: 2, deletions: 1, withheld: 0 })
  })

  it("allows retained created text to be rebuilt without claiming known line counts", () => {
    const result = projectPatchSetChanges(
      patchSet([file({ path: "src/new.ts", kind: "created", beforeHash: null, hunks: [] })])
    )
    expect(result.files[0].availability).toBe("available")
    expect(result.files[0].stats).toBeUndefined()
    expect(result.files[0].hunkCount).toBe(0)
    expect(result.totals.withheld).toBe(0)
  })

  it("withholds only metadata-only or missing-blob legacy text", () => {
    const result = projectPatchSetChanges(
      patchSet([
        file({ path: "mode.sh", beforeHash: "same", afterHash: "same", hunks: [] }),
        file({ path: "missing.txt", beforeHash: null, afterHash: null, hunks: [] }),
        file({ path: "removed.txt", kind: "deleted", afterHash: null, hunks: [] }),
      ])
    )
    expect(result.files.map((entry) => entry.availability)).toEqual([
      "noTextDiff",
      "noTextDiff",
      "available",
    ])
  })

  it("reports binary and symlink changes without asking for a body", () => {
    const result = projectPatchSetChanges(
      patchSet([
        file({ path: "assets/logo.png", binary: true, hunks: [] }),
        file({ path: "bin/current", resourceKind: "symlink", hunks: [] }),
      ])
    )
    expect(result.files.map((entry) => entry.availability)).toEqual(["binary", "symlink"])
    expect(result.totals.withheld).toBe(2)
  })

  it("withholds a sensitive path even when the ledger did store hunks for it", () => {
    // The ledger keeps hunks for a modified `.env` like any other text file;
    // the host would refuse the body, and this surface must not ask.
    const result = projectPatchSetChanges(patchSet([file({ path: "app/.env" })]))
    expect(result.files[0].availability).toBe("sensitive")
    expect(result.totals).toEqual({ files: 1, additions: 0, deletions: 0, withheld: 1 })
  })

  it("keeps a withheld file's lines out of the totals", () => {
    const result = projectPatchSetChanges(
      patchSet([
        file({ path: "src/a.ts", hunks: [hunk({ additions: 3, deletions: 0 })] }),
        file({ path: "app/.env", hunks: [hunk({ additions: 9, deletions: 9 })] }),
      ])
    )
    expect(result.totals).toEqual({ files: 2, additions: 3, deletions: 0, withheld: 1 })
  })

  it("sums every hunk of a file and tolerates missing counts", () => {
    const result = projectPatchSetChanges(
      patchSet([
        file({
          hunks: [
            hunk({ additions: 1, deletions: 2 }),
            hunk({ id: "hunk:2:def", additions: undefined, deletions: undefined }),
            hunk({ id: "hunk:3:ghi", additions: 4, deletions: 0 }),
          ],
        }),
      ])
    )
    expect(result.files[0].stats).toEqual({ additions: 5, deletions: 2 })
    expect(result.files[0].hunkCount).toBe(3)
  })

  it("carries the rename origin and sorts by path", () => {
    const result = projectPatchSetChanges(
      patchSet([
        file({ path: "z.ts" }),
        file({ path: "a.ts", kind: "renamed", oldPath: "old/a.ts", beforeHash: "a", hunks: [] }),
      ])
    )
    expect(result.files.map((entry) => entry.path)).toEqual(["a.ts", "z.ts"])
    expect(result.files[0].oldPath).toBe("old/a.ts")
    expect(result.files[0].availability).toBe("noTextDiff")
  })

  it("carries the run id so the surface can key expansion to the right turn", () => {
    const result = projectPatchSetChanges(patchSet([]))
    expect(result.runId).toBe("run:s1:2")
    expect(result.totals).toEqual({ files: 0, additions: 0, deletions: 0, withheld: 0 })
  })

  it("exports label-coverage lists that match their unions", () => {
    expect(availabilitiesCovered).toBe(true)
    expect(kindsCovered).toBe(true)
    expect(CHANGE_DIFF_AVAILABILITIES).toHaveLength(5)
    expect(RUN_CHANGE_KINDS).toHaveLength(4)
  })

  it("computes per-file and per-hunk applied coverage for sequential apply and revert (F02, A06)", () => {
    const f1 = file({
      path: "src/a.ts",
      hunks: [hunk({ id: "h1" }), hunk({ id: "h2" })],
    })
    const f2 = file({ path: "src/b.ts", hunks: [hunk({ id: "h3" })] })
    const partial = {
      ...patchSet([f1, f2]),
      state: "applied" as const,
      appliedFiles: [
        {
          path: "src/a.ts",
          beforeApplyHash: "b",
          afterApplyHash: "a",
          beforeKind: "file" as const,
          afterKind: "file" as const,
          beforeMode: null,
          afterMode: null,
          binary: false,
        },
      ],
      appliedSelection: [{ path: "src/a.ts", hunkIds: ["h1"] }],
      appliedSelectionKnown: true,
    }
    expect(patchFileAppliedCoverage(partial, f1).status).toBe("partial")
    expect([...patchFileAppliedCoverage(partial, f1).appliedHunkIds]).toEqual(["h1"])
    expect(patchFileAppliedCoverage(partial, f2).status).toBe("none")
    expect(appliedFilesOfPatch(partial).map((f) => f.path)).toEqual(["src/a.ts"])
    expect(hasUnappliedPatchChanges(partial)).toBe(true)
    expect(hasAppliedPatchChanges(partial)).toBe(true)

    const reverted = { ...patchSet([f1, f2]), state: "reverted" as const, appliedFiles: [] }
    expect(hasUnappliedPatchChanges(reverted)).toBe(true)
    expect(hasAppliedPatchChanges(reverted)).toBe(false)
  })

  it("defaults undo selection to agent files on mixed runs and excludes user uploads (A03)", () => {
    const mixed = [
      { path: "agent.ts", origin: "agent" as const },
      { path: "editor.ts", origin: "unknown" as const },
      { path: "upload.md", origin: "user" as const },
    ]
    expect(defaultUndoSelectionPaths(mixed)).toEqual(["agent.ts"])
    expect(buildUndoSelectionArgs(mixed, ["agent.ts"])).toEqual([{ path: "agent.ts", hunkIds: [] }])
    expect(buildUndoSelectionArgs(mixed, ["agent.ts", "editor.ts", "upload.md"])).toEqual([
      { path: "agent.ts", hunkIds: [] },
      { path: "editor.ts", hunkIds: [] },
      { path: "upload.md", hunkIds: [] },
    ])

    const pureUnknown = [
      { path: "a.ts", origin: "unknown" as const },
      { path: "b.ts", origin: "unknown" as const },
    ]
    expect(defaultUndoSelectionPaths(pureUnknown)).toEqual(["a.ts", "b.ts"])
    expect(buildUndoSelectionArgs(pureUnknown, ["a.ts", "b.ts"])).toBeUndefined()
    expect(buildUndoSelectionArgs(pureUnknown, ["a.ts"])).toEqual([{ path: "a.ts", hunkIds: [] }])
  })
})
