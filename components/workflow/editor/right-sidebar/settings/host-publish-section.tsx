"use client"

/**
 * HostPublishSection — publish from a client paired to the Host that owns the
 * workflow. The Host mints the version from its own saved draft; the editor is
 * saved first and the Host refuses when its draft is not the definition shown
 * here (`lib/workflow/remote/host-publish.ts`).
 *
 * Staging, rollback, version history and unpublishing read deployments and
 * versions this client does not hold, and stay on the Host.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { getWorkflow } from "@/lib/db/workflows"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import { publishWorkflowOnHost } from "@/lib/workflow/remote/host-publish"
import type {
  VisualWorkflow,
  WorkflowInterface,
  WorkflowPublication,
} from "@cognia/plugin-contract/types/workflow/visual"

import {
  EMPTY_VERSION_LABEL,
  PublishVersionFields,
  versionLabelOptions,
} from "./publish-version-fields"

export interface HostPublishSectionProps {
  published?: WorkflowPublication
  /** The editor holds edits the saved row does not have. */
  dirty?: boolean
  /** The definition the editor last loaded or saved. */
  savedWorkflow: VisualWorkflow
  /** Persist the editor; reports the row written, and whether an edit landed during the write. */
  saveDraft?: () => Promise<{ editedDuringSave: boolean; workflow: VisualWorkflow }>
  onPublicationChange: (
    published: WorkflowPublication,
    workflowInterface: WorkflowInterface
  ) => void
  /** Show the saved workflow in place of what the editor holds. */
  onReload?: (workflow: VisualWorkflow) => void
  /** The publish gate refused the graph; the host shows where. */
  onPublishBlocked?: () => void
}

export function HostPublishSection({
  published,
  dirty = false,
  savedWorkflow,
  saveDraft,
  onPublicationChange,
  onReload,
  onPublishBlocked,
}: HostPublishSectionProps) {
  const t = useTranslations("workflowEditor.settings.publish")
  const [label, setLabel] = useState(EMPTY_VERSION_LABEL)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [changedOnHost, setChangedOnHost] = useState(false)

  const publish = async () => {
    let shown = savedWorkflow
    if (dirty && saveDraft) {
      const saved = await saveDraft()
      if (saved.editedDuringSave) return setProblem(t("changedWhileSaving"))
      shown = saved.workflow
    }
    const outcome = await publishWorkflowOnHost(shown, versionLabelOptions(label))
    if (outcome.status === "host-pending") return setProblem(t("host.pending"))
    if (outcome.status === "published") {
      onPublicationChange(outcome.published, outcome.interface)
      setLabel(EMPTY_VERSION_LABEL)
      if (outcome.triggerError) {
        setProblem(t("triggersNotRegistered", { error: outcome.triggerError }))
      }
      return
    }
    const { reason, detail } = outcome
    if (reason === "draft_changed") return setChangedOnHost(true)
    if (reason === "publish_blocked") {
      setProblem(t("host.blocked", { detail }))
      onPublishBlocked?.()
      return
    }
    setProblem(t(reason === "host_write_refused" ? "host.saveRefused" : "host.refused", { detail }))
  }

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setProblem(null)
    setChangedOnHost(false)
    try {
      await action()
    } catch (error) {
      setProblem(
        error instanceof HostConsentRequiredError
          ? t("host.consent", { code: error.consentCode ?? "—" })
          : t("host.refused", { detail: error instanceof Error ? error.message : String(error) })
      )
    } finally {
      setBusy(false)
    }
  }

  const reload = () =>
    run(async () => {
      const latest = await getWorkflow(savedWorkflow.id)
      if (latest) onReload?.(latest)
    })

  return (
    <div className="space-y-2" data-testid="workflow-publish-on-host">
      <p className="text-[11px] text-muted-foreground">{t("host.hint")}</p>
      <PublishVersionFields value={label} onChange={setLabel} />
      {published ? (
        <p className="text-xs">
          {t("publishedAs")}{" "}
          <code className="rounded bg-muted px-1 py-0.5">{published.toolName}</code>
        </p>
      ) : null}
      <Button
        size="sm"
        variant={published ? "outline" : "default"}
        disabled={busy}
        onClick={() => void run(publish)}
        data-testid="workflow-publish-button"
      >
        {published ? t("republish") : t("publish")}
      </Button>
      {problem ? (
        <p role="alert" className="text-[11px] break-words text-destructive">
          {problem}
        </p>
      ) : null}
      {changedOnHost ? (
        <div role="alert" className="space-y-1.5" data-testid="workflow-publish-conflict">
          <p className="text-[11px] text-destructive">{t("host.changed")}</p>
          {onReload ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void reload()}>
              {t("reloadLatest")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
