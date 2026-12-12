import { MeetingError, type NormalizedMeetingEventItem } from "./types"

export type TranscriptFormat = "webvtt" | "srt" | "timestamped" | "plain"

export interface ParsedImportedTranscript {
  format: TranscriptFormat
  items: NormalizedMeetingEventItem[]
  speakerCount: number
  rawBytes: number
}

function parseClockToMs(clock: string): number | undefined {
  const cleaned = clock.trim().replace(",", ".")
  const parts = cleaned.split(":")
  if (parts.length < 2 || parts.length > 3) return undefined
  const nums = parts.map((p) => Number(p))
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return undefined
  if (nums.length === 2) {
    return Math.round((nums[0]! * 60 + nums[1]!) * 1000)
  }
  return Math.round((nums[0]! * 3600 + nums[1]! * 60 + nums[2]!) * 1000)
}

const CUE_TIME_RE =
  /^(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)/

const VTT_VOICE_RE = /^<v(?:\.[^>\s]+)?\s+([^>]+)>([\s\S]*)$/i

const INLINE_TIMESTAMP_SPEAKER_RE =
  /^\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?\s+([^:：]{1,48})[:：]\s*(.+)$/

const SPEAKER_PREFIX_RE = /^([^:：\n]{1,40})(?::\s+|：\s*)(.+)$/

function stripCueTags(text: string): { speaker?: string; cleaned: string } {
  const voiceMatch = VTT_VOICE_RE.exec(text.trim())
  if (voiceMatch) {
    const speaker = voiceMatch[1]!.trim()
    const body = voiceMatch[2]!.replace(/<\/?[^>]+>/g, "").trim()
    return { speaker, cleaned: body }
  }
  const cleaned = text.replace(/<\/?[^>]+>/g, "").trim()
  const speakerMatch = SPEAKER_PREFIX_RE.exec(cleaned)
  if (speakerMatch) {
    return { speaker: speakerMatch[1]!.trim(), cleaned: speakerMatch[2]!.trim() }
  }
  return { cleaned }
}

function parseCueBlocks(
  rawText: string,
  format: "webvtt" | "srt",
  baseEpochMs: number
): NormalizedMeetingEventItem[] {
  const normalized = rawText.replace(/\r\n?/g, "\n").trim()
  const blocks = normalized.split(/\n{2,}/)
  const items: NormalizedMeetingEventItem[] = []

  for (let i = 0; i < blocks.length; i++) {
    const lines = blocks[i]!.split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
    if (lines.length === 0) continue
    if (lines[0]!.toUpperCase().startsWith("WEBVTT") || lines[0]!.startsWith("NOTE")) continue

    let timeIdx = 0
    if (/^\d+$/.test(lines[0]!) && lines[1] && CUE_TIME_RE.test(lines[1])) {
      timeIdx = 1
    }
    const timeMatch = CUE_TIME_RE.exec(lines[timeIdx] ?? "")
    if (!timeMatch) continue

    const startOffset = parseClockToMs(timeMatch[1]!)
    const endOffset = parseClockToMs(timeMatch[2]!)
    const bodyRaw = lines
      .slice(timeIdx + 1)
      .join(" ")
      .trim()
    if (!bodyRaw) continue

    const { speaker, cleaned } = stripCueTags(bodyRaw)
    if (!cleaned) continue

    items.push({
      providerEventId: `import_${format}_${i}`,
      itemKey: `import_${i}`,
      eventType: "transcript_imported",
      providerTimeMs: startOffset !== undefined ? baseEpochMs + startOffset : baseEpochMs,
      displayName: speaker || "Unknown speaker",
      text: cleaned,
      startTimeMs: startOffset !== undefined ? baseEpochMs + startOffset : undefined,
      endTimeMs: endOffset !== undefined ? baseEpochMs + endOffset : undefined,
      finality: "final",
      raw: { format, index: i, speaker: speaker ?? null, text: cleaned },
    })
  }
  return items
}

/**
 * Parse an externally exported meeting transcript (WebVTT, SRT, timestamped lines,
 * or plain `Speaker: text` lines) into normalized meeting events for `artifact-import`.
 */
export function parseImportedTranscript(
  rawText: string,
  options: { baseEpochMs?: number } = {}
): ParsedImportedTranscript {
  const trimmed = rawText.trim()
  if (!trimmed) {
    throw new MeetingError("invalid-target", "Transcript text cannot be empty.")
  }
  const rawBytes = new TextEncoder().encode(trimmed).byteLength
  const baseEpochMs = options.baseEpochMs ?? Date.now()
  const lines = trimmed.replace(/\r\n?/g, "\n").split("\n")

  let format: TranscriptFormat = "plain"
  let items: NormalizedMeetingEventItem[] = []

  if (lines[0]?.trim().toUpperCase().startsWith("WEBVTT")) {
    format = "webvtt"
    items = parseCueBlocks(trimmed, "webvtt", baseEpochMs)
  } else if (lines.some((line) => CUE_TIME_RE.test(line.trim()))) {
    format = "srt"
    items = parseCueBlocks(trimmed, "srt", baseEpochMs)
  } else {
    let matchedTimestamped = 0
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim()
      if (!line) continue

      const tsMatch = INLINE_TIMESTAMP_SPEAKER_RE.exec(line)
      if (tsMatch) {
        matchedTimestamped += 1
        const offset = parseClockToMs(tsMatch[1]!)
        const speaker = tsMatch[2]!.trim()
        const text = tsMatch[3]!.trim()
        items.push({
          providerEventId: `import_ts_${i}`,
          itemKey: `import_${i}`,
          eventType: "transcript_imported",
          providerTimeMs: offset !== undefined ? baseEpochMs + offset : baseEpochMs + i * 1000,
          displayName: speaker || "Unknown speaker",
          text,
          startTimeMs: offset !== undefined ? baseEpochMs + offset : undefined,
          finality: "final",
          raw: { format: "timestamped", line: i, speaker, text },
        })
        continue
      }

      const spMatch = SPEAKER_PREFIX_RE.exec(line)
      if (spMatch) {
        const speaker = spMatch[1]!.trim()
        const text = spMatch[2]!.trim()
        items.push({
          providerEventId: `import_plain_${i}`,
          itemKey: `import_${i}`,
          eventType: "transcript_imported",
          providerTimeMs: baseEpochMs + i * 1000,
          displayName: speaker || "Unknown speaker",
          text,
          startTimeMs: baseEpochMs + i * 1000,
          finality: "unknown",
          raw: { format: "plain", line: i, speaker, text },
        })
        continue
      }

      items.push({
        providerEventId: `import_plain_${i}`,
        itemKey: `import_${i}`,
        eventType: "transcript_imported",
        providerTimeMs: baseEpochMs + i * 1000,
        displayName: "Unknown speaker",
        text: line,
        startTimeMs: baseEpochMs + i * 1000,
        finality: "unknown",
        raw: { format: "plain", line: i, text: line },
      })
    }
    format = matchedTimestamped > 0 ? "timestamped" : "plain"
  }

  if (items.length === 0) {
    throw new MeetingError(
      "invalid-target",
      "No readable transcript lines were found in the supplied input."
    )
  }

  const speakers = new Set(items.map((item) => item.displayName ?? "Unknown speaker"))
  return {
    format,
    items,
    speakerCount: speakers.size,
    rawBytes,
  }
}
