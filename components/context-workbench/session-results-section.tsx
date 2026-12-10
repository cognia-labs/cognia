"use client"

import { useMemo } from "react"
import type { UIMessage } from "ai"
import type { ChatSession } from "@cognia/agent-config-types"
import { useTranslations } from "next-intl"
import { ArtifactList } from "@/components/artifacts/artifact-list"
import { ExternalLink } from "@/components/shared/external-link"
import { FilePartPreview } from "@/components/chat/message-parts/file-part-preview"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import {
  useSessionResourceChanges,
  type SessionResourceChange,
} from "@/hooks/chat/use-session-resource-changes"
import { collectAssistantOutputFiles, collectSharedLinks } from "@/lib/chat/session-links"
import { basenameOf } from "@/lib/files/file-type-icon"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"

/** How many changed files the overview lists; the workspace has the rest. */
const LISTED_CHANGES = 5

/**
 * Open the review of the one run that made this change, in the repository it
 * changed, on the changed file. The review is the turn's own snapshot, so what
 * the reader sees is what that run did, whatever the working tree holds now;
 * the feedback they hand back from it goes to this conversation.
 */
function reviewChange(sessionId: string, resource: SessionResourceChange) {
  useArtifactDockLayoutStore.getState().revealConversationChanges({
    sessionId,
    rootPath: resource.workspaceRoot,
    source: {
      kind: "turn",
      runId: resource.runId,
      ...(resource.workspaceOrigin ? { origin: resource.workspaceOrigin } : {}),
    },
    relPath: resource.path,
  })
}

export interface SessionResultsSectionProps {
  session: ChatSession
  messages: readonly UIMessage[]
  onNavigate: (panelId: string) => void
}

/**
 * The results a session produced, in the dock's Task overview panel; editing
 * remains in each source's own panel. The compact summary of the same data is
 * the session summary card, which reads the same hooks.
 */
export function SessionResultsSection({
  session,
  messages,
  onNavigate,
}: SessionResultsSectionProps) {
  const t = useTranslations("contextWorkbench.taskOverview.results")
  const tResources = useTranslations("artifacts.workspace.taskResources")
  const changes = useSessionResourceChanges(session.id)
  const { resources, tracked } = changes
  const outputs = useMemo(() => collectAssistantOutputFiles(messages), [messages])
  const sharedLinks = useMemo(() => collectSharedLinks(messages, outputs), [messages, outputs])
  // Two workspaces can change files of one name; the row then says which.
  const multiRoot = useMemo(
    () => new Set((resources ?? []).map((resource) => resource.workspaceRoot)).size > 1,
    [resources]
  )
  const hiddenChanges = Math.max(0, (resources?.length ?? 0) - LISTED_CHANGES)

  return (
    <section aria-label={t("title")} className="space-y-4 border-t pt-4">
      <h3 className="text-sm font-medium">{t("title")}</h3>
      <div className="space-y-2">
        <h4 className="text-xs font-medium text-muted-foreground">{t("artifacts")}</h4>
        <ArtifactList key={session.id} sessionId={session.id} lockSessionScope maxHeight="280px" />
      </div>
      <div className="space-y-2">
        <h4 className="text-xs font-medium text-muted-foreground">{t("files")}</h4>
        {!changes.available ? (
          <p className="text-xs text-muted-foreground">{t("unavailable")}</p>
        ) : (
          <>
            {changes.settled && !tracked ? (
              <p className="text-xs text-muted-foreground">{t("unavailable")}</p>
            ) : null}
            {changes.loading ? (
              <p role="status" className="text-xs text-muted-foreground">
                {t("loading")}
              </p>
            ) : null}
            {changes.failed ? (
              <div role="alert" className="text-xs">
                <p>
                  {changes.unreadWorkspaces > 0
                    ? t("partialFailed", { count: changes.unreadWorkspaces })
                    : t("failed")}
                </p>
                <Button variant="ghost" size="sm" onClick={changes.retry}>
                  {t("retry")}
                </Button>
              </div>
            ) : null}
            {tracked && resources?.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t("emptyFiles")}</p>
            ) : null}
            {resources && resources.length > 0 ? (
              <>
                <p className="text-xs text-muted-foreground">
                  {t("fileCount", {
                    files: changes.totals.files,
                    changes: changes.totals.changes,
                  })}
                </p>
                <ul className="space-y-0.5">
                  {resources.slice(0, LISTED_CHANGES).map((resource) => {
                    const root = multiRoot
                      ? basenameOf(resource.workspaceRoot) || resource.workspaceRoot
                      : null
                    const label = root
                      ? t("reviewFileInRoot", { path: resource.path, root })
                      : t("reviewFile", { path: resource.path })
                    return (
                      <li key={`${resource.taskId}:${resource.runId}:${resource.path}`}>
                        <button
                          type="button"
                          className="flex w-full min-w-0 items-center gap-2 rounded-sm px-1 py-0.5 text-left text-xs hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                          aria-label={label}
                          title={`${resource.workspaceRoot}/${resource.path}`}
                          data-testid="session-results-file"
                          onClick={() => reviewChange(session.id, resource)}
                        >
                          <span className="min-w-0 flex-1 truncate">
                            {root ? (
                              <span className="mr-1 text-muted-foreground">{root}/</span>
                            ) : null}
                            {resource.path}
                          </span>
                          <Badge variant="outline">{tResources(resource.kind)}</Badge>
                        </button>
                      </li>
                    )
                  })}
                </ul>
                {hiddenChanges > 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {t("moreChanges", { count: hiddenChanges })}
                  </p>
                ) : null}
              </>
            ) : null}
            {tracked ? (
              <Button variant="outline" size="sm" onClick={() => onNavigate("workspace")}>
                {t("openWorkspace")}
              </Button>
            ) : null}
          </>
        )}
      </div>
      {outputs.length > 0 ? (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-muted-foreground">{t("outputs")}</h4>
          <ul className="space-y-1">
            {outputs.map((output) => (
              <li key={output.url} className="min-w-0">
                <FilePartPreview
                  url={output.url}
                  filename={output.filename}
                  mediaType={output.mediaType}
                />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {sharedLinks.length > 0 ? (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-muted-foreground">{t("sharedLinks")}</h4>
          <p className="text-xs text-muted-foreground">{t("sharedLinksDescription")}</p>
          <ul className="space-y-1">
            {sharedLinks.map((url) => (
              <li key={url} className="min-w-0">
                <ExternalLink
                  href={url}
                  preferEmbedded
                  className="block truncate text-xs text-primary underline"
                  title={url}
                >
                  {url}
                </ExternalLink>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  )
}
