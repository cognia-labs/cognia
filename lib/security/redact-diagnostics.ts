/**
 * Privacy-by-default diagnostics redaction (S9).
 *
 * `@cognia/redact`'s `redactText` scrubs credentials, emails, and PII tokens,
 * but deliberately leaves hostnames, OS usernames, and home-directory paths
 * intact (those were previously only scrubbed in Rust `crash_privacy.rs`).
 *
 * This module brings `crash_privacy.rs`'s hostname + home-directory + username
 * scrubbing rules to every frontend clipboard copy, support report, and
 * diagnostics bundle — layered ON TOP OF `@cognia/redact`.
 */

import { redactText } from "@cognia/redact"

export const REDACTED_HOST = "[REDACTED_HOST]"
export const REDACTED_USER = "[REDACTED_USER]"
export const REDACTED_MAC = "[REDACTED_MAC]"

export interface RedactDiagnosticsContext {
  hostname?: string | null
  username?: string | null
  homeDir?: string | null
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Mask a public or private IPv4/IPv6 address while keeping subnet/ISP utility. */
export function redactIpAddress(ip: string): string {
  const trimmed = ip.trim()
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(trimmed)) {
    const [a, b] = trimmed.split(".")
    const second = Number(b)
    const isPrivate =
      a === "10" || (a === "192" && b === "168") || (a === "172" && second >= 16 && second <= 31)
    if (isPrivate) {
      return `${a}.${b}.x.x`
    }
    return `${a}.${b}.xxx.xxx`
  }
  if (trimmed.includes(":")) {
    const first = trimmed.split(":").slice(0, 2).join(":")
    return `${first}::xxxx`
  }
  return trimmed
}

/** Replace macOS/Linux/Windows home-directory paths with `~` or redacted user segment. */
export function redactHomePaths(input: string, homeDir?: string | null): string {
  let out = input
  if (homeDir && homeDir.trim().length > 1) {
    const cleanHome = homeDir.trim().replace(/[\\/]+$/, "")
    out = out.replaceAll(cleanHome, "~")
  }
  // Unix: /Users/<name> or /home/<name> (including file:///Users/<name> and usernames with spaces before `/`)
  out = out.replace(/(^|[\s"'(=:,]|file:\/\/)(?:\/Users|\/home)\/[^/\r\n"'(),:;]+(?=\/)/g, "$1~")
  out = out.replace(/(^|[\s"'(=:,]|file:\/\/)(?:\/Users|\/home)\/[^/\s"'(),:;]+/g, "$1~")
  // Windows: C:\Users\<name> or C:/Users/<name>
  out = out.replace(
    /([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\r\n"'(),:;]+(?=[\\/])/gi,
    `$1${REDACTED_USER}`
  )
  out = out.replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s"'(),:;]+/gi, `$1${REDACTED_USER}`)
  return out
}

/** Replace full and short hostname forms (matching `crash_privacy.rs` ≥3 char guard). */
export function redactHostnameOccurrences(input: string, hostname?: string | null): string {
  if (!hostname) return input
  const clean = hostname.trim()
  if (clean.length < 3) return input
  const forms = new Set<string>([clean])
  const dot = clean.indexOf(".")
  if (dot >= 3) forms.add(clean.slice(0, dot))

  let out = input
  const sentinelLower = REDACTED_HOST.toLowerCase()
  for (const form of Array.from(forms).sort((a, b) => b.length - a.length)) {
    if (sentinelLower.includes(form.toLowerCase())) continue
    const rx = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(form)}(?![A-Za-z0-9_-])`, "gi")
    out = out.replace(rx, REDACTED_HOST)
  }
  return out
}

/** Replace MAC addresses (`aa:bb:cc:dd:ee:ff` / `aa-bb-cc-dd-ee-ff`). */
export function redactMacAddresses(input: string): string {
  return input.replace(/\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi, REDACTED_MAC)
}

/**
 * Scrub a diagnostics string for safe sharing (clipboard, GitHub issues,
 * support reports, or LLM tool output).
 */
export function redactDiagnosticsText(
  input: string,
  context: RedactDiagnosticsContext = {}
): string {
  let out = redactHomePaths(input, context.homeDir)
  out = redactHostnameOccurrences(out, context.hostname)
  if (context.username && context.username.trim().length >= 3) {
    const rx = new RegExp(
      `(?<![A-Za-z0-9_-])${escapeRegExp(context.username.trim())}(?![A-Za-z0-9_-])`,
      "gi"
    )
    out = out.replace(rx, REDACTED_USER)
  }
  out = redactMacAddresses(out)
  return redactText(out).redacted
}
