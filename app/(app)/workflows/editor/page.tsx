"use client"

/**
 * /workflows/editor?id=… — full-screen visual workflow editor.
 * /workflows/editor?playbook=<skillId> — open a skill as a workflow first
 * (ADR-0254 §2); the opener then replaces the URL with the workflow's `?id=`.
 *
 * Static route (no dynamic segment) so Next's `output: "export"` always emits
 * a physical HTML file; the runtime workflow id arrives via the query string.
 * Replaces the old `/workflows/[id]` dynamic route, which could not be served
 * for runtime-created ids in the Tauri static export (the asset fallback chain
 * served the root index.html and rendered the home page instead).
 */

import RouteBody from "./route-body"
import { Suspense, useEffect, useState } from "react"
import { notFound, useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { Skeleton } from "@/components/ui/skeleton"
import { PlaybookWorkflowOpener } from "@/components/workflow/editor/playbook-workflow-opener"
import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import { loadFreshWorkflow } from "@/lib/playbooks/derived-workflow"
import { viewReadiness } from "@/lib/perf/view-readiness"
import { readUnsavedEdits, type WorkflowUnsavedEditsRow } from "@/lib/workflow/editor/unsaved-edits"
import type { WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

function WorkflowEditorInner() {
  const router = useRouter()
  const tPlaybook = useTranslations("workflows.playbook")
  // Toasts read the latest translator without re-running the load effect.
  const warnSourceUnavailable = useStableCallback((skillId: string) =>
    toast.warning(tPlaybook("sourceUnavailable", { skillId }))
  )
  const reportLoadFailure = useStableCallback((error: unknown) =>
    toast.error(
      tPlaybook("loadFailed", { error: error instanceof Error ? error.message : String(error) })
    )
  )
  const searchParams = useSearchParams()
  const id = searchParams.get("id")
  const [loaded, setLoaded] = useState<{
    id: string
    workflow: WorkflowRow | null
    unsavedEdits?: WorkflowUnsavedEditsRow
    onReady?: () => void
  }>()

  // `?template=<id>` (Discover's "Open" on a workflow template): captured once
  // for the editor to open that template's slot form, then dropped from the
  // URL so a reload returns to the plain workflow.
  const templateParam = searchParams.get("template")
  const reproParam = searchParams.get("repro")
  const [initialTemplateId] = useState(templateParam ?? undefined)
  const [initialReproRunId] = useState(reproParam ?? undefined)
  useEffect(() => {
    if ((!templateParam && !reproParam) || !id) return
    router.replace(`/workflows/editor?id=${encodeURIComponent(id)}`, { scroll: false })
  }, [templateParam, reproParam, id, router])

  useEffect(() => {
    if (!id) return
    let cancelled = false
    const readiness = viewReadiness.begin("workflow", "open")
    // A bookmark or library link to a playbook-derived workflow must open the
    // graph its playbook compiles to today, not the copy stored when someone
    // last went through "Open as workflow" (ADR-0254 §2).
    Promise.all([loadFreshWorkflow(id), readUnsavedEdits(id)])
      .then(([fresh, unsavedEdits]) => {
        if (cancelled) return
        if (fresh.status === "not-found") {
          readiness.settle("error")
          return setLoaded({ id, workflow: null })
        }
        if (fresh.status === "source-unavailable") {
          warnSourceUnavailable(fresh.workflow.derivedFrom?.skillId ?? fresh.workflow.id)
        }
        setLoaded({
          id,
          workflow: fresh.workflow,
          unsavedEdits,
          onReady: () => readiness.settle("ready"),
        })
      })
      .catch((err) => {
        if (cancelled) return
        readiness.settle("error", { waitForFrame: false })
        reportLoadFailure(err)
        setLoaded({ id, workflow: null })
      })
    return () => {
      cancelled = true
      readiness.settle("cancelled", { waitForFrame: false })
    }
  }, [id, warnSourceUnavailable, reportLoadFailure])

  const playbookSkillId = searchParams.get("playbook")
  if (!id && playbookSkillId) {
    return <PlaybookWorkflowOpener skillId={playbookSkillId} />
  }

  // No `?id=` → treat as not-found synchronously (no Dexie round-trip). Kept in
  // the render path rather than the effect to avoid a setState-in-effect.
  if (!id) {
    notFound()
  }

  if (loaded?.id !== id) {
    return <EditorLoadingSkeleton />
  }

  if (loaded.workflow === null) {
    notFound()
  }

  return (
    <RouteBody
      workflow={loaded.workflow}
      onReady={loaded.onReady}
      initialTemplateId={initialTemplateId}
      initialReproRunId={initialReproRunId}
      unsavedEdits={loaded.unsavedEdits}
    />
  )
}

function EditorLoadingSkeleton() {
  return (
    <div className="flex h-full w-full flex-col">
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <Skeleton className="size-8" />
        <Skeleton className="h-8 w-48" />
        <div className="ml-auto flex gap-2">
          <Skeleton className="h-8 w-8" />
          <Skeleton className="h-8 w-16" />
          <Skeleton className="h-8 w-16" />
        </div>
      </div>
      <div className="flex-1 bg-muted/20" />
    </div>
  )
}

export default function WorkflowEditorPage() {
  return (
    <Suspense fallback={<EditorLoadingSkeleton />}>
      <WorkflowEditorInner />
    </Suspense>
  )
}
