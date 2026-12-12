import type { PluginContext } from "@cognia/plugin-sdk"
import { formatSegmentTime } from "./summary"
import type { MeetingArtifact, MeetingSession, SpeakerStat, TranscriptSegment } from "./types"

/** Compute per-speaker talk share statistics for the interactive transcript breakdown. */
export function computeSpeakerStats(segments: readonly TranscriptSegment[]): SpeakerStat[] {
  if (segments.length === 0) return []
  const bySpeaker = new Map<
    string,
    {
      speakerId?: string
      displayName: string
      segmentCount: number
      charCount: number
      firstAt?: number
      lastAt?: number
    }
  >()

  let totalChars = 0
  for (const seg of segments) {
    const key = seg.speakerId ? `id:${seg.speakerId}` : `name:${seg.displayName}`
    const chars = seg.text.trim().length
    totalChars += chars
    const t = seg.startTimeMs ?? seg.receivedAt
    const prev = bySpeaker.get(key)
    if (!prev) {
      bySpeaker.set(key, {
        speakerId: seg.speakerId,
        displayName: seg.displayName,
        segmentCount: 1,
        charCount: chars,
        firstAt: t,
        lastAt: t,
      })
    } else {
      prev.segmentCount += 1
      prev.charCount += chars
      if (prev.firstAt === undefined || t < prev.firstAt) prev.firstAt = t
      if (prev.lastAt === undefined || t > prev.lastAt) prev.lastAt = t
    }
  }

  return [...bySpeaker.entries()]
    .map(([key, row]) => ({
      key,
      speakerId: row.speakerId,
      displayName: row.displayName,
      segmentCount: row.segmentCount,
      charCount: row.charCount,
      sharePercent: totalChars > 0 ? Math.round((row.charCount / totalChars) * 100) : 0,
      firstAt: row.firstAt,
      lastAt: row.lastAt,
    }))
    .sort((a, b) => b.charCount - a.charCount || b.segmentCount - a.segmentCount)
}

/** Deterministic initials (up to 2 glyphs) for `@cognia/plugin-ui` AvatarFallback. */
export function speakerInitials(displayName: string): string {
  const trimmed = displayName.trim()
  if (!trimmed) return "?"
  const parts = trimmed.split(/\s+/).filter(Boolean)
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase()
  }
  return trimmed.slice(0, 2).toUpperCase()
}

/**
 * Format a complete private Markdown meeting dossier (metadata, coverage caveats,
 * bookmarks, private notes, summaries, and full transcript).
 */
export function formatMeetingMarkdown(args: {
  session: MeetingSession
  segments: readonly TranscriptSegment[]
  artifacts: readonly MeetingArtifact[]
  locale?: "en" | "zh-CN"
}): string {
  const { session, segments, artifacts, locale = "zh-CN" } = args
  const zh = locale === "zh-CN"
  const title = session.ref.topic ?? session.ref.number ?? session.id
  const lines: string[] = [`# ${title}`, ""]

  lines.push(zh ? "## 会议元信息" : "## Meeting Metadata")
  lines.push(`- ${zh ? "平台" : "Provider"}: ${session.provider}`)
  lines.push(`- ${zh ? "模式" : "Mode"}: ${session.mode}`)
  if (session.ref.number) lines.push(`- ${zh ? "会议号" : "Meeting Number"}: ${session.ref.number}`)
  if (session.ref.instanceId) {
    lines.push(`- ${zh ? "实例 ID" : "Instance ID"}: ${session.ref.instanceId}`)
  }
  if (session.ref.importSource) {
    lines.push(`- ${zh ? "导入来源" : "Import Source"}: ${session.ref.importSource}`)
  }
  lines.push(
    `- ${zh ? "状态" : "Status"}: ${
      session.mode === "personal-entry"
        ? `personal=${session.personalEvidence}`
        : `attendance=${session.attendance}, capture=${session.capture}`
    }`
  )
  lines.push(
    `- ${zh ? "覆盖统计" : "Coverage"}: ${segments.length} ${zh ? "条片段" : "segments"}, ${
      session.coverage.gaps.length
    } ${zh ? "处缺口" : "gaps"}, ${session.coverage.sharedDocuments.length} ${
      zh ? "份未自动读取共享文档线索" : "unverified shared document hints"
    }`
  )
  lines.push("")

  if (session.notes && session.notes.trim().length > 0) {
    lines.push(zh ? "## 私有议程与笔记" : "## Private Agenda & Notes")
    lines.push(session.notes.trim())
    lines.push("")
  }

  if (session.actionItems && session.actionItems.length > 0) {
    lines.push(zh ? "## 待办事项" : "## Action Items")
    for (const item of session.actionItems) {
      const box = item.done ? "[x]" : "[ ]"
      const meta: string[] = []
      if (item.owner) meta.push(`@${item.owner}`)
      if (item.dueDate) meta.push(`${zh ? "截止" : "due"}: ${item.dueDate}`)
      const suffix = meta.length > 0 ? ` (${meta.join(" · ")})` : ""
      const cite = item.sourceSegmentId ? ` \`[${item.sourceSegmentId}]\`` : ""
      lines.push(`- ${box} ${item.text}${suffix}${cite}`)
    }
    lines.push("")
  }

  const bookmarked = segments.filter((seg) => seg.bookmarked)
  if (bookmarked.length > 0) {
    lines.push(zh ? "## 重点收藏片段" : "## Bookmarked Moments")
    for (const seg of bookmarked) {
      const time = formatSegmentTime(seg.startTimeMs ?? seg.receivedAt) ?? "—"
      lines.push(`- **${seg.displayName}** (${time}): ${seg.text} \`[${seg.id}]\``)
    }
    lines.push("")
  }

  if (artifacts.length > 0) {
    lines.push(zh ? "## 私有摘要与产物" : "## Private Summaries & Artifacts")
    for (const art of artifacts) {
      lines.push(`### ${art.title}`)
      if (art.coverageSummary.partialReasons.length > 0) {
        lines.push(
          `> ${zh ? "部分覆盖提示" : "Partial coverage caveats"}: ${art.coverageSummary.partialReasons.join(", ")}`
        )
        lines.push("")
      }
      lines.push(art.markdown)
      lines.push("")
    }
  }

  if (segments.length > 0) {
    lines.push(zh ? "## 完整转写记录" : "## Full Transcript")
    for (const seg of segments) {
      const time = formatSegmentTime(seg.startTimeMs ?? seg.receivedAt) ?? "—"
      const star = seg.bookmarked ? " ★" : ""
      lines.push(`- \`[${time}]\` **${seg.displayName}**${star}: ${seg.text}`)
    }
    lines.push("")
  }

  return lines.join("\n")
}

/**
 * Save a formatted meeting dossier into Cognia's Workspace Artifact dock via `ctx.artifact`.
 */
export async function saveMeetingToWorkspaceArtifact(
  ctx: Pick<PluginContext, "artifact">,
  args: {
    session: MeetingSession
    segments: readonly TranscriptSegment[]
    artifacts: readonly MeetingArtifact[]
    locale?: "en" | "zh-CN"
  }
): Promise<string> {
  const markdown = formatMeetingMarkdown(args)
  const title = `${args.session.ref.topic ?? args.session.ref.number ?? args.session.id} — Meeting Dossier`
  const artifactId = await ctx.artifact.createArtifact({
    title,
    content: markdown,
    language: "markdown",
    type: "document",
    kind: "cognia-meetings/dossier",
    schemaVersion: 1,
  })
  ctx.artifact.openArtifact(artifactId)
  return artifactId
}
