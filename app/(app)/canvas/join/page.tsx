"use client"

/**
 * Opening a shared Canvas document.
 *
 * The link carries three identifiers and nothing else (see
 * `lib/canvas/collaboration/share-link.ts`). This page resolves them against
 * the joiner's own membership, loads the document, and only then opens Canvas.
 */

import { Suspense, useCallback, useEffect, useMemo, useState } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { CheckCircle2, AlertCircle, Loader2 } from "lucide-react"
import { useUIStore } from "@/stores/ui"
import { useProjectStore } from "@/stores/project/project-store"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { PageLoading } from "@/components/ui/loading-states"
import { parseCanvasShareLink, type CanvasShareTarget } from "@/lib/canvas/collaboration/share-link"
import { fetchRemoteCanvasDocument } from "@/lib/canvas/collaboration/canvas-transport"
import type { ArtifactLanguage } from "@cognia/plugin-contract/types/artifact/artifact"
import { loggers } from "@cognia/logging"

export default function CanvasJoinPage() {
  return (
    <Suspense fallback={<PageLoading />}>
      <CanvasJoinInner />
    </Suspense>
  )
}

type JoinStatus = "joining" | "success" | "error"

/** What went wrong, in the joiner's terms rather than the transport's. */
type JoinFailure = "missing" | "malformed" | "not-found" | "forbidden" | "unavailable"

interface JoinOutcome {
  status: JoinStatus
  failure: JoinFailure | null
  target: CanvasShareTarget | null
}

/**
 * Read the link and decide the initial parse outcome. Pure, and derived during
 * render rather than assigned from an effect.
 */
function readShareLink(params: Pick<URLSearchParams, "get"> | null): JoinOutcome {
  const parsed = parseCanvasShareLink(params)
  if (!parsed.ok) {
    return { status: "error", failure: parsed.error, target: null }
  }
  return { status: "joining", failure: null, target: parsed.target }
}

interface RemoteAttemptState {
  key: string
  status: "loading" | "resolved" | "error"
  documentId: string | null
  failure: JoinFailure | null
}

const VALID_ARTIFACT_LANGUAGES: ReadonlySet<string> = new Set<ArtifactLanguage>([
  "javascript",
  "typescript",
  "python",
  "plaintext",
  "html",
  "css",
  "json",
  "markdown",
  "jsx",
  "tsx",
  "sql",
  "bash",
  "yaml",
  "xml",
  "svg",
  "mermaid",
  "latex",
])

function toValidArtifactLanguage(language: string): ArtifactLanguage {
  return VALID_ARTIFACT_LANGUAGES.has(language) ? (language as ArtifactLanguage) : "plaintext"
}

function toValidDate(timestamp: number): Date {
  if (!Number.isFinite(timestamp)) return new Date()
  const parsed = new Date(timestamp)
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed
}

function CanvasJoinInner() {
  const t = useTranslations("canvas.join")
  const router = useRouter()
  const params = useSearchParams()
  const setGuild = useUIStore((s) => s.setSelectedGuild)

  const link = useMemo(() => readShareLink(params), [params])
  const target = link.target
  const targetKey = target ? `${target.orgId}:${target.workspaceId}:${target.documentId}` : null

  // Only treat a local document as already verified when it explicitly belongs
  // to the link's workspace. Legacy local documents without a `projectId` must
  // still be validated remotely before adopting workspace ownership.
  const localDoc = useArtifactStore((s) => {
    if (!target) return null
    const direct = s.canvasDocuments?.[target.documentId]
    return direct && direct.projectId === target.workspaceId ? direct : null
  })

  const [remoteState, setRemoteState] = useState<RemoteAttemptState | null>(null)

  useEffect(() => {
    if (!target || !targetKey || localDoc) return
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) {
        setRemoteState({ key: targetKey, status: "loading", documentId: null, failure: null })
      }
    })
    void fetchRemoteCanvasDocument(target).then((result) => {
      if (cancelled) return
      if (result.ok) {
        if (
          result.document.workspaceId !== target.workspaceId ||
          (result.document.orgId && result.document.orgId !== target.orgId)
        ) {
          loggers.canvas.info("canvas join: remote document workspace mismatch", {
            documentId: target.documentId,
            expectedWorkspaceId: target.workspaceId,
            actualWorkspaceId: result.document.workspaceId,
          })
          setRemoteState({
            key: targetKey,
            status: "error",
            documentId: null,
            failure: "not-found",
          })
          return
        }
        const upserted = useArtifactStore.getState().upsertRemoteCanvasDocument?.({
          id: result.document.id,
          projectId: result.document.workspaceId,
          title: result.document.title,
          content: result.document.content,
          language: toValidArtifactLanguage(result.document.language),
          updatedAt: toValidDate(result.document.updatedAt),
        })
        setRemoteState({
          key: targetKey,
          status: "resolved",
          documentId: upserted?.id ?? result.document.id,
          failure: null,
        })
      } else {
        loggers.canvas.info("canvas join: document unavailable", {
          documentId: target.documentId,
          reason: result.reason,
        })
        setRemoteState({
          key: targetKey,
          status: "error",
          documentId: null,
          failure: result.reason,
        })
      }
    })
    return () => {
      cancelled = true
    }
  }, [localDoc, target, targetKey])

  const currentRemote = remoteState && remoteState.key === targetKey ? remoteState : null
  const resolvedId =
    localDoc?.id ?? (currentRemote?.status === "resolved" ? currentRemote.documentId : null)

  let status: JoinStatus
  let failure: JoinFailure | null
  if (link.status === "error") {
    status = "error"
    failure = link.failure
  } else if (resolvedId) {
    status = "success"
    failure = null
  } else if (currentRemote?.status === "error") {
    status = "error"
    failure = currentRemote.failure
  } else {
    status = "joining"
    failure = null
  }

  const openCanvas = useCallback(() => {
    if (target?.workspaceId) {
      useProjectStore.getState().setActiveProject?.(target.workspaceId)
    }
    if (resolvedId) useArtifactStore.getState().setActiveCanvas(resolvedId)
    setGuild({ kind: "canvas" })
    router.push("/")
  }, [resolvedId, router, setGuild, target])

  return (
    <div className="flex min-h-svh items-center justify-center p-6">
      <Card className="w-full max-w-md" data-testid="canvas-join-card">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            {status === "success" ? (
              <CheckCircle2 className="size-5 text-emerald-600" />
            ) : status === "joining" ? (
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            ) : (
              <AlertCircle className="size-5 text-destructive" />
            )}
            {status === "success" ? t("success") : status === "joining" ? t("joining") : t("error")}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm text-muted-foreground">
          {link.target && (
            <p>
              {t("documentLabel")}:{" "}
              <Badge variant="outline" className="font-mono text-[11px]">
                {link.target.documentId}
              </Badge>
            </p>
          )}
          {failure && (
            <p className="text-destructive" data-testid="canvas-join-error">
              {t(`failure.${failure}`)}
            </p>
          )}
          <div className="flex gap-2 pt-2">
            {/*
              Only offered on success. It used to be shown for every outcome,
              next to a "Back home" button that did exactly the same thing.
            */}
            {status === "success" && (
              <Button onClick={openCanvas} className="flex-1" data-testid="canvas-join-open">
                {t("openCanvas")}
              </Button>
            )}
            <Button variant="ghost" onClick={() => router.push("/")} className="flex-1">
              {t("home")}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
