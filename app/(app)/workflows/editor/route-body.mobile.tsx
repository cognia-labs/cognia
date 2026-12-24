"use client"

import { MobileWorkflowEditor } from "@/components/mobile/workflow/editor/mobile-workflow-editor"
import { useWorkflowEditorStore } from "@/hooks/workflow/use-workflow-editor-store"
import type { RouteBodyProps } from "./route-body"

export default function RouteBody({ onReady, ...seed }: RouteBodyProps) {
  const store = useWorkflowEditorStore(seed)
  return (
    <div className="min-h-0 w-full flex-1 overflow-hidden">
      <MobileWorkflowEditor store={store} onReady={onReady} />
    </div>
  )
}
