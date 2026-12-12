import {
  buildFeishuMeetingUrl,
  normalizeMeetingNumber,
  parseOfficialMeetingLink,
} from "./providers"
import { MeetingError, type ParsedMeetingInvitation, type ParsedMeetingLink } from "./types"

const URL_CANDIDATE_RE = /\b(?:https|feishu|lark|zoommtg|wemeet|msteams):\/\/[^\s<>"{}|\\^`[\]]+/gi
const TOPIC_LINE_RE = /^(?:会议主题|主题|Topic|Meeting Topic|Subject)\s*[:：]\s*(.+)$/im
const PASSWORD_LINE_RE =
  /(?:入会密码|会议密码|密码|Passcode|Password|Meeting PIN)\s*[:：]\s*([A-Za-z0-9]{1,12})\b/i
const MEETING_NUMBER_LINE_RE =
  /(?:会议\s*ID|会议号|Meeting\s*ID|Room\s*ID)\s*[:：]\s*(\d[\d\s-]{8,14})/i
const TIME_RANGE_RE =
  /(\d{4})[-/](\d{1,2})[-/](\d{1,2})\s+(\d{1,2}):(\d{2})(?:\s*[-~至到]\s*(\d{1,2}):(\d{2}))?/

function stripTrailingPunctuation(url: string): string {
  return url.replace(/[),.;:!?，。；：！？]+$/, "")
}

function parseTimeRange(text: string): { startAt?: number; durationMinutes?: number } {
  const match = TIME_RANGE_RE.exec(text)
  if (!match) return {}
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const start = new Date(year, month - 1, day, hour, minute, 0, 0)
  if (Number.isNaN(start.getTime())) return {}

  let durationMinutes: number | undefined
  if (match[6] && match[7]) {
    const endHour = Number(match[6])
    const endMin = Number(match[7])
    const diff = endHour * 60 + endMin - (hour * 60 + minute)
    if (diff >= 15 && diff <= 480) durationMinutes = diff
  }
  return { startAt: start.getTime(), durationMinutes }
}

/**
 * Parse either a single official URL / 9-digit number OR a full multi-line meeting
 * invitation block pasted from Feishu / Zoom / Tencent Meeting / Teams / Google Meet.
 *
 * Security:
 * - Strictly delegates URL verification to `parseOfficialMeetingLink`.
 * - Rejects unsafe schemes (`javascript:`, `file:`, `data:`, `http:`) and spoofed domains.
 * - Extracts optional PIN only as a transient field (callers must seal in `ctx.secrets` or discard).
 */
export function parseMeetingInputOrInvitation(rawInput: string): ParsedMeetingInvitation {
  if (!rawInput || !rawInput.trim()) {
    throw new MeetingError("invalid-target", "Meeting link or invitation text is empty.")
  }

  const trimmed = rawInput.trim()

  // Fast path: single-line plain meeting number (9-12 digits).
  if (!trimmed.includes("\n") && /^\d[\d\s-]{8,14}$/.test(trimmed)) {
    const number = normalizeMeetingNumber(trimmed)
    return {
      link: parseOfficialMeetingLink(buildFeishuMeetingUrl(number).officialUrl),
    }
  }

  // Fast path: single-line URL or unsafe scheme (keep strict rejection on rawInput).
  if (!trimmed.includes("\n") && /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return {
      link: parseOfficialMeetingLink(rawInput),
    }
  }

  // Multi-line invitation block: scan for the first valid official meeting URL.
  let matchedLink: ParsedMeetingLink | undefined
  let lastError: unknown
  for (const match of trimmed.matchAll(URL_CANDIDATE_RE)) {
    const candidate = stripTrailingPunctuation(match[0]!)
    try {
      matchedLink = parseOfficialMeetingLink(candidate)
      break
    } catch (err) {
      lastError = err
    }
  }

  // Fallback for invitation text with a Feishu meeting ID line (e.g. "会议 ID：123 456 789")
  // when no URL was included.
  const numberMatch = MEETING_NUMBER_LINE_RE.exec(trimmed)
  const extractedNumber = numberMatch ? normalizeMeetingNumber(numberMatch[1]!) : undefined

  if (!matchedLink && extractedNumber) {
    const isTencent = /腾讯会议|tencent|wemeet/i.test(trimmed)
    const isZoom = /\bzoom\b/i.test(trimmed)
    if (isTencent) {
      matchedLink = parseOfficialMeetingLink(
        `https://meeting.tencent.com/dm/join?meeting_code=${extractedNumber}`
      )
    } else if (isZoom) {
      matchedLink = parseOfficialMeetingLink(`https://zoom.us/j/${extractedNumber}`)
    } else {
      matchedLink = parseOfficialMeetingLink(buildFeishuMeetingUrl(extractedNumber).officialUrl)
    }
  }

  if (!matchedLink) {
    if (lastError instanceof MeetingError) throw lastError
    throw new MeetingError(
      "invalid-target",
      "No valid official meeting link or 9-digit meeting number was found in the pasted text."
    )
  }

  // Merge extracted meeting number if URL didn't carry it.
  const link: ParsedMeetingLink =
    !matchedLink.meetingNumber && extractedNumber
      ? { ...matchedLink, meetingNumber: extractedNumber }
      : matchedLink

  const topicMatch = TOPIC_LINE_RE.exec(trimmed)
  const topic = topicMatch?.[1]?.trim().slice(0, 140) || undefined

  const passwordMatch = PASSWORD_LINE_RE.exec(trimmed)
  const transientPassword = passwordMatch?.[1]?.trim() || undefined

  const { startAt, durationMinutes } = parseTimeRange(trimmed)

  return {
    link,
    topic,
    transientPassword,
    startAt,
    durationMinutes,
  }
}
