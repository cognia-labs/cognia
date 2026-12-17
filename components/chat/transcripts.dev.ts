"use client"

import { lazy } from "react"

// ChatPane owns the Suspense boundary so the composer stays interactive
// while the selected local or companion history renderer loads.
export const MessageList = lazy(() =>
  import("./message-list").then(({ MessageList }) => ({ default: MessageList }))
)

export const CompanionTranscriptMessages = lazy(() =>
  import("./companion-transcript-messages").then(({ CompanionTranscriptMessages }) => ({
    default: CompanionTranscriptMessages,
  }))
)
