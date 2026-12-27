"use client"

/**
 * Assignee picker — the one control that produces an `IssueActor`.
 *
 * Options are the local human ("Me"), every `Character` (→ `agent` actor,
 * which is exactly the id `createAgentTask` needs), and every `AgentTeam`
 * (→ `team` actor). External agents are deliberately NOT offered: the run
 * adapters cannot dispatch to them, and an assignee that cannot be run is a
 * dead affordance (`types/issues/index.ts`, `IssueActor`).
 *
 * On a shared board the picker also offers the workspace's current members
 * (`human:<usr_…>`, ADR-0149 §10), read from the server roster: a local issue
 * never sees them, since nobody else can see a local issue.
 *
 * The value is the `actorKey` string (`human:self`, `agent:<id>`, `team:<id>`)
 * so it round-trips through a `Select` without a second encoding, and the
 * chosen actor carries a `label` snapshot so the board renders it without a
 * join (matching how `Issue.assignee.label` is documented).
 */

import { useMemo } from "react"
import { useTranslations } from "next-intl"

import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useClientLiveQuery } from "@/hooks/data"
import { listCharacters } from "@/lib/db/characters"
import { actorKey, actorKeyName } from "@/lib/issues/board-model"
import { collabActorRefusal, collabAssigneeKey } from "@/lib/issues/collab-actor"
import { SELF_ACTOR_KEY } from "@/lib/issues/run/running"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import { useProjectStore } from "@/stores/project/project-store"
import type { IssueActor } from "@cognia/plugin-contract/types/issues/index"

/** `Select` cannot hold an empty string, so "unassigned" gets a sentinel. */
export const UNASSIGNED_VALUE = "none"

export interface AssigneeOption {
  key: string
  actor: IssueActor
  group: "human" | "member" | "agent" | "team"
}

/**
 * Build the picker's option list from Characters and AgentTeams. "Me" is
 * written with no label: a label without an id is how an import names somebody
 * else, and the reader's own language names the local human.
 */
export function buildAssigneeOptions(
  characters: ReadonlyArray<{ id: string; name: string }>,
  teams: ReadonlyArray<{ id: string; name: string }>
): AssigneeOption[] {
  const options: AssigneeOption[] = [
    { key: SELF_ACTOR_KEY, actor: { kind: "human" }, group: "human" },
  ]
  for (const character of characters) {
    const actor: IssueActor = { kind: "agent", id: character.id, label: character.name }
    options.push({ key: actorKey(actor)!, actor, group: "agent" })
  }
  for (const team of teams) {
    const actor: IssueActor = { kind: "team", id: team.id, label: team.name }
    options.push({ key: actorKey(actor)!, actor, group: "team" })
  }
  return options
}

/**
 * A shared workspace's members as assignee options. The signed-in person is
 * expected to be left out already (they are "Me"); the label is the name every
 * member's board shows.
 */
export function memberAssigneeOptions(
  members: ReadonlyArray<{ userId: string; displayName: string }>
): AssigneeOption[] {
  return members.map((member) => {
    const actor: IssueActor = { kind: "human", id: member.userId, label: member.displayName }
    return { key: actorKey(actor)!, actor, group: "member" }
  })
}

/** Resolve a picker value back to an actor (or `null` for unassigned). */
export function actorForValue(
  value: string,
  options: readonly AssigneeOption[]
): IssueActor | null | undefined {
  if (value === UNASSIGNED_VALUE) return null
  return options.find((option) => option.key === value)?.actor
}

export interface AssigneePickerProps {
  id?: string
  value: IssueActor | null | undefined
  onChange: (actor: IssueActor | null) => void
  disabled?: boolean
  /**
   * Set when the issue lives on the collaboration plane (ADR-0149 §10).
   * `selfUserId` is the signed-in person "Me" resolves to; an option the
   * plane cannot name is shown disabled with the reason, never offered.
   */
  shared?: { selfUserId: string | null }
  /** The shared workspace's members (`memberAssigneeOptions`); used only with `shared`. */
  members?: readonly AssigneeOption[]
  /** The option list opened or closed; a shared board refreshes its roster on open. */
  onOpenChange?: (open: boolean) => void
  "data-testid"?: string
}

export function AssigneePicker({
  id,
  value,
  onChange,
  disabled,
  shared,
  members,
  onOpenChange,
  "data-testid": testId = "issue-assignee-picker",
}: AssigneePickerProps) {
  const t = useTranslations("issues")
  const characters = useClientLiveQuery(() => listCharacters(), [], [])
  const teamsById = useAgentTeamStore((state) => state.teams)
  const workspaceId = useProjectStore((state) => state.activeProjectId)

  const options = useMemo(() => {
    const teams = Object.values(teamsById)
      // Teams are workspace-scoped; a team from another workspace cannot be
      // dispatched from this board.
      .filter((team) => !workspaceId || !team.projectId || team.projectId === workspaceId)
      .map((team) => ({ id: team.id, name: team.name }))
    const base = buildAssigneeOptions(
      (characters ?? []).map((character) => ({ id: character.id, name: character.name })),
      teams
    )
    return shared && members?.length ? [...base, ...members] : base
  }, [characters, teamsById, workspaceId, shared, members])

  const currentKey =
    (shared
      ? collabAssigneeKey(value, shared.selfUserId, actorKey)
      : actorKey(value ?? undefined)) ?? UNASSIGNED_VALUE
  // A stored assignee whose Character/team was since deleted still needs a
  // visible row, or the Select silently shows nothing.
  const known = options.some((option) => option.key === currentKey)
  const groups: Array<{ group: AssigneeOption["group"]; label: string }> = [
    { group: "human", label: t("actor.human") },
    { group: "member", label: t("assignee.members") },
    { group: "agent", label: t("assignee.agents") },
    { group: "team", label: t("assignee.teams") },
  ]

  return (
    <Select
      value={currentKey}
      disabled={disabled}
      {...(onOpenChange ? { onOpenChange } : {})}
      onValueChange={(next) => {
        const actor = actorForValue(next, options)
        if (actor === undefined) return
        onChange(actor)
      }}
    >
      <SelectTrigger id={id} data-testid={testId} aria-label={t("detail.assignee")}>
        <SelectValue placeholder={t("actor.unassigned")} />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={UNASSIGNED_VALUE} data-testid={`${testId}-none`}>
          {t("actor.unassigned")}
        </SelectItem>
        {!known && value ? (
          <SelectItem value={currentKey} data-testid={`${testId}-stale`}>
            {value.label ?? t(`actor.${value.kind}`)}
            {actorKeyName(currentKey) ? null : ` · ${t("assignee.missing")}`}
          </SelectItem>
        ) : null}
        {groups.map(({ group, label }) => {
          const rows = options.filter((option) => option.group === group)
          if (rows.length === 0) return null
          return (
            <SelectGroup key={group}>
              <SelectLabel>{label}</SelectLabel>
              {rows.map((option) => {
                const refusal = shared ? collabActorRefusal(option.actor, shared.selfUserId) : null
                return (
                  <SelectItem
                    key={option.key}
                    value={option.key}
                    disabled={refusal !== null}
                    data-testid={`${testId}-${option.key}`}
                  >
                    {option.actor.label ?? t(`actor.${option.actor.kind}`)}
                    {refusal ? (
                      <span
                        className="text-muted-foreground text-xs"
                        data-testid={`${testId}-${option.key}-refusal`}
                      >
                        {t(`assignee.sharedRefusal.${refusal}`)}
                      </span>
                    ) : null}
                  </SelectItem>
                )
              })}
            </SelectGroup>
          )
        })}
      </SelectContent>
    </Select>
  )
}
