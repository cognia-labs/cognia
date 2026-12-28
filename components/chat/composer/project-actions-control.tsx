"use client"

/**
 * The thread's project actions (ADR-0268) in the composer's More menu: the
 * actions its workspace declares, run against the thread's working copy (its
 * worktree or checkout). `useThreadProjectActions` loads them; the toolbar
 * offers the row only when there is something to run.
 */

import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"
import { ChevronDownIcon, PlayIcon, SquareIcon } from "lucide-react"
import { useStore } from "zustand"
import type { ChatSession } from "@cognia/agent-config-types"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useProjectEnvironments } from "@/hooks/workspace/use-project-environments"
import {
  currentEnvironmentHostKey,
  subscribeEnvironmentHostChange,
} from "@/lib/project-environment/host-route"
import {
  conversationActionTarget,
  listProjectActions,
  projectActionRunId,
  runningProjectActions,
  runProjectActionAndReport,
  type ProjectAction,
  type ProjectActionTarget,
} from "@/lib/terminal/project-actions"
import { environmentChoiceKey } from "@/lib/project-environment/environment-choice"
import { cn } from "@/lib/utils"

export interface ThreadProjectActions {
  actions: ProjectAction[]
  target: ProjectActionTarget | null
}

const NONE: ThreadProjectActions = { actions: [], target: null }

/** The thread's runnable project actions and where they run; empty without either. */
export function useThreadProjectActions(
  session: Pick<ChatSession, "id" | "projectId" | "executionContext"> | null | undefined
): ThreadProjectActions {
  const target = useMemo(() => (session ? conversationActionTarget(session) : null), [session])
  // The session changes with every message, the place it works in does not.
  const place =
    target && [target.projectId, environmentChoiceKey(target.environment), target.cwd].join("\0")
  const [loaded, setLoaded] = useState<{ place: string; actions: ProjectAction[] } | null>(null)
  const { status, environments, defaultEnvironmentId } = useProjectEnvironments(target?.projectId)
  // Runs again when an environment is edited, so the menu follows.
  useEffect(() => {
    if (!target || !place || status !== "ready") return
    let current = true
    const read = async () => ({ environments, defaultEnvironmentId })
    listProjectActions(target, { read }).then(
      (actions) => {
        if (current) setLoaded({ place, actions })
      },
      () => undefined
    )
    return () => {
      current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `place` stands for `target`
  }, [place, status, environments, defaultEnvironmentId])
  if (!target || !loaded || loaded.place !== place) return NONE
  return { actions: loaded.actions, target }
}

export function ProjectActionsControl({
  actions,
  target,
  disabled,
  triggerClassName,
}: {
  actions: readonly ProjectAction[]
  target: ProjectActionTarget
  disabled?: boolean
  triggerClassName?: string
}) {
  const t = useTranslations()
  const runs = useStore(runningProjectActions, (state) => state.runs)
  const hostKey = useSyncExternalStore(
    subscribeEnvironmentHostChange,
    currentEnvironmentHostKey,
    () => "local"
  )
  // A turn under way holds back a new run, never the way to stop one.
  const anyRunning = actions.some((entry) => runs[projectActionRunId(entry, target, hostKey)])
  const run = async (entry: ProjectAction) => {
    try {
      await runProjectActionAndReport(entry, target, t)
    } catch {
      // Reported to the person by `runProjectActionAndReport`.
    }
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          disabled={disabled && !anyRunning}
          aria-label={t("terminal.projectActions.menuLabel")}
          className={cn("gap-1", triggerClassName)}
          data-testid="project-actions-trigger"
        >
          <PlayIcon aria-hidden className="size-3.5" />
          <ChevronDownIcon aria-hidden className="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {actions.map((entry) => {
          const { name } = entry.action
          const running = runs[projectActionRunId(entry, target, hostKey)]
          const Icon = running ? SquareIcon : PlayIcon
          return (
            <DropdownMenuItem
              key={`${entry.environment.id}:${entry.action.id}`}
              disabled={running ? running.signal.aborted : disabled}
              onSelect={() => (running ? running.abort() : void run(entry))}
              data-testid={`project-action-${entry.action.id}`}
            >
              <Icon aria-hidden className="size-3.5" />
              <span className="flex min-w-0 flex-col">
                <span className="truncate">
                  {running ? t("terminal.projectActions.stop", { name }) : name}
                </span>
                <span className="truncate text-[11px] text-muted-foreground">
                  {entry.environment.name}
                </span>
              </span>
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
