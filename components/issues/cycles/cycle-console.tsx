"use client"

/**
 * `/projects?tab=cycles`: dedicated issue-tracker route for managing sprint
 * cycles and milestones.
 *
 * Mounts `CycleEditorList` under the standard tracker header tabs (`/issues`,
 * `/projects`) so cycles have a bookmarkable deep-linkable URL and link each
 * cycle directly to the filtered issue board.
 */

import { RotateCwIcon } from "lucide-react"
import { useMemo } from "react"
import { useTranslations } from "next-intl"

import { FeaturePageHeader } from "@/components/feature-shell/feature-page-header"
import { FeaturePageShell } from "@/components/feature-shell/feature-page-shell"
import { CycleEditorList } from "@/components/issues/cycles/cycle-editor-list"
import { useTrackerHeaderTabs } from "@/components/issues/tracker-tabs"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { useClientLiveQuery } from "@/hooks/data"
import { listIssueCycles } from "@/lib/db/issue-cycles"
import { listIssueProjects } from "@/lib/db/issue-projects"
import { listIssues } from "@/lib/db/issues"
import { cycleProgress } from "@/lib/issues/project-progress"
import { useProjectStore } from "@/stores/project/project-store"
import type { IssueCycle, IssueProject } from "@cognia/plugin-contract/types/issues/index"

export function CycleConsole() {
  const t = useTranslations("issues")
  const workspaceId = useProjectStore((s) => s.activeProjectId)
  const trackerTabs = useTrackerHeaderTabs("cycles")

  const cycles = useClientLiveQuery(
    () => (workspaceId ? listIssueCycles({ projectId: workspaceId }) : Promise.resolve([])),
    [workspaceId],
    [] as IssueCycle[]
  )
  const projects = useClientLiveQuery(
    () => (workspaceId ? listIssueProjects({ projectId: workspaceId }) : Promise.resolve([])),
    [workspaceId],
    [] as IssueProject[]
  )
  const issues = useClientLiveQuery(
    () => (workspaceId ? listIssues({ projectId: workspaceId }) : Promise.resolve([])),
    [workspaceId],
    []
  )

  const progress = useMemo(
    () =>
      new Map(
        (cycles ?? []).map((cycle) => [cycle.id, cycleProgress(cycle.id, issues ?? [])] as const)
      ),
    [cycles, issues]
  )

  return (
    <FeaturePageShell
      storageId="issue-cycles"
      header={
        <FeaturePageHeader
          variant="management"
          icon={<RotateCwIcon />}
          title={t("cycles.title")}
          description={t("cycles.pageDescription")}
          summary={t("cycles.summary", { count: (cycles ?? []).length })}
          tabs={trackerTabs}
        />
      }
      centerClassName="overflow-y-auto"
    >
      {workspaceId ? (
        <div className="mx-auto w-full max-w-3xl p-4" data-testid="cycle-console">
          <CycleEditorList
            projectId={workspaceId}
            cycles={cycles ?? []}
            projects={projects ?? []}
            progress={progress}
            linkToBoard
          />
        </div>
      ) : (
        <Empty data-testid="cycle-console-empty">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <RotateCwIcon />
            </EmptyMedia>
            <EmptyTitle>{t("cycles.noWorkspace")}</EmptyTitle>
            <EmptyDescription>{t("cycles.noWorkspaceHint")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </FeaturePageShell>
  )
}
