// The quick menu's task list (pet audit F35): what is going on across the app,
// most pressing first — a run waiting on the person, a failed turn, a finished
// conversation with unread replies, a turn in flight. The main window builds
// it (`lib/pet/tasks/`) and the bridge mirrors it here; each row opens its own
// conversation, run, team or agent session in the main window.

"use client"

import type { ComponentType } from "react"
import { useTranslations } from "next-intl"
import {
  CircleCheckIcon,
  CircleXIcon,
  HandIcon,
  ListTodoIcon,
  LoaderCircleIcon,
} from "lucide-react"
import { cn } from "@/lib/utils"
import type { PetTaskList, PetTaskState, PetTaskTarget } from "@/lib/pet/tasks/task-list"

const STATE_ICON: Record<PetTaskState, ComponentType<{ className?: string }>> = {
  waiting: HandIcon,
  failed: CircleXIcon,
  done: CircleCheckIcon,
  running: LoaderCircleIcon,
}

const STATE_TONE: Record<PetTaskState, string> = {
  waiting: "text-amber-600 dark:text-amber-400",
  failed: "text-destructive",
  done: "text-emerald-600 dark:text-emerald-400",
  running: "text-muted-foreground motion-safe:animate-spin",
}

export interface PetTaskListViewProps {
  /** Null when no main window publishes a list: nothing is drawn. */
  list: PetTaskList | null
  onOpen: (target: PetTaskTarget) => void
  className?: string
}

export function PetTaskListView({ list, onOpen, className }: PetTaskListViewProps) {
  const t = useTranslations("pet.tasks")
  if (!list) return null
  const more = list.total - list.rows.length

  return (
    <section
      data-testid="pet-task-list"
      aria-label={t("label")}
      className={cn("flex w-[min(18rem,calc(100vw-3rem))] max-w-full flex-col gap-1", className)}
    >
      <div className="flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
        <ListTodoIcon className="size-3.5" aria-hidden />
        <span>{t("label")}</span>
        {list.total > 0 ? (
          <span className="ml-auto tabular-nums" aria-hidden>
            {list.total}
          </span>
        ) : null}
      </div>
      {list.rows.length === 0 ? (
        <p className="px-1 text-xs text-muted-foreground">{t("empty")}</p>
      ) : (
        <ul className="flex flex-col">
          {list.rows.map((row) => {
            const Icon = STATE_ICON[row.state]
            const state = t(`state.${row.state}`)
            return (
              <li key={row.id}>
                <button
                  type="button"
                  data-task-state={row.state}
                  className="flex w-full min-w-0 items-center gap-2 rounded-md px-1 py-1 text-left text-xs hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                  aria-label={t("open", { title: row.title, state })}
                  onClick={() => onOpen(row.target)}
                >
                  <Icon className={cn("size-3.5 shrink-0", STATE_TONE[row.state])} aria-hidden />
                  <span className="min-w-0 flex-1 truncate">
                    {row.title}
                    {row.detail ? (
                      <span className="text-muted-foreground"> · {row.detail}</span>
                    ) : null}
                  </span>
                  <span className="shrink-0 text-muted-foreground">{state}</span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {more > 0 ? (
        <p className="px-1 text-xs text-muted-foreground">{t("more", { count: more })}</p>
      ) : null}
    </section>
  )
}
