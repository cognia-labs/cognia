"use client"

/**
 * Feed for the Get started slice (ADR-0270 amendment A3), on the device that
 * shows it: the desktop's main window for the tray and the welcome, a phone
 * for its own home and drawer.
 *
 * Each step reads the source its owner reads: the workspace list (the
 * switcher), group-chat conversations (the conversation list), the scheduler's
 * tasks behind its host-target gate (the agenda). The reads are counts and a
 * first match, kept live by Dexie, so finishing a step anywhere updates the
 * module without a refresh. Inert while `enabled` is false.
 */

import { useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { useSchedulerHostTarget } from "@/hooks/scheduler/use-scheduler-host-target"
import { useCanOpenFolder } from "@/hooks/workspace/use-can-open-folder"
import { isSessionExposed } from "@/lib/chat/session-exposure"
import { getDb } from "@/lib/db/schema"
import { buildStartSlice, isUserScheduledTask } from "@/lib/glance/build-start"
import type { GlanceStartSlice } from "@/lib/glance/snapshot"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { primaryRootOf } from "@/lib/workspace/roots"
import { useProjectStore } from "@/stores/project/project-store"

interface StartReads {
  hasGroupChat: boolean
  groupChatStarted: boolean
  hasScheduledTask: boolean
}

const NO_PROJECTS: readonly never[] = []

export function useGlanceStart(enabled: boolean, now: number): GlanceStartSlice | null {
  const canOpenFolder = useCanOpenFolder()
  const { target } = useSchedulerHostTarget()
  const schedulerLocal = target === "local"
  const projects = useProjectStore((s) => (enabled ? s.projects : NO_PROJECTS))
  const hasRootedWorkspace = useMemo(
    () =>
      enabled &&
      projects.some((project) => !project.isArchived && primaryRootOf(project) !== undefined),
    [enabled, projects]
  )

  const reads = useLiveQuery<StartReads | null, null>(
    async () => {
      if (!enabled) return null
      const db = getDb()
      const [groupChats, startedRow, tasks] = await Promise.all([
        db.teams.count(),
        // A group-chat conversation the user can see in the list, with a
        // message in it. Archived ones count: the step was taken.
        db.sessions
          .where("kind")
          .equals("team")
          .filter(
            (session) => session.lastMessageAt != null && isSessionExposed(session, "main-list")
          )
          .first(),
        schedulerLocal ? schedulerDb.getAllTasks() : Promise.resolve([]),
      ])
      return {
        hasGroupChat: groupChats > 0,
        groupChatStarted: startedRow !== undefined,
        // The app's own upkeep and plugins' tasks are there from the first
        // start; only one the user set up takes the step.
        hasScheduledTask: tasks.some(isUserScheduledTask),
      }
    },
    [enabled, schedulerLocal],
    null
  )

  return useMemo(
    () =>
      enabled && reads
        ? buildStartSlice(
            {
              canOpenFolder,
              hasRootedWorkspace,
              hasGroupChat: reads.hasGroupChat,
              groupChatStarted: reads.groupChatStarted,
              schedulerLocal,
              hasScheduledTask: reads.hasScheduledTask,
            },
            now
          )
        : null,
    [enabled, reads, canOpenFolder, hasRootedWorkspace, schedulerLocal, now]
  )
}
