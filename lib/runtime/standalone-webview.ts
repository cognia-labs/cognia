import { isCliHost, isHeadlessHost } from "@/lib/platform/detect"
import { isStandaloneChatMode } from "./standalone-mode"

/**
 * True when turns actually execute inside a standalone browser or mobile
 * webview (no desktop sidecar, CLI host, headless backend, or paired Host).
 *
 * Uses `isStandaloneChatMode()` directly so partial mocks of
 * `@/lib/runtime/standalone-mode` continue driving this predicate.
 */
export function isStandaloneWebviewExecution(): boolean {
  if (isHeadlessHost() || isCliHost()) return false
  return isStandaloneChatMode()
}
