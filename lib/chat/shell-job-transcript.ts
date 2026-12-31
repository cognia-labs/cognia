/**
 * Transcript writes for a `!` job (`lib/shell-intelligence/shell-job-run.ts`):
 * its card, then the result or the "moved to the background" note that
 * replaces it. Every write is an upsert, because the run rewrites the card
 * message in place and a re-attaching client may write the same row again. A
 * `!` line sends no turn that would otherwise persist it.
 */

import type { ShellJobTranscript } from "@/lib/shell-intelligence/shell-job-run"
import { upsertConversationMessage } from "./upsert-message"

export const upsertShellJobMessage = upsertConversationMessage

export const shellJobTranscript: ShellJobTranscript = { upsert: upsertShellJobMessage }
