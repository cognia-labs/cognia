"use client"

/**
 * Repositories of other source control systems, one section for each system a
 * plugin brought along. Read only: what can be done to them is what the plugin
 * offers, and it is done by the plugin.
 */

import { Fragment, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { FolderTreeIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import type { PluginRepositories } from "@/hooks/scm/use-plugin-repositories"
import type { PluginRepositoryRow } from "@/lib/scm/provider-watch"
import { gitErrorDetail } from "@/lib/git/load"
import { pluginDisplayName } from "@/lib/selection/plugin-catalog"
import type {
  PluginScmAction,
  PluginScmActionTarget,
  PluginScmGroup,
} from "@cognia/plugin-contract/lib/plugin/api/source-control-api"
import { ChangeGroup } from "../change-group"
import { ChangeItem } from "../change-item"
import { ReadError } from "../read-error"
import { RepositoryHeading } from "../repository-heading"
import { PluginActionMenu } from "./plugin-action-menu"

/** Files of one group drawn before the rest is asked for. */
export const PLUGIN_GROUP_LIMIT = 200

/** A file of a plugin's repository. */
export interface PluginFileSelection {
  /** The repository's row. */
  key: string
  groupId: string
  path: string
}

export function pluginChangeCount(row: PluginRepositoryRow): number {
  return row.snapshot?.groups.reduce((sum, group) => sum + group.changes.length, 0) ?? 0
}

interface PluginRepositoryListProps {
  repositories: PluginRepositories
  selection: PluginFileSelection | null
  onSelect: (selection: PluginFileSelection) => void
  density?: "compact" | "touch"
  /** Whether a repository starts open: they do where no other one is shown. */
  startOpen?: boolean
}

export function PluginRepositoryList({
  repositories: { rows, failures, refresh },
  selection,
  onSelect,
  density = "compact",
  startOpen = false,
}: PluginRepositoryListProps) {
  const t = useTranslations("sourceControl.pluginRepositories")
  const { confirm, dialog } = useConfirmDialog()
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set())
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set())
  const touch = density === "touch"

  const toggle = (id: string) =>
    setToggled((now) => {
      const next = new Set(now)
      if (!next.delete(id)) next.add(id)
      return next
    })

  async function run(row: PluginRepositoryRow, action: PluginScmAction, target: TargetWithin) {
    const { provider, repository, key } = row
    if (action.confirm || action.destructive) {
      const agreed = await confirm({
        title: action.label,
        description: [
          action.confirm ?? t("confirm", { name: target.path ?? repository.label }),
          provider.pluginId && t("runBy", { plugin: pluginDisplayName(provider.pluginId) }),
        ]
          .filter(Boolean)
          .join("\n\n"),
        confirmLabel: action.label,
        destructive: action.destructive,
        testid: "plugin-action-confirm",
      })
      if (!agreed) return
    }
    setRunning((now) => new Set(now).add(key))
    try {
      await provider.runAction(action.id, { repositoryId: repository.id, ...target })
    } catch (error) {
      toast.error(t("failed", { action: action.label, error: gitErrorDetail(error) }))
    } finally {
      setRunning((now) => {
        const next = new Set(now)
        next.delete(key)
        return next
      })
    }
    // Whatever came of it, the plugin may have changed something.
    await refresh(key)
  }

  const menuFor = (
    row: PluginRepositoryRow,
    on: PluginScmAction["on"],
    name: string,
    target: TargetWithin = {}
  ) => (
    <PluginActionMenu
      label={name}
      actions={row.provider.actions.filter(
        (action) =>
          action.on === on &&
          (!action.groups || (target.groupId && action.groups.includes(target.groupId)))
      )}
      onRun={(action) => void run(row, action, target)}
      busy={running.has(row.key)}
      touch={touch}
      testId={`plugin-actions-${on}-${target.path ?? target.groupId ?? row.repository.id}`}
    />
  )

  const providers = [...new Set([...rows, ...failures].map((entry) => entry.provider))]
  return (
    <div data-testid="plugin-repositories">
      {providers.map((provider) => {
        const failure = failures.find((entry) => entry.provider === provider)
        return (
          <section key={provider.id}>
            <p
              className="truncate px-3 pt-2 pb-0.5 text-[11px] text-muted-foreground"
              title={
                provider.pluginId
                  ? t("from", { plugin: pluginDisplayName(provider.pluginId) })
                  : undefined
              }
            >
              {provider.label}
            </p>
            {failure ? (
              <ReadError
                message={failure.error}
                onRetry={() => void refresh()}
                testId={`plugin-provider-error-${provider.id}`}
              />
            ) : null}
            {rows
              .filter((row) => row.provider === provider)
              .map((row) => {
                const { repository, snapshot, key } = row
                const open = toggled.has(key) !== startOpen
                return (
                  <Fragment key={key}>
                    <RepositoryHeading
                      id={key}
                      icon={FolderTreeIcon}
                      label={repository.label}
                      title={repository.location}
                      detail={snapshot?.headline}
                      error={row.error}
                      ahead={snapshot?.ahead}
                      behind={snapshot?.behind}
                      count={pluginChangeCount(row)}
                      open={open}
                      touch={touch}
                      onToggle={() => toggle(key)}
                      menu={menuFor(row, "repository", repository.label)}
                    />
                    {open ? (
                      <div className="px-1.5 pb-2">
                        {row.error ? (
                          <ReadError message={row.error} onRetry={() => void refresh(key)} />
                        ) : null}
                        {snapshot && pluginChangeCount(row) === 0 ? (
                          <p className="px-2 py-1 text-xs text-muted-foreground">{t("clean")}</p>
                        ) : null}
                        {snapshot?.groups
                          .filter((group) => group.changes.length > 0)
                          .map((group) => (
                            <PluginGroup
                              key={group.id}
                              row={row}
                              group={group}
                              density={density}
                              selection={selection?.key === key ? selection : null}
                              onSelect={onSelect}
                              menuFor={menuFor}
                            />
                          ))}
                      </div>
                    ) : null}
                  </Fragment>
                )
              })}
          </section>
        )
      })}
      {dialog}
    </div>
  )
}

