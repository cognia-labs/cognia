"use client"

/**
 * WorkflowCredentialsList — the keys the steps of a workflow use. A key is
 * entered in its step, which stores it outside the workflow. This is the one
 * place that deletes one, because it may serve several steps and the published
 * version of the workflow.
 *
 * A workflow may also declare something else, such as an entry another part of
 * the app keeps in the keyring. No step can read that, so it can only be removed.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Trash2 } from "lucide-react"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { useWorkflowCredentialStatus } from "@/hooks/workflow/use-workflow-credential-status"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import { removeWorkflowCredential } from "@/lib/workflow/credentials/credential-gateway"
import { isHttpCredentialRef } from "@/lib/credentials/http-credential"
import type { WorkflowCredentialRef } from "@cognia/plugin-contract/types/workflow/visual"

export interface WorkflowCredentialsListProps {
  value: Record<string, WorkflowCredentialRef>
  onChange: (next: Record<string, WorkflowCredentialRef>) => void
}

export function WorkflowCredentialsList({ value, onChange }: WorkflowCredentialsListProps) {
  const t = useTranslations("workflowEditor.settings.credentials")
  const refs = Object.values(value)
  const keys = refs.filter(isHttpCredentialRef)
  const foreign = refs.filter((ref) => !isHttpCredentialRef(ref))
  const drop = (id: string) =>
    onChange(Object.fromEntries(Object.entries(value).filter(([, ref]) => ref.id !== id)))

  return (
    <div className="space-y-2" data-testid="workflow-credentials-list">
      {refs.length === 0 ? <p className="text-xs text-muted-foreground">{t("empty")}</p> : null}
      {keys.length > 0 ? <StepKeyRows keys={keys} onDeleted={drop} /> : null}
      {foreign.map((ref) => (
        <div
          key={ref.id}
          className="flex items-center gap-2 rounded-md border px-3 py-2"
          data-testid="wf-foreign-ref"
        >
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-medium">{ref.name || ref.id}</p>
            <p className="text-[11px] break-words text-destructive">
              {t("foreign", { ref: ref.id })}
            </p>
          </div>
          <Button
            type="button"
            size="icon"
            variant="outline"
            onClick={() => drop(ref.id)}
            aria-label={t("removeAria", { name: ref.name || ref.id })}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      ))}
    </div>
  )
}

function StepKeyRows({
  keys,
  onDeleted,
}: {
  keys: WorkflowCredentialRef[]
  onDeleted: (id: string) => void
}) {
  const t = useTranslations("workflowEditor.settings.credentials.key")
  const { status } = useWorkflowCredentialStatus(keys.map((ref) => ref.id))
  const [deleting, setDeleting] = useState<WorkflowCredentialRef>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string>()

  const describe = (id: string) => {
    if (status.state === "loading") return t("checking")
    if (status.state === "failed") return t("unknown")
    const origin = status.origins[id]
    return origin ? t("saved", { origin }) : t("missing")
  }

  const remove = async (ref: WorkflowCredentialRef) => {
    setBusy(true)
    setMessage(undefined)
    try {
      await removeWorkflowCredential(ref.id)
      onDeleted(ref.id)
      setDeleting(undefined)
    } catch (error) {
      setMessage(
        error instanceof HostConsentRequiredError
          ? t("consent", { code: error.consentCode ?? "—" })
          : t("failed", { message: error instanceof Error ? error.message : String(error) })
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {keys.map((ref) => (
        <div
          key={ref.id}
          className="flex items-center gap-2 rounded-md border px-3 py-2"
          data-testid="wf-step-key"
        >
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-medium">{ref.name || ref.id}</p>
            <p className="text-[11px] break-words text-muted-foreground">{describe(ref.id)}</p>
          </div>
          <Button
            type="button"
            size="icon"
            variant="outline"
            onClick={() => {
              setMessage(undefined)
              setDeleting(ref)
            }}
            aria-label={t("deleteAria", { name: ref.name || ref.id })}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      ))}
      <AlertDialog
        open={deleting !== undefined}
        onOpenChange={(open) => {
          if (!open && !busy) setDeleting(undefined)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("deleteTitle", { name: deleting?.name ?? "" })}</AlertDialogTitle>
            <AlertDialogDescription>{t("deleteDescription")}</AlertDialogDescription>
          </AlertDialogHeader>
          {message ? (
            <p className="text-sm break-words text-destructive" role="alert">
              {message}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy}
              onClick={(event) => {
                event.preventDefault()
                if (deleting) void remove(deleting)
              }}
            >
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
