"use client"

/**
 * The `artifact-app` module's main-window effect (ADR-0261 §2, §7). It
 *
 * - loads the `artifact-installs` port at boot, so the artifact store's
 *   deletion guards know which Artifacts are installed before anything
 *   deletes;
 * - answers the requests raised where no UI lives: the publish dialog a port
 *   caller asked for (the review's "apply and publish"), and the agent asking
 *   to delete an installed Artifact. While it is mounted the agent's question
 *   waits for the person; without it the answer is "keep".
 *
 * Only the main window answers: every window mounts module effects, and two
 * dialogs for one question would be one too many.
 */

import { useEffect, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"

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
import { loadPort } from "@/lib/modules/ports"
import { getWindowRole } from "@/lib/platform/window-role"
import {
  answerAgentDeletion,
  clearPublishRequest,
  mountArtifactAppRequestHost,
  readAgentDeletionRequests,
  readPublishRequest,
  subscribeArtifactAppRequests,
} from "@/lib/artifact-app/requests"

import { useDeferredPanel } from "@/hooks/ui/use-deferred-panel"

const loadPublishDialog = () => import("./publish-dialog").then((m) => m.PublishDialog)

const NO_DELETIONS: ReturnType<typeof readAgentDeletionRequests> = []

export default function ArtifactAppDialogHost() {
  if (getWindowRole() !== "main") return null
  return <MainWindowDialogs />
}

function MainWindowDialogs() {
  const t = useTranslations("artifactApp.agentDeletion")
  useEffect(() => {
    void loadPort("artifact-installs").catch(() => undefined)
    return mountArtifactAppRequestHost()
  }, [])
  const publishRequest = useSyncExternalStore(
    subscribeArtifactAppRequests,
    readPublishRequest,
    () => null
  )
  const deletions = useSyncExternalStore(
    subscribeArtifactAppRequests,
    readAgentDeletionRequests,
    () => NO_DELETIONS
  )
  const deletion = deletions[0]
  const closePublish = () => {
    if (publishRequest) clearPublishRequest(publishRequest.requestId)
  }
  const publishDialog = useDeferredPanel(
    publishRequest !== null,
    loadPublishDialog,
    { artifactId: publishRequest?.artifactId ?? null, onClose: closePublish },
    closePublish
  )

  return (
    <>
      {publishDialog}
      <AlertDialog
        open={deletion !== undefined}
        onOpenChange={(open) => {
          if (!open && deletion) answerAgentDeletion(deletion.requestId, "keep")
        }}
      >
        {deletion ? (
          <AlertDialogContent data-testid="artifact-app-agent-deletion">
            <AlertDialogHeader>
              <AlertDialogTitle>{t("title")}</AlertDialogTitle>
              <AlertDialogDescription className="break-words">
                {t("description", { name: deletion.displayName })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t("keep")}</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() => answerAgentDeletion(deletion.requestId, "uninstall")}
              >
                {t("uninstall")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        ) : null}
      </AlertDialog>
    </>
  )
}