type TargetWithin = Omit<PluginScmActionTarget, "repositoryId">

function PluginGroup({
  row,
  group,
  density,
  selection,
  onSelect,
  menuFor,
}: {
  row: PluginRepositoryRow
  group: PluginScmGroup
  density: "compact" | "touch"
  selection: PluginFileSelection | null
  onSelect: (selection: PluginFileSelection) => void
  menuFor: (
    row: PluginRepositoryRow,
    on: PluginScmAction["on"],
    name: string,
    target?: TargetWithin
  ) => React.ReactNode
}) {
  const t = useTranslations("sourceControl.pluginRepositories")
  const [expanded, setExpanded] = useState(true)
  const [all, setAll] = useState(false)
  const { changes, id, label } = group
  const shown = all ? changes : changes.slice(0, PLUGIN_GROUP_LIMIT)
  return (
    <ChangeGroup
      group={`plugin:${id}`}
      label={label}
      count={changes.length}
      expanded={expanded}
      onToggle={() => setExpanded((now) => !now)}
      density={density}
      menu={menuFor(row, "group", label, { groupId: id })}
    >
      {shown.map((change) => (
        <ChangeItem
          key={change.path}
          change={{
            path: change.path,
            origPath: change.origPath ?? null,
            status: change.status,
            staged: false,
            group: "changes",
          }}
          detail={change.detail}
          selected={selection?.groupId === id && selection.path === change.path}
          onSelect={
            row.provider.readDiff
              ? () => onSelect({ key: row.key, groupId: id, path: change.path })
              : undefined
          }
          onCopyPath={() => void navigator.clipboard?.writeText(change.path)}
          menu={menuFor(row, "file", change.path, { groupId: id, path: change.path })}
          density={density}
        />
      ))}
      {shown.length < changes.length ? (
        <Button
          variant="ghost"
          size="sm"
          className="h-7 justify-start px-2 text-xs text-muted-foreground pointer-coarse:h-11"
          onClick={() => setAll(true)}
          data-testid={`plugin-group-more-${id}`}
        >
          {t("more", { count: changes.length - shown.length })}
        </Button>
      ) : null}
    </ChangeGroup>
  )
}
