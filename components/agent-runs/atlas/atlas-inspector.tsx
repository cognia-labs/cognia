"use client"

/** What is known about the thing that is selected, up to the moment shown. */

import { useState } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { FileTextIcon, LinkIcon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { RunMaterial } from "@/lib/execution/run-collaboration-source"
import {
  happeningsAbout,
  materialsOf,
  usageOf,
  type AtlasTask,
  type AtlasTaskState,
} from "@/lib/execution/atlas/model"
import type { TaskHandoverOutcome } from "@/lib/execution/run-control-dispatch"
import { openExternal } from "@/lib/tauri/opener"
import { AtlasMaterialDialog } from "./atlas-material-dialog"
import { MemberAvatar, TaskStateLabel } from "./atlas-tones"
import { AtlasUsageDetail } from "./atlas-usage"
import type { AtlasSelection, AtlasViewProps, GiveTask } from "./atlas-view"
import { dockStatusLabel } from "./dock-status"

type InspectorProps = Omit<AtlasViewProps, "kept" | "showTokens"> & {
  selection: AtlasSelection
  runId: string
  onClose: () => void
  /** Give a task to another member. Absent when the run is over. */
  onGive?: GiveTask
}

export function AtlasInspector(props: InspectorProps) {
  const t = useTranslations("runAtlas")
  const title = props.selection.kind === "usage" ? t("usage.title") : titleOf(props)
  return (
    <section
      aria-label={t("inspectorLabel", { name: title })}
      className="flex min-h-0 flex-col gap-3 overflow-y-auto p-3 text-sm"
      data-testid="atlas-inspector"
    >
      <header className="flex items-start justify-between gap-2">
        <h4 className="min-w-0 font-medium break-words">{title}</h4>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={t("closeInspector")}
          title={t("closeInspector")}
          onClick={props.onClose}
        >
          <XIcon aria-hidden="true" />
        </Button>
      </header>
      {props.selection.kind === "stage" && <StageDetail {...props} />}
      {props.selection.kind === "task" && <TaskDetail {...props} />}
      {props.selection.kind === "member" && <MemberDetail {...props} />}
      {props.selection.kind === "dock" && <DockDetail {...props} />}
      {props.selection.kind === "usage" && <AtlasUsageDetail {...props} />}
    </section>
  )
}

function titleOf({ atlas, text, selection }: InspectorProps): string {
  switch (selection.kind) {
    case "stage":
      return text.stageOf(selection.id)
    case "task":
      return text.task(selection.id)
    case "member":
      return text.member(selection.id)
    case "dock":
      return atlas.source.docks.find((dock) => dock.id === selection.id)?.name ?? ""
    case "usage":
      return ""
  }
}

function Facts({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
      {rows.map(([name, value]) => (
        <div key={name} className="contents">
          <dt className="text-muted-foreground">{name}</dt>
          <dd className="min-w-0 break-words">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <h5 className="text-xs font-medium text-muted-foreground">{title}</h5>
      {children}
    </div>
  )
}

function TaskRows({
  ids,
  frame,
  text,
  onSelect,
}: Pick<InspectorProps, "frame" | "text" | "onSelect"> & { ids: readonly string[] }) {
  const byId = new Map(frame.tasks.map((task) => [task.id, task]))
  return (
    <ul className="space-y-1">
      {ids.flatMap((id) => {
        const task = byId.get(id)
        if (!task) return []
        return [
          <li key={id}>
            <button
              type="button"
              onClick={() => onSelect({ kind: "task", id })}
              className="flex w-full items-center justify-between gap-2 rounded-md border px-2 py-1.5 text-left text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="min-w-0 truncate">{task.title}</span>
              <TaskStateLabel state={task.state} label={text.taskState(task.state)} />
            </button>
          </li>,
        ]
      })}
    </ul>
  )
}

function History({
  atlas,
  frame,
  text,
  about,
}: Pick<InspectorProps, "atlas" | "frame" | "text"> & {
  about: Parameters<typeof happeningsAbout>[2]
}) {
  const t = useTranslations("runAtlas")
  const items = happeningsAbout(atlas, frame, about)
  if (items.length === 0) return null
  const messages = new Map(frame.messages.map((message) => [message.id, message]))
  return (
    <Section title={t("history")}>
      <ol className="space-y-1.5 text-xs">
        {items.map((item) => {
          const message = item.kind === "message" ? messages.get(item.messageId) : undefined
          return (
            <li key={item.id} className="grid grid-cols-[auto_1fr] gap-2">
              <time
                className="text-muted-foreground tabular-nums"
                dateTime={new Date(item.at).toISOString()}
              >
                {text.clock(item.at)}
              </time>
              <span className="min-w-0 break-words">
                {text.happening(item)}
                {message && (
                  <span className="block text-muted-foreground">
                    {message.withheld ? t("messageWithheld") : message.text}
                    {message.outcome && (
                      <span className="block">
                        {t(`delivery.${DELIVERY[message.outcome] ?? "unknown"}`)}
                      </span>
                    )}
                  </span>
                )}
              </span>
            </li>
          )
        })}
      </ol>
    </Section>
  )
}

const DELIVERY: Record<string, "delivered" | "queued" | "partial" | "nobody" | "blocked"> = {
  delivered: "delivered",
  queued: "queued",
  partial: "partial",
  no_active_target: "nobody",
  pii_blocked: "blocked",
}

function StageDetail(props: InspectorProps) {
  const t = useTranslations("runAtlas")
  const { frame, text, selection } = props
  const stage = frame.stages.find((item) => item.id === selection.id)
  if (!stage) return null
  return (
    <>
      <Facts
        rows={[
          [
            t("columns.state"),
            stage.total === 0 ? (
              t("stageNotYet")
            ) : (
              <TaskStateLabel state={stage.state} label={text.taskState(stage.state)} />
            ),
          ],
          [t("progress"), t("stageProgress", { done: stage.done, total: stage.total })],
          [t("columns.tokens"), text.tokens(stage)],
        ]}
      />
      <Section title={t("tasks")}>
        <TaskRows {...props} ids={stage.taskIds} />
      </Section>
    </>
  )
}

function TaskDetail(props: InspectorProps) {
  const t = useTranslations("runAtlas")
  const [opened, setOpened] = useState<RunMaterial>()
  const { atlas, frame, text, selection, onSelect, runId } = props
  const task = frame.tasks.find((item) => item.id === selection.id)
  if (!task) return <p className="text-xs text-muted-foreground">{t("taskNotThen")}</p>
  const spans = frame.spans.filter((span) => span.taskId === task.id)
  const attempt = frame.live
    ? atlas.source.attempts.find((item) => item.id === spans.at(-1)?.attemptId)
    : undefined
  const materials = materialsOf(atlas.source, task.id, frame.live ? Infinity : frame.at)
  return (
    <>
      <Facts
        rows={[
          [
            t("columns.state"),
            <TaskStateLabel
              key="state"
              state={task.state}
              label={text.taskState(task.state)}
              className="flex-wrap"
            />,
          ],
          [
            t("columns.owner"),
            task.ownerId ? (
              <button
                key="owner"
                type="button"
                onClick={() => onSelect({ kind: "member", id: task.ownerId! })}
                className="text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                {text.member(task.ownerId)}
              </button>
            ) : (
              t("nobody")
            ),
          ],
          ...(task.offeredTo
            ? ([[t("offeredTo"), text.member(task.offeredTo)]] as [string, string][])
            : []),
          [t("columns.stage"), text.stageOf(task.stageId)],
          [t("columns.tokens"), text.tokens(task)],
          ...(attempt?.runtime ? ([[t("runtime"), attempt.runtime]] as [string, string][]) : []),
        ]}
      />
      {props.onGive && frame.live && NOT_STARTED.has(task.state) && (
        <GiveTo key={task.id} {...props} task={task} onGive={props.onGive} />
      )}
      {task.waitingFor.length > 0 && (
        <Section title={t("columns.waiting")}>
          <TaskRows {...props} ids={task.waitingFor} />
        </Section>
      )}
      {spans.length > 0 && (
        <Section title={t("attempts")}>
          <ol className="space-y-1 text-xs">
            {spans.map((span) => (
              <li key={span.id} className="rounded-md border px-2 py-1.5">
                <span className="break-words">
                  {t(`attempt.${span.outcome ?? (span.startedAt ? "running" : "queued")}`, {
                    member: text.member(span.memberId),
                    from: text.clock(span.startedAt ?? span.queuedAt),
                    to: text.clock(span.endedAt ?? frame.at),
                  })}
                </span>
                {span.endedAt !== undefined && (
                  <span className="block text-muted-foreground tabular-nums">
                    {text.tokens(usageOf([span]))}
                  </span>
                )}
                {span.error && (
                  <span className="block break-words text-destructive">{span.error}</span>
                )}
              </li>
            ))}
          </ol>
        </Section>
      )}
      {materials.length > 0 && (
        <Section title={t("materials")}>
          <ul className="space-y-1">
            {materials.map((material) => (
              <li key={material.id}>
                <MaterialRow material={material} onOpen={() => setOpened(material)} />
              </li>
            ))}
          </ul>
        </Section>
      )}
      <History {...props} about={{ taskId: task.id }} />
      {opened && (
        <AtlasMaterialDialog runId={runId} material={opened} onClose={() => setOpened(undefined)} />
      )}
    </>
  )
}

/** Nobody works on it yet, so it can still change hands. */
const NOT_STARTED: ReadonlySet<AtlasTaskState> = new Set(["ready", "claimed", "blocked"])

/** Who else could do it. A choice is sent at once; the board's answer moves the task. */
function GiveTo({
  atlas,
  task,
  onGive,
}: Pick<InspectorProps, "atlas"> & { task: AtlasTask; onGive: GiveTask }) {
  const t = useTranslations("runAtlas.give")
  const [sending, setSending] = useState(false)
  const [refusal, setRefusal] = useState<Exclude<TaskHandoverOutcome, { ok: true }>>()
  const others = atlas.members.filter(
    (member) => member.role === "teammate" && member.id !== task.ownerId
  )
  if (others.length === 0) return null
  const give = async (memberId: string) => {
    setSending(true)
    setRefusal(undefined)
    const outcome = await onGive(task.id, memberId)
    setSending(false)
    if (!outcome.ok) setRefusal(outcome)
  }
  return (
    <div className="space-y-1.5">
      <Select value="" disabled={sending} onValueChange={(memberId) => void give(memberId)}>
        <SelectTrigger size="sm" className="w-full text-xs" aria-label={t("label")}>
          <SelectValue placeholder={t(sending ? "sending" : "label")} />
        </SelectTrigger>
        <SelectContent>
          {others.map((member) => (
            <SelectItem key={member.id} value={member.id}>
              {member.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {refusal && (
        <p role="status" className="text-xs text-warning-ink">
          {t(`refused.${refusal.reason}`)}
          {refusal.consentCode && (
            <span className="block">
              {t("consentCode")} <code>{refusal.consentCode}</code>
            </span>
          )}
        </p>
      )}
    </div>
  )
}

function MaterialRow({ material, onOpen }: { material: RunMaterial; onOpen: () => void }) {
  const t = useTranslations("runAtlas")
  const { url } = material
  const Icon = url ? LinkIcon : FileTextIcon
  const label = (
    <>
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate">
        {t(`materialKind.${material.kind}`)} · {material.title}
      </span>
      {material.status && (
        <span className="shrink-0 text-muted-foreground">
          {t(`materialStatus.${material.status}`)}
        </span>
      )}
    </>
  )
  const look = "flex w-full items-center gap-1.5 rounded-md border px-2 py-1.5 text-left text-xs"
  return url || material.hasContent ? (
    <button
      type="button"
      onClick={url ? () => void openExternal(url) : onOpen}
      className={`${look} outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring`}
    >
      {label}
    </button>
  ) : (
    <span className={look}>{label}</span>
  )
}

function MemberDetail(props: InspectorProps) {
  const t = useTranslations("runAtlas")
  const { atlas, frame, text, selection } = props
  const index = atlas.members.findIndex((member) => member.id === selection.id)
  const member = frame.members[index]
  if (!member) return null
  const own = frame.tasks.filter((task) => task.ownerId === member.id).map((task) => task.id)
  return (
    <>
      <div className="flex items-center gap-2 text-xs">
        <MemberAvatar name={member.name} index={index} state={member.state} size={28} />
        <span>
          {t(`memberState.${member.state}`)}
          <span className="block text-muted-foreground">
            {t(member.role === "lead" ? "roleLead" : "roleTeammate")}
          </span>
        </span>
      </div>
      <Facts
        rows={[
          [t("columns.tokens"), text.tokens(member)],
          [t("tasksDone"), member.done],
        ]}
      />
      {own.length > 0 && (
        <Section title={t("tasks")}>
          <TaskRows {...props} ids={own} />
        </Section>
      )}
      <History {...props} about={{ memberId: member.id }} />
    </>
  )
}

function DockDetail({ atlas, text, selection }: InspectorProps) {
  const t = useTranslations("runAtlas")
  const dock = atlas.source.docks.find((item) => item.id === selection.id)
  if (!dock) return null
  return (
    <>
      <p className="text-xs text-muted-foreground">
        {t(`dockLink.${dock.side}_${dock.link}`, { name: dock.name })}
      </p>
      <Facts
        rows={[
          ...(dock.subject ? ([[t("dockSubject"), dock.subject]] as [string, string][]) : []),
          [t("columns.state"), dockStatusLabel(t, dock)],
          [t("dockAt"), text.clock(dock.at)],
          ...(dock.settledAt !== undefined
            ? ([[t("dockSettledAt"), text.clock(dock.settledAt)]] as [string, string][])
            : []),
        ]}
      />
      {dock.runId ? (
        <Button asChild size="sm" variant="outline" className="w-fit">
          <Link href={`/agent-runs?run=${encodeURIComponent(dock.runId)}`}>{t("openRun")}</Link>
        </Button>
      ) : null}
    </>
  )
}
