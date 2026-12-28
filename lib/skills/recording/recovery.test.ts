import type { SkillRecordingRow } from "@/lib/db/skill-recordings"

import { unfinishedRecordings } from "./recovery"
import type { RecoverableBundle } from "./types"

function row(id: string, patch: Partial<SkillRecordingRow> = {}): SkillRecordingRow {
  return {
    id,
    bundleId: id,
    status: "captured",
    edits: { bySeq: {}, manual: [] },
    selectedAssetIds: [],
    stepCount: 1,
    includedCount: 1,
    bundleBytes: 0,
    versionNumber: 1,
    createdAt: 10,
    updatedAt: 10,
    ...patch,
  }
}

function bundle(recordingId: string, patch: Partial<RecoverableBundle> = {}): RecoverableBundle {
  return {
    recordingId,
    startedAt: 10,
    stepCount: 3,
    totalBytes: 100,
    outcome: "completed",
    scopeSummary: "Safari",
    scopeKind: "window",
    ...patch,
  }
}

const ids = (...args: Parameters<typeof unfinishedRecordings>) =>
  unfinishedRecordings(...args).map((recording) => recording.id)

describe("unfinishedRecordings", () => {
  it("lists every one of them, newest first", () => {
    const rows = [
      row("cut-off", { status: "interrupted", createdAt: 1 }),
      row("half-done", { status: "drafting", createdAt: 3 }),
      row("captured", { createdAt: 2 }),
    ]
    const bundles = rows.map((r) => bundle(r.id))
    expect(ids(rows, bundles, undefined)).toEqual(["half-done", "captured", "cut-off"])
  })

  it("says what there is to pick up", () => {
    const [recording] = unfinishedRecordings(
      [
        row("a", {
          draft: {
            name: "Draft",
            description: "",
            content: "",
            tags: [],
            category: "custom",
            allowedTools: [],
          },
          interrupt: { reason: "limitReached", at: 1 },
        }),
      ],
      [bundle("a")],
      undefined
    )
    expect(recording).toEqual({
      id: "a",
      startedAt: 10,
      stepCount: 3,
      scopeSummary: "Safari",
      hasDraft: true,
      interruptReason: "limitReached",
    })
  })

  it("leaves out a saved recording, and keeps a new version over the same bundle", () => {
    const rows = [
      row("saved", { status: "saved" }),
      row("fork", { bundleId: "saved", status: "drafting" }),
    ]
    expect(ids(rows, [bundle("saved")], undefined)).toEqual(["fork"])
  })

  it("offers a bundle a crash left without a row", () => {
    const [orphan] = unfinishedRecordings(
      [],
      [bundle("orphan", { outcome: "open", scopeKind: "desktop", scopeSummary: "Whole desktop" })],
      undefined
    )
    expect(orphan).toMatchObject({ id: "orphan", stepCount: 3, scopeSummary: "", hasDraft: false })
  })

  it("does not offer a row whose bundle is gone, unless it never had one", () => {
    const rows = [
      row("gone"),
      row("from-chat", { stepCount: 4, source: { kind: "session", sessionId: "s" } }),
    ]
    expect(unfinishedRecordings(rows, [], undefined)).toMatchObject([
      { id: "from-chat", stepCount: 4 },
    ])
  })

  it("keeps its hands off the recording that is running", () => {
    expect(
      ids([row("live", { status: "recording" })], [bundle("live"), bundle("other")], "live")
    ).toEqual(["other"])
    expect(ids([], [bundle("live")], "live")).toEqual([])
  })
})
