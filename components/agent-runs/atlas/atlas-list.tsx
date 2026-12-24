"use client"

/** The same run as rows: everything the drawn views say, for reading and for small screens. */

import { useTranslations } from "next-intl"

import type { AtlasTask } from "@/lib/execution/atlas/model"
import { cn } from "@/lib/utils"
import { MemberAvatar, TaskStateLabel } from "./atlas-tones"
import { isSelected, type AtlasViewProps } from "./atlas-view"

export default function AtlasList({
  atlas,
  frame,
  text,
  selection,
  onSelect,
  kept,
  narrow,
}: AtlasViewProps & { narrow: boolean }) {
  const t = useTranslations("runAtlas")
  const roster = new Map(atlas.members.map((member, index) => [member.id, { member, index }]))
  const tasks = kept ? frame.tasks.filter((task) => kept.has(task.id)) : frame.tasks

  if (tasks.length === 0)
    return (
      <p className="p-6 text-center text-sm text-muted-foreground">
        {t(kept ? "nothingFound" : "noTasks")}
      </p>
    )

  const owner = (task: AtlasTask) => {
    const found = task.ownerId ? roster.get(task.ownerId) : undefined
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        {found && <MemberAvatar name={found.member.name} index={found.index} size={20} />}
        <span className={cn("truncate", !task.ownerId && "text-muted-foreground")}>
          {task.ownerId ? text.member(task.ownerId) : t("nobody")}
        </span>
      </span>
    )
  }
  const waiting = (task: AtlasTask) => task.waitingFor.map((id) => text.task(id)).join(", ")

  if (narrow)
    return (
      <ul className="divide-y" data-testid="atlas-list">
        {tasks.map((task) => (
          <li key={task.id}>
            <button
              type="button"
              onClick={() => onSelect({ kind: "task", id: task.id })}
              aria-pressed={isSelected(selection, "task", task.id)}
              className="flex w-full flex-col gap-1 px-3 py-2.5 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:bg-accent"
            >
              <span className="font-medium break-words">{task.title}</span>
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <TaskStateLabel state={task.state} label={text.taskState(task.state)} />
                {owner(task)}
                <span className="text-muted-foreground">{text.stageOf(task.stageId)}</span>
                <span className="text-muted-foreground tabular-nums">{text.tokens(task)}</span>
              </span>
              {task.waitingFor.length > 0 && (
                <span className="text-xs break-words text-muted-foreground">
                  {t("waitingFor", { tasks: waiting(task) })}
                </span>
              )}
            </button>
          </li>
        ))}
      </ul>
    )

  return (
    <table className="w-full table-fixed text-left text-xs" data-testid="atlas-list">
      <thead className="sticky top-0 z-10 bg-card text-muted-foreground shadow-[inset_0_-1px] shadow-border">
        <tr>
          {(
            [
              ["task", "w-[28%]"],
              ["stage", "w-[12%]"],
              ["owner", "w-[15%]"],
              ["state", "w-[18%]"],
              ["waiting", "w-[17%]"],
              ["tokens", "w-[10%] text-right"],
            ] as const
          ).map(([column, width]) => (
            <th key={column} scope="col" className={cn("px-3 py-2 font-medium", width)}>
              {t(`columns.${column}`)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {tasks.map((task) => {
          const selected = isSelected(selection, "task", task.id)
          return (
            <tr
              key={task.id}
              onClick={() => onSelect({ kind: "task", id: task.id })}
              className={cn("cursor-pointer border-b hover:bg-accent/50", selected && "bg-accent")}
            >
              <td className="px-3 py-1.5">
                <button
                  type="button"
                  aria-pressed={selected}
                  className="line-clamp-2 text-left font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {task.title}
                </button>
              </td>
              <td className="truncate px-3 py-1.5" title={text.stageOf(task.stageId)}>
                {text.stageOf(task.stageId)}
              </td>
              <td className="px-3 py-1.5">{owner(task)}</td>
              <td className="px-3 py-1.5">
                <TaskStateLabel
                  state={task.state}
                  label={text.taskState(task.state)}
                  className="[&>span]:whitespace-normal"
                />
              </td>
              <td className="truncate px-3 py-1.5 text-muted-foreground" title={waiting(task)}>
                {waiting(task)}
              </td>
              <td className="px-3 py-1.5 text-right tabular-nums" title={text.tokens(task)}>
                {text.tokenCount(task)}
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
