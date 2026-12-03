"use client"

import { WorkflowApprovalsOpsView } from "@/components/workflow/approvals/approvals-ops-view"

export default function WorkflowApprovalsPage() {
  return (
    <div className="h-full w-full" data-bg-target="canvas">
      <WorkflowApprovalsOpsView />
    </div>
  )
}
