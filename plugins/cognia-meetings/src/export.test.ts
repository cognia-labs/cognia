import {
  computeSpeakerStats,
  formatMeetingMarkdown,
  saveMeetingToWorkspaceArtifact,
  speakerInitials,
} from "./export"
import { createFakeMeetingHost } from "./meeting.test-helpers"
import type { MeetingArtifact, MeetingSession, TranscriptSegment } from "./types"

const session: MeetingSession = {
  id: "mtg_exp",
  schemaVersion: 1,
  requestId: "req_exp",
  mode: "artifact-import",
  provider: "zoom",
  ref: { provider: "zoom", topic: "Q4 Launch Sync", importSource: "zoom.vtt" },
  connectionRef: "",
  attendance: "left",
  capture: "stopped",
  artifact: "ready",
  personalEvidence: "none",
  controlRevision: 1,
  contentRevision: 1,
  generation: 1,
  deadlineAt: 1_000,
  notes: "- Confirm rollout checklist\n- Check error rates",
  actionItems: [
    {
      id: "act_1",
      text: "Publish final release notes",
      owner: "Alice Chen",
      dueDate: "Friday",
      done: true,
      sourceSegmentId: "seg_1",
      createdAt: 1_500,
      updatedAt: 1_600,
    },
    {
      id: "act_2",
      text: "Verify monitoring dashboard",
      done: false,
      createdAt: 1_500,
      updatedAt: 1_500,
    },
  ],
  coverage: {
    segmentCount: 2,
    unknownSpeakerCount: 0,
    rawBytes: 120,
    gaps: [],
    sharedDocuments: [],
  },
  createdAt: 1_000,
  updatedAt: 2_000,
}

const segments: TranscriptSegment[] = [
  {
    id: "seg_1",
    sessionId: "mtg_exp",
    sourceEventId: "ev_1",
    sourceItemKey: "import:0",
    speakerId: "u1",
    displayName: "Alice Chen",
    startTimeMs: 1_700_000_001_000,
    text: "Let us finalize the release schedule today.",
    finality: "final",
    bookmarked: true,
    receivedAt: 1_700_000_001_000,
  },
  {
    id: "seg_2",
    sessionId: "mtg_exp",
    sourceEventId: "ev_2",
    sourceItemKey: "import:1",
    displayName: "Bob",
    startTimeMs: 1_700_000_005_000,
    text: "Agreed!",
    finality: "final",
    receivedAt: 1_700_000_005_000,
  },
]

const artifacts: MeetingArtifact[] = [
  {
    id: "art_1",
    sessionId: "mtg_exp",
    kind: "decisions",
    coverageRevision: 1,
    title: "Q4 Launch Sync — Decisions & Risks",
    markdown: "- Finalize release schedule today [seg_1].",
    citations: [{ segmentId: "seg_1", speaker: "Alice Chen", excerpt: "Let us finalize..." }],
    coverageSummary: {
      segmentCount: 2,
      unknownSpeakerCount: 0,
      gapCount: 0,
      sharedDocMissingCount: 0,
      partialReasons: ["imported-external-transcript"],
    },
    privateOnly: true,
    createdAt: 2_000,
    updatedAt: 2_000,
  },
]

describe("export: speaker analytics, markdown dossier, workspace artifact export", () => {
  it("computes speaker share stats and initials accurately", () => {
    const stats = computeSpeakerStats(segments)
    expect(stats).toHaveLength(2)
    expect(stats[0]?.displayName).toBe("Alice Chen")
    expect(stats[0]?.sharePercent).toBeGreaterThan(stats[1]!.sharePercent)
    expect(speakerInitials("Alice Chen")).toBe("AC")
    expect(speakerInitials("张三")).toBe("张三")
  })

  it("formats a complete Markdown dossier including notes, bookmarked moments, summaries, and transcript", () => {
    const md = formatMeetingMarkdown({ session, segments, artifacts, locale: "en" })
    expect(md).toContain("# Q4 Launch Sync")
    expect(md).toContain("## Private Agenda & Notes")
    expect(md).toContain("Confirm rollout checklist")
    expect(md).toContain("## Action Items")
    expect(md).toContain("- [x] Publish final release notes (@Alice Chen · due: Friday) `[seg_1]`")
    expect(md).toContain("- [ ] Verify monitoring dashboard")
    expect(md).toContain("## Bookmarked Moments")
    expect(md).toContain("Alice Chen")
    expect(md).toContain("## Private Summaries & Artifacts")
    expect(md).toContain("## Full Transcript")
  })

  it("saves the formatted dossier to Workspace Artifacts via ctx.artifact and opens it", async () => {
    const host = createFakeMeetingHost()
    const id = await saveMeetingToWorkspaceArtifact(host.ctx, {
      session,
      segments,
      artifacts,
      locale: "zh-CN",
    })
    expect(id).toBe("ws_art_1")
    expect(host.createArtifactMock).toHaveBeenCalledWith(
      expect.objectContaining({
        language: "markdown",
        type: "document",
        kind: "cognia-meetings/dossier",
      })
    )
    expect(host.openArtifactMock).toHaveBeenCalledWith("ws_art_1")
  })
})
