"use client"

/**
 * The environments a workspace defines, as a list to pick from.
 *
 * Each row says where the environment's next run goes as it is saved, which
 * one is the default, which is switched off and whose setup failed, so none of
 * them has to be opened to find out.
 *
 * Rows rather than cards: they are entries in one list, so they share one
 * hairline-divided column instead of each drawing a frame. The same component
 * serves the workspace page (beside the editor, from a wide pane up) and the
 * session sheet (above it), which is why nothing here assumes a width.
 *
 * A definition that has never been saved is listed first and marked so. It
 * used to exist only as the editor's content, so choosing another environment
 * dropped it without a trace.
 */

import { useTranslations } from "next-intl"
import { PlusIcon, RotateCcwIcon } from "lucide-react"

import { useRunPlaceText, type RunHostName } from "@/components/project-environment/run-place-text"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { useEnvironmentForecast } from "@/hooks/sandbox/use-environment-forecast"
import { useDeferredLoading } from "@/hooks/ui/use-deferred-loading"
import { cn } from "@/lib/utils"
import type {
  ProjectEnvironment,
  ProjectEnvironmentInitializationStatus,
  ProjectEnvironmentRun,
} from "@cognia/plugin-contract/types/project-environment"

/** One status, one tone. `never` and `cancelled` are not news. */
const STATUS_DOT: Record<ProjectEnvironmentInitializationStatus, string> = {
  never: "bg-muted-foreground/40",
  running: "bg-sky-500",
  succeeded: "bg-emerald-500",
  failed: "bg-destructive",
  bypassed: "bg-amber-500",
  cancelled: "bg-muted-foreground/40",
}

export interface ProjectEnvironmentListProps {
  environments: readonly ProjectEnvironment[]
  /** Each environment's last setup in this folder on the current Host. */
  lastRuns: ReadonlyMap<string, ProjectEnvironmentRun>
  host: RunHostName
  /** The conversation whose folder counts, for a list inside its settings. */
  sessionId?: string
  /** False when no Host can be asked where a run would go. */
  reachable: boolean
  status: "loading" | "ready" | "error"
  /** The load failure, verbatim. */
  error?: string
  selectedId: string | null
  /** A definition being edited that has not been saved yet. */
  unsaved?: { id: string; name: string } | null
  defaultEnvironmentId: string | null
  onSelect(id: string): void
  onCreate(): void
  onRetry(): void
  /** While a save, run or delete is in flight. */
  disabled?: boolean
  /** The Host cannot be reached, so nothing can be added. */
  readOnly?: boolean
  className?: string
}

