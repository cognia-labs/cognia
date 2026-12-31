"use client"

// The person moved the mouse or pressed Escape twice while an agent worked in a
// window of the desktop (ADR-0290 §7). The host has already taken its hands off,
// and `lib/agent-tasks/takeover.ts` pauses the task. This says so, on a call or
// not, and tells the host when the person moves the mouse to answer a chat.

import { useEffect } from "react"
import { toast } from "sonner"
import { useTranslations } from "next-intl"

import { onTakeover } from "@/lib/agent-tasks/takeover"
import { tellPersonAsked } from "@/lib/automation/ask-person"
import { isTauri } from "@/lib/tauri"
import { useChatStore } from "@/stores/chat"

/** Tell the host of every chat that waits for an approval, for as long as it does. */
function followChatApprovals(): () => void {
  const told = new Map<string, ReturnType<typeof tellPersonAsked>>()
  const end = (chatId: string) => {
    void told.get(chatId)?.then((over) => over())
    told.delete(chatId)
  }
  const follow = ({ sessions }: Pick<ReturnType<typeof useChatStore.getState>, "sessions">) => {
    const asks = (chatId: string) => sessions[chatId]?.status === "awaiting_approval"
    for (const chatId of Object.keys(sessions)) {
      if (asks(chatId) && !told.has(chatId)) {
        told.set(chatId, tellPersonAsked(chatId, crypto.randomUUID()))
      }
    }
    for (const chatId of [...told.keys()]) if (!asks(chatId)) end(chatId)
  }
  follow(useChatStore.getState())
  const leave = useChatStore.subscribe(follow)
  return () => {
    leave()
    for (const chatId of [...told.keys()]) end(chatId)
  }
}

export function DesktopTakeoverInitializer() {
  const t = useTranslations("automation.takeover")
  useEffect(() => {
    if (!isTauri()) return
    return onTakeover(({ task, now }) => {
      const title = task?.title ?? ""
      if (now === "paused") toast.info(t("paused", { title }), { description: t("pausedHelp") })
      else if (now === "stopping") {
        toast.info(t("stopping", { title }), { description: t("stoppingHelp") })
      } else if (now === "not-paused") {
        toast.error(t("notPaused"), { description: t("notPausedHelp") })
      } else if (!now) toast.info(t("byHand"), { description: t("byHandHelp") })
    })
  }, [t])
  useEffect(() => (isTauri() ? followChatApprovals() : undefined), [])
  return null
}
