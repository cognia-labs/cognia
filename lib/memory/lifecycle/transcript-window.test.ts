import type { MemoryJob } from "@cognia/memory/types"
import { legacyTranscriptCheckpoint, resolveJobTranscriptWindow } from "./transcript-window"

type Entry = { id?: string; role: string; text: string }

const msg = (id: string, role = "user"): Entry => ({ id, role, text: `${id} body` })

function jobWith(patch: Partial<Pick<MemoryJob, "dedupeKey" | "checkpoint">>) {
  return { dedupeKey: "turn-extraction:s1:turn:2", ...patch }
}

describe("legacyTranscriptCheckpoint", () => {
  it.each([
    ["turn-extraction:s1:turn:2", 2],
    ["session-distill:s1:12", 12],
    ["project-mining:s1:m9:3", 3],
  ])("reads the trailing count off %s", (key, expected) => {
    expect(legacyTranscriptCheckpoint(key)).toBe(expected)
  })

  it.each(["vector-reconcile:2026-08-30", "turn-extraction:s1:turn:0", "no-digits"])(
    "returns undefined for %s",
    (key) => {
      expect(legacyTranscriptCheckpoint(key)).toBeUndefined()
    }
  )
})

describe("resolveJobTranscriptWindow", () => {
  const full = [msg("m1"), msg("m2"), msg("m3"), msg("m4")]

  it("resolves the id window, not a prefix of the current transcript", () => {
    const checkpoint = {
      transcriptRevision: 1,
      firstMessageId: "m2",
      lastMessageId: "m3",
      messageCount: 2,
    }
    const result = resolveJobTranscriptWindow(jobWith({ checkpoint }), full, 1)
    expect(result).toEqual({ ok: true, transcript: [full[1], full[2]] })
  })

  it("does not take a rewritten message for the one it was queued with", () => {
    const edited = [msg("m1"), { id: "m2b", role: "user", text: "rewritten" }, msg("m3"), msg("m4")]
    const checkpoint = {
      transcriptRevision: 1,
      firstMessageId: "m1",
      lastMessageId: "m2",
      messageCount: 2,
    }
    expect(resolveJobTranscriptWindow(jobWith({ checkpoint }), edited, 2)).toEqual({
      ok: false,
      code: "source_missing",
      terminal: true,
    })
    // The count alone cannot tell the two apart.
    const legacy = resolveJobTranscriptWindow(
      jobWith({ dedupeKey: "turn-extraction:s1:turn:2" }),
      edited,
      2
    )
    expect(legacy).toEqual({ ok: true, transcript: [edited[0], edited[1]] })
  })

  it("is terminal, not retryable, when a window endpoint is gone", () => {
    const checkpoint = {
      transcriptRevision: 1,
      firstMessageId: "m1",
      lastMessageId: "gone",
      messageCount: 2,
    }
    expect(resolveJobTranscriptWindow(jobWith({ checkpoint }), full, 1)).toEqual({
      ok: false,
      code: "source_missing",
      terminal: true,
    })
  })

  it("reports snapshot_changed when the window still resolves but spans a different count", () => {
    // A message was inserted between the endpoints.
    const checkpoint = {
      transcriptRevision: 1,
      firstMessageId: "m1",
      lastMessageId: "m3",
      messageCount: 2,
    }
    expect(resolveJobTranscriptWindow(jobWith({ checkpoint }), full, 1)).toEqual({
      ok: false,
      code: "snapshot_changed",
      terminal: true,
    })
  })

  it("proceeds — flagged — when the revision advanced but the window verified intact", () => {
    // `updateMessageMetadata` bumps the revision without changing any text.
    // Treating that as fatal would discard the majority of valid jobs.
    const checkpoint = {
      transcriptRevision: 1,
      firstMessageId: "m1",
      lastMessageId: "m2",
      messageCount: 2,
    }
    expect(resolveJobTranscriptWindow(jobWith({ checkpoint }), full, 9)).toEqual({
      ok: true,
      transcript: [full[0], full[1]],
      resultCode: "revision_advanced_window_intact",
    })
  })

  it("does not flag drift when the session revision is unknown", () => {
    const checkpoint = {
      transcriptRevision: 1,
      firstMessageId: "m1",
      lastMessageId: "m2",
      messageCount: 2,
    }
    const result = resolveJobTranscriptWindow(jobWith({ checkpoint }), full, undefined)
    expect(result).toEqual({ ok: true, transcript: [full[0], full[1]] })
  })

  it("ignores a stale duplicate id before the window start", () => {
    const withDuplicate = [msg("m3"), msg("m1"), msg("m2"), msg("m3")]
    const checkpoint = {
      transcriptRevision: 1,
      firstMessageId: "m1",
      lastMessageId: "m3",
      messageCount: 3,
    }
    expect(resolveJobTranscriptWindow(jobWith({ checkpoint }), withDuplicate, 1)).toEqual({
      ok: true,
      transcript: [withDuplicate[1], withDuplicate[2], withDuplicate[3]],
    })
  })

  it("falls back to the legacy count for rows written before checkpoints existed", () => {
    expect(
      resolveJobTranscriptWindow(jobWith({ dedupeKey: "session-distill:s1:3" }), full, 5)
    ).toEqual({ ok: true, transcript: [full[0], full[1], full[2]] })
  })

  it("loads a checkpointed job whose dedupe key has no trailing count", () => {
    // This is what unblocks job kinds that do not encode a count in their key.
    const checkpoint = {
      transcriptRevision: 1,
      firstMessageId: "m1",
      lastMessageId: "m2",
      messageCount: 2,
    }
    expect(
      resolveJobTranscriptWindow(
        jobWith({ dedupeKey: "project-mining:run-a", checkpoint }),
        full,
        1
      )
    ).toEqual({ ok: true, transcript: [full[0], full[1]] })
  })

  it("stays retryable when neither a checkpoint nor a usable count is available", () => {
    // The tail may simply not have been persisted yet.
    expect(
      resolveJobTranscriptWindow(jobWith({ dedupeKey: "vector-reconcile:x" }), full, 1)
    ).toEqual({
      ok: false,
      code: "transcript_checkpoint_unavailable",
      terminal: false,
    })
    expect(resolveJobTranscriptWindow(jobWith({ dedupeKey: "a:99" }), full, 1)).toEqual({
      ok: false,
      code: "transcript_checkpoint_unavailable",
      terminal: false,
    })
  })
})
