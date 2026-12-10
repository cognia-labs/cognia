"use client"

/**
 * Active-work readiness probe for irreversible desktop updates (HU-05).
 *
 * Inspects live chat turns, running terminal commands, and unsaved skill
 * editor drafts so desktop install/relaunch entry points can warn or wait
 * before terminating the process (especially Windows NSIS passive installs).
 */

import { countPendingChatDraftWrites, flushAllPendingDrafts } from "@/lib/db/chat-drafts"
import { registerDesktopActiveWorkGuard, type DesktopActiveWorkSummary } from "@/lib/tauri/updater"
import { heldRunIds } from "@/lib/workflow/runtime/run-lease"
import { useChatStore } from "@/stores/chat/chat-store"
import { useSkillsStore } from "@/stores/skills/skills-store"
import { useTerminalStore } from "@/stores/terminal/terminal-store"

export type { DesktopActiveWorkSummary }

export function inspectDesktopActiveWork(): DesktopActiveWorkSummary {
  let activeChats = 0
  let runningTerminals = 0
  let unsavedSkillFiles = 0
  let runningWorkflows = 0
  let pendingDraftWrites = 0

  try {
    const sessions = useChatStore.getState?.()?.sessions ?? {}
    for (const session of Object.values(sessions)) {
      if (session?.status === "streaming" || session?.status === "awaiting_approval") {
        activeChats += 1
      }
    }
  } catch {
    // Store unavailable in isolated tests.
  }

  try {
    const terminals = useTerminalStore.getState?.()?.sessions ?? {}
    for (const session of Object.values(terminals)) {
      if (session?.status === "running") {
        runningTerminals += 1
      }
    }
  } catch {
    // Store unavailable in isolated tests.
  }

  try {
    const openFiles = useSkillsStore.getState?.()?.editorWorkspace?.openFiles ?? []
    for (const file of openFiles) {
      if (file.draftContent !== file.savedContent) {
        unsavedSkillFiles += 1
      }
    }
  } catch {
    // Store unavailable in isolated tests.
  }

  try {
    runningWorkflows = heldRunIds().length
  } catch {
    // Workflow runtime unavailable in isolated tests.
  }

  try {
    pendingDraftWrites = countPendingChatDraftWrites()
  } catch {
    // Draft store unavailable in isolated tests.
  }

  return {
    activeChats,
    runningTerminals,
    unsavedSkillFiles,
    runningWorkflows,
    pendingDraftWrites,
    hasActiveWork:
      activeChats > 0 ||
      runningTerminals > 0 ||
      unsavedSkillFiles > 0 ||
      runningWorkflows > 0 ||
      pendingDraftWrites > 0,
  }
}

/** Ensure the low-level Tauri updater enforces the active-work gate. */
export function ensureDesktopReadinessGuard(): void {
  registerDesktopActiveWorkGuard(inspectDesktopActiveWork, () =>
    countPendingChatDraftWrites() > 0 ? flushAllPendingDrafts() : Promise.resolve()
  )
}
