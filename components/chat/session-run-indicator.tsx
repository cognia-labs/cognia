"use client"

/**
 * A conversation's live turn state as one small ring on its list row.
 *
 * Shared by the desktop sidebar row and the mobile drawer row, so both lists
 * say "replying", "waiting for your approval" and "the last turn failed" the
 * same way. Idle draws nothing.
 *
 * The ring is a named image (`role="img"`), not a live region: a list can
 * hold many running rows, and a `status` region per row would make a screen
 * reader announce every one of them on each list render. The name is read as
 * part of the row's button, which is where the reader meets it.
 */

import { useTranslations } from "next-intl"

import { RunRing, type RunRingState } from "@/components/chat/run-ring"
import type { ChatStatus } from "@/stores/chat/chat-store"

export interface SessionRunIndicatorProps {
  status: ChatStatus
  /** Test id stem; the state is appended (`<stem>-streaming`, `-awaiting`, `-error`). */
  testIdPrefix: string
  className?: string
}

/** Each live status: its ring, its name and its test id suffix. Idle has none. */
const LIVE_STATUS: Partial<
  Record<
    ChatStatus,
    { ring: RunRingState; labelKey: "streaming" | "awaitingApproval" | "error"; testId: string }
  >
> = {
  streaming: { ring: "running", labelKey: "streaming", testId: "streaming" },
  awaiting_approval: { ring: "waiting", labelKey: "awaitingApproval", testId: "awaiting" },
  error: { ring: "failed", labelKey: "error", testId: "error" },
}

export function SessionRunIndicator({ status, testIdPrefix, className }: SessionRunIndicatorProps) {
  const t = useTranslations("chat.sessionRun")
  const live = LIVE_STATUS[status]
  if (!live) return null
  return (
    <RunRing
      state={live.ring}
      label={t(live.labelKey)}
      className={className}
      data-testid={`${testIdPrefix}-${live.testId}`}
    />
  )
}
