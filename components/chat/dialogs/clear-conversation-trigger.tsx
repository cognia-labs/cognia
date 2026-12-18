"use client"

// Drop-in "clear conversation" trigger for the chat header. Pairs with
// SingleExportTrigger so export + clear live on one header row instead of a
// duplicated toolbar strip above the message list. Renders nothing when there
// is no active session or no messages to clear, matching the old toolbar's
// `messages.length > 0` gate.

import { useCallback, useState } from "react"
import { useTranslations } from "next-intl"
import { Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { TooltipIconButton } from "@/components/chat/ui/tooltip-icon-button"
import { captureDatabaseScope, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { getActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
import { cn } from "@/lib/utils"
import { useChatStore } from "@/stores/chat"
import { useClearMessages } from "@/lib/data-hooks/context"
import { loggers } from "@cognia/logging"

export interface ClearConversationTarget {
  sessionId: string
  runtimeTargetId: string | null
  localAccountId: string | null
  dbScope: DatabaseScopeSnapshot | null
}

function readCurrentRuntimeContext(): {
  localAccountId: string | null
  runtimeTargetId: string | null
} {
  try {
    const ctx =
      typeof getActiveRuntimeTargetContext === "function" ? getActiveRuntimeTargetContext() : null
    return {
      localAccountId: ctx?.accountId ?? null,
      runtimeTargetId: ctx?.targetId ?? null,
    }
  } catch {
    return { localAccountId: null, runtimeTargetId: null }
  }
}

function tryCaptureDbScope(): DatabaseScopeSnapshot | null {
  try {
    return typeof captureDatabaseScope === "function" ? captureDatabaseScope() : null
  } catch {
    return null
  }
}

/** Freeze the target conversation + account/host/DB scope when opening confirmation. */
export function captureClearConversationTarget(sessionId: string): ClearConversationTarget {
  const { localAccountId, runtimeTargetId } = readCurrentRuntimeContext()
  return {
    sessionId,
    localAccountId,
    runtimeTargetId,
    dbScope: tryCaptureDbScope(),
  }
}

function isTargetScopeStillActive(target: ClearConversationTarget): boolean {
  if (target.dbScope && !target.dbScope.isActive()) return false
  const current = readCurrentRuntimeContext()
  if (current.localAccountId !== target.localAccountId) return false
  if (current.runtimeTargetId !== target.runtimeTargetId) return false
  return true
}

/**
 * Clear persisted messages for `target.sessionId` only if the frozen account /
 * runtime / database scope is still active, then clear ONLY that session's
 * in-memory slice (never clobbering another session navigated to in the meantime).
 */
export async function executeClearConversation(
  target: ClearConversationTarget,
  clearMessagesFn: (sessionId: string) => Promise<void>,
  options: { verifySessionExists?: boolean } = {}
): Promise<"cleared" | "scope-changed" | "missing-session"> {
  if (!isTargetScopeStillActive(target)) return "scope-changed"
  if (options.verifySessionExists) {
    const { getSession } = await import("@/lib/db/sessions")
    const existing = await getSession(target.sessionId)
    if (!isTargetScopeStillActive(target)) return "scope-changed"
    if (!existing) return "missing-session"
  }
  await clearMessagesFn(target.sessionId)
  if (!isTargetScopeStillActive(target)) return "scope-changed"
  const chatStore = useChatStore.getState()
  if (typeof chatStore.replaceMessagesForSession === "function") {
    chatStore.replaceMessagesForSession(target.sessionId, [])
  } else if (chatStore.activeSessionId === target.sessionId) {
    chatStore.replaceMessages([])
  }
  return "cleared"
}

export interface ClearConversationDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  target: ClearConversationTarget | null
  /** Override the persistence function (defaults to `useClearMessages()`). */
  clearMessagesFn?: (sessionId: string) => Promise<void>
  /** When true, confirms the target session row still exists before clearing. */
  verifySessionExists?: boolean
  onCleared?: (sessionId: string) => void
}

async function defaultClearPersistedMessages(sessionId: string): Promise<void> {
  const { clearMessages } = await import("@/lib/db/messages")
  await clearMessages(sessionId)
}

/** Shared destructive-action confirmation dialog used by both chat header and global search (C02). */
export function ClearConversationDialog({
  open,
  onOpenChange,
  target,
  clearMessagesFn = defaultClearPersistedMessages,
  verifySessionExists = false,
  onCleared,
}: ClearConversationDialogProps) {
  const t = useTranslations("chat.list")
  const [clearing, setClearing] = useState(false)

  const handleConfirm = useCallback(async () => {
    if (!target || clearing) return
    setClearing(true)
    try {
      const outcome = await executeClearConversation(target, clearMessagesFn, {
        verifySessionExists,
      })
      if (outcome === "cleared") {
        toast.success(t("cleared"))
        onCleared?.(target.sessionId)
      }
    } catch (err) {
      loggers.chat.error("clear messages failed", err, { sessionId: target.sessionId })
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setClearing(false)
      onOpenChange(false)
    }
  }, [target, clearing, clearMessagesFn, verifySessionExists, t, onCleared, onOpenChange])

  return (
    <AlertDialog open={open} onOpenChange={(next) => !clearing && onOpenChange(next)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("clearTitle")}</AlertDialogTitle>
          <AlertDialogDescription>{t("clearDescription")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={clearing}>{t("clearCancel")}</AlertDialogCancel>
          <AlertDialogAction
            disabled={clearing}
            onClick={(event) => {
              event.preventDefault()
              void handleConfirm()
            }}
          >
            {t("clearAction")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

interface Props {
  /** Compact icon button (header) vs labeled button (settings sheet). */
  variant?: "icon" | "labeled"
  /** Extra classes for the trigger button (e.g. to stretch it in a grid). */
  className?: string
}

export function ClearConversationTrigger({ variant = "icon", className }: Props = {}) {
  const t = useTranslations("chat.list")
  const sessionId = useChatStore((s) => s.activeSessionId)
  const messageCount = useChatStore((s) => s.messages.length)
  const clearMessages = useClearMessages()
  const [pendingTarget, setPendingTarget] = useState<ClearConversationTarget | null>(null)

  const handleOpen = useCallback(() => {
    if (!sessionId) return
    setPendingTarget(captureClearConversationTarget(sessionId))
  }, [sessionId])

  if (!sessionId || messageCount === 0) return null

  return (
    <>
      {variant === "labeled" ? (
        <Button
          variant="outline"
          size="sm"
          onClick={handleOpen}
          className={cn("text-destructive hover:text-destructive", className)}
        >
          <Trash2Icon className="size-4" />
          {t("clear")}
        </Button>
      ) : (
        <TooltipIconButton
          variant="ghost"
          size="icon"
          aria-label={t("clear")}
          tooltip={t("clear")}
          onClick={handleOpen}
          className={cn("text-destructive hover:text-destructive", className)}
        >
          <Trash2Icon className="size-4" />
        </TooltipIconButton>
      )}
      <ClearConversationDialog
        open={pendingTarget !== null}
        onOpenChange={(next) => {
          if (!next) setPendingTarget(null)
        }}
        target={pendingTarget}
        clearMessagesFn={clearMessages}
      />
    </>
  )
}
