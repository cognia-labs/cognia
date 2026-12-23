"use client"

/**
 * `/workflows` on a phone. `?approval=` and `?form=` name the request a tapped
 * notification was about (`lib/workflow/runs/workflow-push-tap.ts`).
 */

import { Suspense } from "react"
import { useSearchParams } from "next/navigation"

import { WORKFLOW_REQUEST_PARAMS } from "@/lib/workflow/runs/workflow-push-tap"
import { WorkflowList } from "./workflow-list"

function LinkedWorkflowList() {
  const params = useSearchParams()
  return (
    <WorkflowList
      linkedApprovalId={params.get(WORKFLOW_REQUEST_PARAMS.approval) || undefined}
      linkedFormId={params.get(WORKFLOW_REQUEST_PARAMS.form) || undefined}
    />
  )
}

export function WorkflowListRoute() {
  return (
    <Suspense fallback={null}>
      <LinkedWorkflowList />
    </Suspense>
  )
}
