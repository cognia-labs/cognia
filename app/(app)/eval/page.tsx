"use client"

import { Suspense } from "react"
import { useSearchParams } from "next/navigation"

import { EvalWorkspace } from "@/components/eval/eval-workspace"
import { OnlineEvalPanel } from "@/components/eval/online-eval-panel"
import { EvalLabWorkspace } from "@/components/eval/eval-lab-workspace"
import { isEvalLabEnabled } from "@/lib/ai/eval/feature-flags"

/**
 * Dedicated full-page Agent evaluation route. Hosts the eval workspace
 * (datasets/runs dashboard + trace-analysis panel). Data lives in Dexie, so it
 * works in the browser and on desktop; runs need the sidecar to drive tools.
 *
 * `?dataset=<id>` opens that dataset (the twin persona tab links here after
 * generating a benchmark). `?project=<id>` opens a saved Eval Lab project (a
 * Prompt Center slot comparison creates one and links here); the default
 * workspace has no projects and ignores it. `useSearchParams` needs the
 * Suspense boundary.
 */
export default function EvalPage() {
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col" data-bg-target="chat">
      <Suspense fallback={null}>
        <EvalPageBody />
      </Suspense>
    </div>
  )
}

function EvalPageBody() {
  const params = useSearchParams()
  const datasetId = params.get("dataset") ?? undefined
  const projectId = params.get("project") ?? undefined
  // Keyed so a second `?dataset=` or `?project=` link while the page is open
  // still selects.
  return isEvalLabEnabled() ? (
    <>
      <OnlineEvalPanel />
      <EvalLabWorkspace
        key={`${datasetId ?? ""}:${projectId ?? ""}`}
        initialDatasetId={datasetId}
        initialProjectId={projectId}
      />
    </>
  ) : (
    <EvalWorkspace key={datasetId} initialDatasetId={datasetId} />
  )
}