export function ProjectEnvironmentList({
  environments,
  lastRuns,
  host,
  sessionId,
  reachable,
  status,
  error,
  selectedId,
  unsaved,
  defaultEnvironmentId,
  onSelect,
  onCreate,
  onRetry,
  disabled,
  readOnly,
  className,
}: ProjectEnvironmentListProps) {
  const t = useTranslations("projectEnvironment")
  const showLoading = useDeferredLoading(status === "loading")

  return (
    <div className={cn("flex min-w-0 flex-col gap-2", className)}>
      {status === "error" ? (
        <div role="alert" className="space-y-2 py-1" data-testid="project-environment-list-error">
          <p className="text-xs text-destructive">{t("loadFailed", { message: error ?? "" })}</p>
          <Button size="sm" variant="outline" onClick={onRetry}>
            <RotateCcwIcon className="size-3.5" />
            {t("retryLoad")}
          </Button>
        </div>
      ) : status === "loading" ? (
        showLoading ? (
          <div
            role="status"
            className="space-y-2 py-1"
            data-testid="project-environment-list-loading"
          >
            <span className="sr-only">{t("loadingList")}</span>
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : null
      ) : environments.length === 0 && !unsaved ? (
        <div className="py-1" data-testid="project-environment-list-empty">
          <p className="text-xs font-medium">{t("listEmptyTitle")}</p>
          <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
            {t("listEmptyBody")}
          </p>
        </div>
      ) : (
        <ul
          aria-label={t("listLabel")}
          className="divide-y border-y"
          data-testid="project-environment-list"
        >
          {unsaved ? (
            <li>
              <Row
                selected={selectedId === unsaved.id}
                disabled={disabled}
                onSelect={() => onSelect(unsaved.id)}
                name={unsaved.name.trim() || t("unnamed")}
                detail={t("newUnsaved")}
                dot="bg-muted-foreground/40"
                badges={
                  <Badge variant="outline" className="h-4 px-1 text-[10px] font-normal">
                    {t("unsavedBadge")}
                  </Badge>
                }
                testId={`project-environment-row-${unsaved.id}`}
              />
            </li>
          ) : null}
          {environments.map((environment) => (
            <li key={environment.id}>
              <EnvironmentRow
                environment={environment}
                setup={lastRuns.get(environment.id)?.status ?? "never"}
                host={host}
                sessionId={sessionId}
                reachable={reachable}
                isDefault={environment.id === defaultEnvironmentId}
                selected={selectedId === environment.id}
                disabled={disabled}
                onSelect={() => onSelect(environment.id)}
              />
            </li>
          ))}
        </ul>
      )}
      <Button
        size="sm"
        variant="ghost"
        className="-ml-2 self-start"
        disabled={disabled || readOnly || status === "loading"}
        onClick={onCreate}
        data-testid="project-environment-create"
      >
        <PlusIcon className="size-3.5" />
        {t("create")}
      </Button>
    </div>
  )
}

function EnvironmentRow({
  environment,
  setup,
  host,
  sessionId,
  reachable,
  isDefault,
  ...row
}: {
  environment: ProjectEnvironment
  setup: ProjectEnvironmentInitializationStatus
  host: RunHostName
  sessionId?: string
  reachable: boolean
  isDefault: boolean
  selected: boolean
  disabled?: boolean
  onSelect(): void
}) {
  const t = useTranslations("projectEnvironment")
  const text = useRunPlaceText(host)
  const { id, projectId, isEnabled, revision } = environment
  const { forecast, loading } = useEnvironmentForecast(
    `${projectId}\0${id}`,
    reachable && isEnabled
      ? {
          projectId,
          ...(sessionId && { sessionId }),
          environment: { kind: "environment", environmentId: id },
        }
      : null,
    String(revision)
  )
  const next = forecast?.next
  const stops = next?.kind === "refused" || next?.kind === "failed"
  const place = !isEnabled
    ? t("disabledBadge")
    : next
      ? stops
        ? t("cannotRun")
        : text.place(next)
      : loading
        ? t("card.asking")
        : t("card.unknown")
  return (
    <Row
      {...row}
      name={environment.name.trim() || t("unnamed")}
      detail={setup === "failed" ? `${place} · ${t("setupFailed")}` : place}
      dot={isEnabled && stops ? STATUS_DOT.failed : STATUS_DOT[setup]}
      alarming={isEnabled && stops}
      muted={!isEnabled}
      badges={
        isDefault ? (
          <Badge variant="secondary" className="h-4 px-1 text-[10px] font-normal">
            {t("defaultBadge")}
          </Badge>
        ) : null
      }
      testId={`project-environment-row-${id}`}
    />
  )
}

function Row({
  selected,
  disabled,
  onSelect,
  name,
  detail,
  dot,
  alarming,
  muted,
  badges,
  testId,
}: {
  selected: boolean
  disabled?: boolean
  onSelect(): void
  name: string
  detail: string
  dot: string
  /** The detail says that it cannot run. */
  alarming?: boolean
  muted?: boolean
  badges: React.ReactNode
  testId: string
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={disabled}
      aria-current={selected ? "true" : undefined}
      data-testid={testId}
      className={cn(
        // Selection is a tint and a leading rule, not a frame: the row stays
        // part of the list it sits in.
        "flex w-full items-start gap-2 border-l-2 border-transparent px-2 py-2 text-left transition-colors",
        "hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        "disabled:cursor-not-allowed disabled:opacity-60",
        selected && "border-l-primary bg-muted/70"
      )}
    >
      <span aria-hidden className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", dot)} />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn("min-w-0 truncate text-xs font-medium", muted && "text-muted-foreground")}
          >
            {name}
          </span>
          {badges}
        </span>
        <span
          className={cn(
            "mt-0.5 block truncate text-[11px]",
            alarming ? "text-destructive" : "text-muted-foreground"
          )}
        >
          {detail}
        </span>
      </span>
    </button>
  )
}
