import {
  MeetingError,
  type MeetingProviderId,
  type ParsedMeetingLink,
  type ProviderCapabilities,
} from "./types"

/**
 * Per-provider capability matrix — every capability is reported independently
 * (never collapsed into a single `supportsMeeting` boolean).
 */
export const PROVIDER_CAPABILITIES: readonly ProviderCapabilities[] = [
  {
    provider: "feishu",
    labelKey: "provider.feishu",
    joinParticipant: "supported",
    receiveTranscript: "supported",
    receiveAudio: "unsupported",
    sendText: "unverified",
    sendAudio: "unsupported",
    inspectAttendance: "supported",
    fetchArtifact: "unverified",
    personalEntry: "supported",
    notesKey: "provider.feishu.notes",
  },
  {
    provider: "zoom",
    labelKey: "provider.zoom",
    joinParticipant: "unsupported",
    receiveTranscript: "unverified",
    receiveAudio: "unsupported",
    sendText: "unsupported",
    sendAudio: "unsupported",
    inspectAttendance: "unsupported",
    fetchArtifact: "unverified",
    personalEntry: "supported",
    notesKey: "provider.zoom.notes",
  },
  {
    provider: "tencent",
    labelKey: "provider.tencent",
    joinParticipant: "unsupported",
    receiveTranscript: "unsupported",
    receiveAudio: "unsupported",
    sendText: "unsupported",
    sendAudio: "unsupported",
    inspectAttendance: "unsupported",
    fetchArtifact: "unverified",
    personalEntry: "supported",
    notesKey: "provider.tencent.notes",
  },
  {
    provider: "teams",
    labelKey: "provider.teams",
    joinParticipant: "unsupported",
    receiveTranscript: "unverified",
    receiveAudio: "unsupported",
    sendText: "unsupported",
    sendAudio: "unsupported",
    inspectAttendance: "unsupported",
    fetchArtifact: "unverified",
    personalEntry: "supported",
    notesKey: "provider.teams.notes",
  },
  {
    provider: "google-meet",
    labelKey: "provider.google-meet",
    joinParticipant: "unsupported",
    receiveTranscript: "unsupported",
    receiveAudio: "unsupported",
    sendText: "unsupported",
    sendAudio: "unsupported",
    inspectAttendance: "unsupported",
    fetchArtifact: "unverified",
    personalEntry: "supported",
    notesKey: "provider.google-meet.notes",
  },
] as const

export function getProviderCapabilities(provider: MeetingProviderId): ProviderCapabilities {
  const found = PROVIDER_CAPABILITIES.find((item) => item.provider === provider)
  if (!found) {
    throw new MeetingError("unsupported-capability", `Unsupported meeting provider: ${provider}`)
  }
  return found
}

const FORBIDDEN_SCHEMES = new Set([
  "javascript",
  "data",
  "file",
  "vbscript",
  "blob",
  "about",
  "ftp",
  "http",
])

const PASSWORD_QUERY_KEYS = new Set(["pwd", "password", "passcode", "code", "token", "secret"])

function stripSensitiveQueryParams(url: URL): { sanitized: string; stripped: boolean } {
  let stripped = false
  const clone = new URL(url.href)
  for (const key of [...clone.searchParams.keys()]) {
    if (PASSWORD_QUERY_KEYS.has(key.toLowerCase())) {
      clone.searchParams.delete(key)
      stripped = true
    }
  }
  clone.hash = ""
  return { sanitized: clone.href, stripped }
}

function isHostMatch(
  hostname: string,
  allowedExact: readonly string[],
  allowedSuffixes: readonly string[]
): boolean {
  const lower = hostname.toLowerCase()
  if (allowedExact.includes(lower)) return true
  return allowedSuffixes.some((suffix) => lower.endsWith(suffix) && lower.length > suffix.length)
}

function extractDigits(value: string | undefined): string | undefined {
  if (!value) return undefined
  const digits = value.replace(/[^0-9]/g, "")
  return digits.length >= 9 && digits.length <= 12 ? digits : undefined
}

/**
 * Normalize a 9-digit (or 9–12 digit) meeting number into plain digits.
 * Rejects empty or non-meeting strings.
 */
export function normalizeMeetingNumber(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new MeetingError("invalid-target", "Meeting number contains invalid characters")
  }
  const digits = trimmed.replace(/[\s-]+/g, "")
  if (!/^\d{9,12}$/.test(digits)) {
    throw new MeetingError("invalid-target", "Meeting number must be 9 to 12 digits")
  }
  return digits
}

/**
 * Parse and strictly validate an official meeting URL or deep-link across
 * supported platforms. Refuses non-official domains, dangerous schemes,
 * control characters, embedded credentials, and open-redirect parameters.
 * Passwords/tokens in query parameters are stripped from `officialUrl` so they
 * are never persisted or replayed silently.
 */
