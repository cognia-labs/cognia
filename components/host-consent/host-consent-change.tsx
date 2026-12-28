"use client"

/**
 * What a device would store when its one change is approved (ADR-0281). The
 * owner decides about scripts that later run as them, so an environment is
 * shown part by part against the one that is stored. A change this app cannot
 * read is shown as it was sent.
 */

import { useTranslations } from "next-intl"

import {
  EnvironmentFieldValue,
  useEnvironmentFieldLabel,
} from "@/components/project-environment/environment-field-value"
import { DecisionSurfaceBox } from "@/components/shared/decision-dialog-shell"
import type { ProjectEnvironmentsState } from "@/hooks/workspace/use-project-environments"
import {
  environmentDifferences,
  type EnvironmentContent,
} from "@/lib/project-environment/environment-differences"
import { ENVIRONMENT_REQUESTS } from "@/lib/project-environment/environment-request"
import { useProjectStore } from "@/stores/project/project-store"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

/** An environment nobody has written anything into. */
const BLANK: EnvironmentContent = {
  name: "",
  isEnabled: true,
  setupScript: { default: "" },
  actions: [],
  variables: {},
  keyringReferences: [],
}

function EnvironmentParts({
  before,
  after,
}: {
  before: ProjectEnvironment | undefined
  after: EnvironmentContent
}) {
  const t = useTranslations("hostConsent.change")
  const label = useEnvironmentFieldLabel()
  const fields = environmentDifferences(before ?? BLANK, after)
  if (fields.length === 0) return <p className="p-3 text-xs">{t("sameContent")}</p>
  return (
    <ul className="divide-y">
      {fields.map((field) => (
        <li key={field} className="space-y-1.5 p-3">
          <p className="text-xs font-medium">{label(field)}</p>
          {before ? (
            <>
              <p className="text-[11px] text-muted-foreground">{t("now")}</p>
              <EnvironmentFieldValue environment={before} field={field} />
              <p className="text-[11px] text-muted-foreground">{t("after")}</p>
            </>
          ) : null}
          <EnvironmentFieldValue environment={after} field={field} />
        </li>
      ))}
    </ul>
  )
}

function useWorkspaceName(projectId: string): string {
  return useProjectStore(
    (state) => state.projects.find((project) => project.id === projectId)?.name ?? projectId
  )
}

/** What the change does to the workspace's default, when it says anything about it. */
function DefaultAfter({
  environmentId,
  nextDefault,
  environments,
}: {
  environmentId: string
  nextDefault: string | null | undefined
  environments: readonly ProjectEnvironment[]
}) {
  const t = useTranslations("hostConsent.change")
  if (nextDefault === undefined) return null
  const name = environments.find((row) => row.id === nextDefault)?.name ?? nextDefault
  return (
    <p className="border-t p-3 text-xs">
      {nextDefault === environmentId
        ? t("becomesDefault")
        : nextDefault === null
          ? t("noDefault")
          : t("nextDefault", { name: name! })}
    </p>
  )
}

function SavedEnvironment({
  request,
  stored: { status, environments },
}: {
  request: SaveRequest
  stored: StoredEnvironments
}) {
  const t = useTranslations("hostConsent.change")
  const { environment, defaultEnvironmentId } = request
  const workspace = useWorkspaceName(environment.projectId)
  // Before the stored one is read, everything would look new.
  if (status === "loading") return null
  const before = environments.find((row) => row.id === environment.id)
  const names = { name: before?.name ?? environment.name, workspace }
  return (
    <DecisionSurfaceBox
      label={request.baseRevision === null ? t("create", names) : t("edit", names)}
    >
      <EnvironmentParts before={before} after={environment} />
      <DefaultAfter
        environmentId={environment.id}
        nextDefault={defaultEnvironmentId}
        environments={environments}
      />
    </DecisionSurfaceBox>
  )
}

function DeletedEnvironment({
  request,
  stored: { environments },
}: {
  request: DeleteRequest
  stored: StoredEnvironments
}) {
  const t = useTranslations("hostConsent.change")
  const workspace = useWorkspaceName(request.projectId)
  const name =
    environments.find((row) => row.id === request.environmentId)?.name ?? request.environmentId
  return (
    <DecisionSurfaceBox label={t("deleteLabel")}>
      <p className="p-3 text-xs">{t("delete", { name, workspace })}</p>
      <DefaultAfter
        environmentId={request.environmentId}
        nextDefault={request.defaultEnvironmentId}
        environments={environments}
      />
    </DecisionSurfaceBox>
  )
}

type SaveRequest = ReturnType<typeof ENVIRONMENT_REQUESTS.save.parse>
type DeleteRequest = ReturnType<typeof ENVIRONMENT_REQUESTS.delete.parse>
type StoredEnvironments = Pick<ProjectEnvironmentsState, "status" | "environments">

/** The workspace whose stored environments the change is shown against, if any. */
export function comparedWorkspace(
  operation: string,
  change: Record<string, unknown>
): string | undefined {
  if (operation === "project_environment_save")
    return ENVIRONMENT_REQUESTS.save.safeParse(change).data?.environment.projectId
  if (operation === "project_environment_delete")
    return ENVIRONMENT_REQUESTS.delete.safeParse(change).data?.projectId
}

export function HostConsentChange({
  operation,
  change,
  stored,
}: {
  operation: string
  change: Record<string, unknown>
  /** What the {@link comparedWorkspace} has now. */
  stored: StoredEnvironments
}) {
  const t = useTranslations("hostConsent.change")
  if (operation === "project_environment_save") {
    const saved = ENVIRONMENT_REQUESTS.save.safeParse(change)
    if (saved.success) return <SavedEnvironment request={saved.data} stored={stored} />
  }
  if (operation === "project_environment_delete") {
    const deleted = ENVIRONMENT_REQUESTS.delete.safeParse(change)
    if (deleted.success) return <DeletedEnvironment request={deleted.data} stored={stored} />
  }
  if (operation === "project_mutate") {
    const project = (change.project ?? {}) as { name?: unknown; environments?: unknown }
    const sent = ENVIRONMENT_REQUESTS.definitions.safeParse(project.environments)
    if (sent.success && typeof project.name === "string") {
      const workspace = project.name
      return sent.data.map((environment) => (
        <DecisionSurfaceBox
          key={environment.id}
          label={t("create", { name: environment.name, workspace })}
        >
          <EnvironmentParts before={undefined} after={environment} />
        </DecisionSurfaceBox>
      ))
    }
  }
  return (
    <DecisionSurfaceBox label={operation}>
      <pre className="max-h-60 overflow-auto p-3 font-mono text-[11px] break-words whitespace-pre-wrap">
        {JSON.stringify(change, null, 2)}
      </pre>
    </DecisionSurfaceBox>
  )
}
