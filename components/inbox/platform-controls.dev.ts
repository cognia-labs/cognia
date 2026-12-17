"use client"

import dynamic from "next/dynamic"

// The parent still owns visibility, unread markers and read receipts.
// A loading callback gives each optional control its own Suspense boundary.
// Keep the conversation and sidebar visible until that control is ready.
export const ConversationHeader = dynamic(
  () => import("./conversation-header").then((module) => module.ConversationHeader),
  { loading: () => null }
)
export const HistoryLoadEarlier = dynamic(
  () => import("./history-load-earlier").then((module) => module.HistoryLoadEarlier),
  { loading: () => null }
)
export const InboxNoticeArea = dynamic(
  () => import("./notices/notice-area").then((module) => module.InboxNoticeArea),
  { loading: () => null }
)