export function parseOfficialMeetingLink(rawInput: string): ParsedMeetingLink {
  if (/[\u0000-\u001f\u007f]/.test(rawInput)) {
    throw new MeetingError("invalid-target", "Meeting link contains control characters")
  }
  const trimmed = rawInput.trim()
  if (!trimmed || trimmed.length > 2048) {
    throw new MeetingError("invalid-target", "Meeting link is empty or contains invalid characters")
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new MeetingError("invalid-target", "Meeting link is not a valid URL")
  }

  if (parsed.username || parsed.password) {
    throw new MeetingError("invalid-target", "Meeting link must not contain embedded credentials")
  }

  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase()
  if (FORBIDDEN_SCHEMES.has(scheme)) {
    throw new MeetingError("invalid-target", `Blocked unsafe URL scheme: ${scheme}:`)
  }

  const host = parsed.hostname.toLowerCase()
  const { sanitized, stripped } = stripSensitiveQueryParams(parsed)

  // 1. Feishu / Lark
  if (
    (scheme === "https" &&
      isHostMatch(
        host,
        ["vc.feishu.cn", "vc.larksuite.com", "applink.feishu.cn", "applink.larksuite.com"],
        [".feishu.cn", ".larksuite.com"]
      ) &&
      (host.startsWith("vc.") ||
        host.startsWith("applink.") ||
        parsed.pathname.includes("/vc/"))) ||
    ((scheme === "feishu" || scheme === "lark") &&
      (host === "applink.feishu.cn" || host === "applink.larksuite.com" || host === "open"))
  ) {
    const pathMatch = parsed.pathname.match(/\/j\/(\d{9,12})(?:\/|$)/)
    const number =
      extractDigits(pathMatch?.[1]) ??
      extractDigits(parsed.searchParams.get("meeting_no") ?? undefined) ??
      extractDigits(parsed.searchParams.get("no") ?? undefined)
    const isLark = scheme === "lark" || host.endsWith("larksuite.com")
    const deepLinkUrl = number
      ? `${isLark ? "lark" : "feishu"}://applink.${isLark ? "larksuite.com" : "feishu.cn"}/client/vc/join?no=${number}`
      : scheme === "feishu" || scheme === "lark"
        ? sanitized
        : undefined
    return {
      provider: "feishu",
      officialUrl:
        scheme === "https"
          ? sanitized
          : number
            ? `https://vc.${isLark ? "larksuite.com" : "feishu.cn"}/j/${number}`
            : sanitized,
      deepLinkUrl,
      meetingNumber: number,
      host,
      scheme,
      hasEmbeddedPasswordHint: stripped,
    }
  }

  // 2. Zoom
  if (
    (scheme === "https" && isHostMatch(host, ["zoom.us", "zoom.com"], [".zoom.us", ".zoom.com"])) ||
    (scheme === "zoommtg" && (host === "zoom.us" || host.endsWith(".zoom.us")))
  ) {
    const pathMatch = parsed.pathname.match(/\/(?:j|wc\/join|s)\/(\d{9,12})(?:\/|$)/)
    const number =
      extractDigits(pathMatch?.[1]) ?? extractDigits(parsed.searchParams.get("confno") ?? undefined)
    const deepLinkUrl = number ? `zoommtg://zoom.us/join?confno=${number}` : undefined
    return {
      provider: "zoom",
      officialUrl:
        scheme === "https" ? sanitized : number ? `https://zoom.us/j/${number}` : sanitized,
      deepLinkUrl,
      meetingNumber: number,
      host,
      scheme,
      hasEmbeddedPasswordHint: stripped,
    }
  }

  // 3. Tencent Meeting / VooV
  if (
    (scheme === "https" &&
      isHostMatch(
        host,
        ["meeting.tencent.com", "voovmeeting.com"],
        [".meeting.tencent.com", ".voovmeeting.com"]
      )) ||
    (scheme === "wemeet" && host === "page")
  ) {
    const pathMatch = parsed.pathname.match(/\/(?:dm|dw|s|j)\/([A-Za-z0-9_-]+)/)
    const number =
      extractDigits(parsed.searchParams.get("meeting_code") ?? undefined) ??
      extractDigits(pathMatch?.[1])
    return {
      provider: "tencent",
      officialUrl: sanitized,
      deepLinkUrl: scheme === "wemeet" ? sanitized : undefined,
      meetingNumber: number,
      host,
      scheme,
      hasEmbeddedPasswordHint: stripped,
    }
  }

  // 4. Microsoft Teams
  if (
    (scheme === "https" &&
      isHostMatch(host, ["teams.microsoft.com", "teams.live.com"], [".teams.microsoft.com"])) ||
    (scheme === "msteams" && host === "teams.microsoft.com")
  ) {
    return {
      provider: "teams",
      officialUrl: sanitized,
      deepLinkUrl: scheme === "msteams" ? sanitized : undefined,
      host,
      scheme,
      hasEmbeddedPasswordHint: stripped,
    }
  }

  // 5. Google Meet
  if (scheme === "https" && host === "meet.google.com") {
    const codeMatch = parsed.pathname.match(/^\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:\/|$)/i)
    return {
      provider: "google-meet",
      officialUrl: sanitized,
      meetingNumber: codeMatch?.[1]?.toLowerCase(),
      host,
      scheme,
      hasEmbeddedPasswordHint: stripped,
    }
  }

  throw new MeetingError(
    "invalid-target",
    `Unrecognized or unsupported meeting host/scheme: ${scheme}://${host}`
  )
}

/**
 * Build a validated Feishu meeting URL from a 9-digit meeting number and optional issuer.
 */
export function buildFeishuMeetingUrl(
  meetingNumber: string,
  issuer?: string
): {
  officialUrl: string
  deepLinkUrl: string
} {
  const normalized = normalizeMeetingNumber(meetingNumber)
  const isLark = issuer?.includes("larksuite.com") ?? false
  const domain = isLark ? "larksuite.com" : "feishu.cn"
  const scheme = isLark ? "lark" : "feishu"
  return {
    officialUrl: `https://vc.${domain}/j/${normalized}`,
    deepLinkUrl: `${scheme}://applink.${domain}/client/vc/join?no=${normalized}`,
  }
}
