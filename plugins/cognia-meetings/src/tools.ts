import type { PluginContext } from "@cognia/plugin-sdk"
import { computeSpeakerStats } from "./export"
import { parseMeetingInputOrInvitation } from "./invite-parser"
import { getProviderCapabilities } from "./providers"
import type { MeetingRuntime } from "./runtime"
import type { MeetingProviderId } from "./types"

export const MEETING_TOOLS_MANIFEST = [
  {
    name: "meeting_list_sessions",
    description:
      "List local meeting sessions (AI participant-bot, personal-entry, and imported transcripts) with attendance, capture, artifact, and coverage status.",
    parametersSchema: {
      type: "object",
      properties: {
        limit: { type: "number", minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "meeting_get_transcript",
    description:
      "Read persisted private transcript segments, speaker breakdown, bookmarks, and content gaps for a specific meeting session.",
    parametersSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", minLength: 1 },
        limit: { type: "number", minimum: 1, maximum: 200 },
        bookmarkedOnly: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "meeting_get_summary",
    description:
      "Read persisted private summary, decisions, action-items, and follow-up draft artifacts with citations for a specific meeting session.",
    parametersSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", minLength: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "meeting_parse_link",
    description:
      "Validate and classify an official meeting link (Feishu/Lark, Zoom, Tencent Meeting, Teams, Google Meet) and report per-platform capabilities without joining.",
    parametersSchema: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string", minLength: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "meeting_import_transcript",
    description:
      "Import an external meeting transcript (WebVTT, SRT, timestamped, or plain speaker lines) into encrypted private storage for summarization and search.",
    parametersSchema: {
      type: "object",
      required: ["title", "rawText"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        provider: {
          type: "string",
          enum: ["feishu", "zoom", "tencent", "teams", "google-meet"],
        },
        rawText: { type: "string", minLength: 1 },
        sourceLabel: { type: "string", maxLength: 120 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "meeting_list_upcoming",
    description:
      "List scheduled upcoming meetings with start time, platform, mode, and countdown/expiry status.",
    parametersSchema: {
      type: "object",
      properties: {
        includeCompleted: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "meeting_export_markdown",
    description:
      "Export a formatted private Markdown dossier (metadata, notes, bookmarks, summaries, and transcript) for a meeting session.",
    parametersSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", minLength: 1 },
        locale: { type: "string", enum: ["en", "zh-CN"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "meeting_search_transcripts",
    description:
      "Search across all persisted private meeting transcripts by keyword or speaker name and return matching segment citations.",
    parametersSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1, maxLength: 200 },
        limit: { type: "number", minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  },
] as const

export function registerMeetingToolsAndCommands(
  ctx: PluginContext,
  runtime: MeetingRuntime
): () => void {
  const disposers: Array<() => void> = []

  disposers.push(
    ctx.agent.registerTool({
      name: "meeting_list_sessions",
      definition: {
        name: "meeting_list_sessions",
        description: MEETING_TOOLS_MANIFEST[0].description,
        access: "read",
        parametersSchema: MEETING_TOOLS_MANIFEST[0].parametersSchema as unknown as Record<
          string,
          unknown
        >,
      },
      execute: async (args) => {
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.min(Math.max(Math.round(args.limit), 1), 50)
            : 20
        const sessions = (await runtime.store.listSessions()).slice(0, limit)
        return {
          sessions: sessions.map((s) => ({
            id: s.id,
            provider: s.provider,
            mode: s.mode,
            topic: s.ref.topic,
            meetingNumber: s.ref.number,
            instanceId: s.ref.instanceId,
            attendance: s.attendance,
            capture: s.capture,
            artifact: s.artifact,
            personalEvidence: s.personalEvidence,
            segmentCount: s.coverage.segmentCount,
            gapCount: s.coverage.gaps.length,
            hasNotes: Boolean(s.notes?.trim()),
            updatedAt: new Date(s.updatedAt).toISOString(),
          })),
        }
      },
    })
  )

  disposers.push(
    ctx.agent.registerTool({
      name: "meeting_get_transcript",
      definition: {
        name: "meeting_get_transcript",
        description: MEETING_TOOLS_MANIFEST[1].description,
        access: "read",
        parametersSchema: MEETING_TOOLS_MANIFEST[1].parametersSchema as unknown as Record<
          string,
          unknown
        >,
      },
      execute: async (args) => {
        const sessionId = String(args.sessionId ?? "")
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.min(Math.max(Math.round(args.limit), 1), 200)
            : 100
        const bookmarkedOnly = args.bookmarkedOnly === true
        const session = await runtime.store.getSession(sessionId)
        if (!session) return { error: `Meeting session "${sessionId}" not found.` }
        const allSegments = await runtime.listSegments(sessionId)
        const filtered = bookmarkedOnly ? allSegments.filter((s) => s.bookmarked) : allSegments
        const segments = filtered.slice(-limit)
        return {
          sessionId: session.id,
          attendance: session.attendance,
          capture: session.capture,
          gaps: session.coverage.gaps,
          sharedDocuments: session.coverage.sharedDocuments,
          speakerStats: computeSpeakerStats(allSegments),
          segments: segments.map((seg) => ({
            id: seg.id,
            speaker: seg.displayName,
            speakerId: seg.speakerId ?? "unknown",
            startTimeMs: seg.startTimeMs,
            finality: seg.finality,
            bookmarked: Boolean(seg.bookmarked),
            text: seg.text,
          })),
        }
      },
    })
  )

  disposers.push(
    ctx.agent.registerTool({
      name: "meeting_get_summary",
      definition: {
        name: "meeting_get_summary",
        description: MEETING_TOOLS_MANIFEST[2].description,
        access: "read",
        parametersSchema: MEETING_TOOLS_MANIFEST[2].parametersSchema as unknown as Record<
          string,
          unknown
        >,
      },
      execute: async (args) => {
        const sessionId = String(args.sessionId ?? "")
        const session = await runtime.store.getSession(sessionId)
        if (!session) return { error: `Meeting session "${sessionId}" not found.` }
        const artifacts = await runtime.listArtifacts(sessionId)
        return {
          sessionId: session.id,
          artifactStatus: session.artifact,
          notes: session.notes,
          artifacts: artifacts.map((a) => ({
            id: a.id,
            kind: a.kind,
            coverageRevision: a.coverageRevision,
            title: a.title,
            markdown: a.markdown,
            coverageSummary: a.coverageSummary,
            citations: a.citations,
            privateOnly: a.privateOnly,
          })),
        }
      },
    })
  )

  disposers.push(
    ctx.agent.registerTool({
      name: "meeting_parse_link",
      definition: {
        name: "meeting_parse_link",
        description: MEETING_TOOLS_MANIFEST[3].description,
        access: "read",
        parametersSchema: MEETING_TOOLS_MANIFEST[3].parametersSchema as unknown as Record<
          string,
          unknown
        >,
      },
      execute: async (args) => {
        const invitation = parseMeetingInputOrInvitation(String(args.url ?? ""))
        const parsed = invitation.link
        const capabilities = getProviderCapabilities(parsed.provider)
        return {
          parsed,
          topic: invitation.topic,
          hasTransientPassword: Boolean(invitation.transientPassword),
          capabilities,
        }
      },
    })
  )

  disposers.push(
    ctx.agent.registerTool({
      name: "meeting_import_transcript",
      definition: {
        name: "meeting_import_transcript",
        description: MEETING_TOOLS_MANIFEST[4].description,
        access: "write",
        parametersSchema: MEETING_TOOLS_MANIFEST[4].parametersSchema as unknown as Record<
          string,
          unknown
        >,
      },
      execute: async (args) => {
        const provider = (args.provider as MeetingProviderId | undefined) ?? "feishu"
        const res = await runtime.importTranscriptSession({
          title: String(args.title ?? ""),
          provider,
          rawText: String(args.rawText ?? ""),
          sourceLabel: typeof args.sourceLabel === "string" ? args.sourceLabel : undefined,
        })
        return {
          sessionId: res.session.id,
          format: res.format,
          insertedSegments: res.insertedSegments,
          speakerCount: res.speakerCount,
        }
      },
    })
  )

  disposers.push(
    ctx.agent.registerTool({
      name: "meeting_list_upcoming",
      definition: {
        name: "meeting_list_upcoming",
        description: MEETING_TOOLS_MANIFEST[5].description,
        access: "read",
        parametersSchema: MEETING_TOOLS_MANIFEST[5].parametersSchema as unknown as Record<
          string,
          unknown
        >,
      },
      execute: async (args) => {
        const includeCompleted = args.includeCompleted === true
        const schedules = await runtime.listSchedules()
        const filtered = includeCompleted
          ? schedules
          : schedules.filter((s) => s.status === "upcoming" || s.status === "notified")
        return {
          schedules: filtered.map((s) => ({
            id: s.id,
            title: s.title,
            provider: s.provider,
            mode: s.mode,
            status: s.status,
            startAt: new Date(s.startAt).toISOString(),
            durationMinutes: s.durationMinutes,
            meetingNumber: s.meetingNumber,
          })),
        }
      },
    })
  )

  disposers.push(
    ctx.agent.registerTool({
      name: "meeting_export_markdown",
      definition: {
        name: "meeting_export_markdown",
        description: MEETING_TOOLS_MANIFEST[6].description,
        access: "read",
        parametersSchema: MEETING_TOOLS_MANIFEST[6].parametersSchema as unknown as Record<
          string,
          unknown
        >,
      },
      execute: async (args) => {
        const sessionId = String(args.sessionId ?? "")
        const locale = args.locale === "en" ? "en" : "zh-CN"
        const markdown = await runtime.formatSessionMarkdown(sessionId, locale)
        return { sessionId, markdown }
      },
    })
  )

  disposers.push(
    ctx.agent.registerTool({
      name: "meeting_search_transcripts",
      definition: {
        name: "meeting_search_transcripts",
        description: MEETING_TOOLS_MANIFEST[7].description,
        access: "read",
        parametersSchema: MEETING_TOOLS_MANIFEST[7].parametersSchema as unknown as Record<
          string,
          unknown
        >,
      },
      execute: async (args) => {
        const query = String(args.query ?? "")
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.min(Math.max(Math.round(args.limit), 1), 50)
            : 20
        const hits = await runtime.searchTranscripts(query, limit)
        return { query, hits }
      },
    })
  )

  if (ctx.commands?.registerSlashCommand) {
    disposers.push(
      ctx.commands.registerSlashCommand({
        id: "meeting",
        name: "meeting",
        description: "Open the Meetings panel or validate a meeting link.",
        handler: async (args) => {
          const trimmed = args.trim()
          if (trimmed) {
            try {
              const parsed = parseMeetingInputOrInvitation(trimmed).link
              const capabilities = getProviderCapabilities(parsed.provider)
              await ctx.ui.openViewContainer("meetings")
              return {
                handled: true,
                message: `${parsed.provider} (${parsed.meetingNumber ?? parsed.host}) — bot: ${capabilities.joinParticipant}, personal: ${capabilities.personalEntry}`,
              }
            } catch (err) {
              return {
                handled: true,
                message: err instanceof Error ? err.message : String(err),
              }
            }
          }
          await ctx.ui.openViewContainer("meetings")
          return { handled: true }
        },
      })
    )
  }

  if (ctx.quickActions?.registerMany) {
    disposers.push(
      ctx.quickActions.registerMany([
        {
          id: "open-meetings",
          title: "Open Meetings",
          labelKey: "quickAction.openMeetings",
          description: "Open the Meetings rail workspace.",
          icon: "Video",
          surfaces: ["palette", "tray"],
          run: async () => {
            await ctx.ui.openViewContainer("meetings")
            return { kind: "status" }
          },
        },
      ])
    )
  }

  return () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose()
      } catch {
        // Best-effort disposer cleanup.
      }
    }
  }
}
