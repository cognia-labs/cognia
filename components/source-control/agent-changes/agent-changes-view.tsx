"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import {
  AlertTriangleIcon,
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  RefreshCwIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { useAgentChangesets } from "@/hooks/scm/use-agent-changesets"
import type { ScmHost } from "@/lib/scm/host"
import type { ScmGitPortsService, ScmRuntimeService } from "@/lib/scm/runtime"
import { TERMINAL_CHANGESET_STATES, type AgentChangeset } from "@/lib/scm/types"
import { ChangesetRow } from "./changeset-row"
import { ChangesetDetail } from "./changeset-detail"
import { IntegrateDialog } from "./integrate-dialog"
import { IntegrationRunList } from "./integration-run-list"
import { changesetActions, integrationReasonKey } from "./presentation"

interface Props {
  rootDir: string
  projectId: string | null
  host?: ScmHost
  /**
   * The source-control backend reviews and integrations read through; this
   * desktop's Git when omitted. A repository on the SSH host of a lightweight
   * SSH workspace passes its remote one with its remote `host`.
   */
  service?: ScmRuntimeService & Pick<ScmGitPortsService, "branches">
  /** Open this changeset's detail on arrival (a `?changeset=` link). */
  initialDetailId?: string | null
}

/** The key also clears selection, dialogs and in-flight work on a repository switch. */
export function AgentChangesView(props: Props) {
  return <AgentChangesRepository key={`${props.rootDir}:${props.projectId ?? ""}`} {...props} />
}

function AgentChangesRepository({
  rootDir,
  projectId,
  host,
  service,
  initialDetailId = null,
}: Props) {
  const t = useTranslations("agentChanges")
  const appSettings = useSettingsStore((state) => state.settings)
  const data = useAgentChangesets({ rootDir, projectId, appSettings, host, service })
  const [selected, setSelected] = useState<string[]>([])
  const [detailId, setDetailId] = useState<string | null>(initialDetailId)
  const [integrationSelection, setIntegrationSelection] = useState<AgentChangeset[] | null>(null)
  const [doneOpen, setDoneOpen] = useState(false)
  const open = data.changesets.filter((item) => !TERMINAL_CHANGESET_STATES.has(item.state))
  const done = data.changesets.filter((item) => TERMINAL_CHANGESET_STATES.has(item.state))
  const selection = data.changesets.filter(
    (item) => selected.includes(item.changesetId) && changesetActions(item.state).select
  )
  const detail = data.changesets.find((item) => item.changesetId === detailId)
  const row = (item: AgentChangeset) => (
    <ChangesetRow
      key={item.changesetId}
      changeset={item}
      selected={selection.some((selectedItem) => selectedItem.changesetId === item.changesetId)}
      disabled={data.busy}
      onOpen={() => setDetailId(item.changesetId)}
      onSelect={(checked) =>
        setSelected((previous) =>
          checked
            ? [...new Set([...previous, item.changesetId])]
            : previous.filter((id) => id !== item.changesetId)
        )
      }
    />
  )
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="agent-changes-view">
      <div className="flex min-h-10 mx-auto w-full max-w-3xl shrink-0 items-center gap-1 pr-2 pl-4">
        <h2 className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="truncate">{t("groups.open")}</span>
          {open.length > 0 && <span className="text-[11px] tabular-nums">{open.length}</span>}
        </h2>
        <Button
          size="icon"
          variant="ghost"
          className="size-7 text-muted-foreground hover:text-foreground pointer-coarse:size-11"
          disabled={data.loading || data.busy}
          onClick={() => void data.refresh()}
          aria-label={t("refresh")}
          title={t("refresh")}
          data-testid="agent-changes-refresh"
        >
          <RefreshCwIcon className="size-3.5" aria-hidden />
        </Button>
        {/* Nothing open, nothing to integrate. */}
        {open.length > 0 && (
          <Button
            size="sm"
            className="h-7 px-2.5 text-xs pointer-coarse:h-11"
            disabled={data.busy || selection.length === 0}
            onClick={() => setIntegrationSelection(selection)}
            data-testid="agent-changes-integrate"
          >
            {t("integrateSelected", { count: selection.length })}
          </Button>
        )}
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto w-full max-w-3xl space-y-4 px-2 pb-4">
          {data.error && (
            <div
              role="alert"
              className="flex items-center gap-2.5 rounded-lg bg-destructive/8 py-1.5 pr-1.5 pl-2.5 text-xs"
            >
              <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0 text-destructive" />
              <div className="min-w-0 flex-1">
                <p className="font-medium">{t(`errors.${data.error.kind}`)}</p>
                {data.error.code && (
                  <p className="text-muted-foreground">
                    {t(integrationReasonKey(data.error.code), { code: data.error.code })}
                  </p>
                )}
              </div>
              <Button
                size="sm"
                variant="ghost"
                className="h-7 shrink-0 px-2.5 text-xs pointer-coarse:h-11"
                disabled={data.loading || data.busy}
                onClick={() => void data.refresh()}
              >
                {t("retry")}
              </Button>
            </div>
          )}
          {data.loading && (
            <p role="status" className="px-2 text-xs text-muted-foreground">
              {t("loading")}
            </p>
          )}
          {!data.loading && !data.error && data.changesets.length === 0 && (
            <Empty className="border-0 py-16" data-testid="agent-changes-empty">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <BotIcon aria-hidden />
                </EmptyMedia>
                <EmptyDescription>{t("empty")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
          {open.length > 0 && (
            <ul
              className="divide-y overflow-hidden rounded-lg border bg-card"
              aria-label={t("groups.open")}
              data-testid="agent-changes-open"
            >
              {open.map(row)}
            </ul>
          )}
          {done.length > 0 && (
            <Collapsible open={doneOpen} onOpenChange={setDoneOpen}>
              <CollapsibleTrigger asChild>
                <Button
                  variant="ghost"
                  className="h-7 gap-1.5 px-2 text-xs text-muted-foreground has-[>svg]:px-2 pointer-coarse:h-11"
                  data-testid="agent-changes-done-toggle"
                >
                  {doneOpen ? (
                    <ChevronDownIcon aria-hidden className="size-3.5" />
                  ) : (
                    <ChevronRightIcon aria-hidden className="size-3.5" />
                  )}
                  {t("groups.done", { count: done.length })}
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <ul
                  className="mt-1 divide-y overflow-hidden rounded-lg border bg-card"
                  data-testid="agent-changes-done"
                >
                  {done.map(row)}
                </ul>
              </CollapsibleContent>
            </Collapsible>
          )}
          {detail && (
            <ChangesetDetail
              key={`${detail.changesetId}:${detail.headSha}`}
              changeset={detail}
              projectId={projectId}
              host={data.host}
              actions={data}
            />
          )}
          {data.integrations.length > 0 && (
            <IntegrationRunList integrations={data.integrations} actions={data} />
          )}
        </div>
      </ScrollArea>
      {integrationSelection && (
        <IntegrateDialog
          rootDir={rootDir}
          projectId={projectId}
          changesets={integrationSelection}
          host={data.host}
          actions={data}
          onClose={() => setIntegrationSelection(null)}
          {...(service ? { branches: (repo: string) => service.branches(repo) } : {})}
        />
      )}
    </div>
  )
}
