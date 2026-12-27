"use client"

import { WorkflowEditorCanvas } from "@/components/workflow/editor/canvas"
import { UnsavedEdits } from "@/components/workflow/editor/unsaved-edits"
import { MobileWorkflowEditor } from "@/components/mobile/workflow/editor/mobile-workflow-editor"
import {
  useWorkflowEditorStore,
  type WorkflowEditorSeed,
} from "@/hooks/workflow/use-workflow-editor-store"
import { useIsMobile } from "@/hooks/ui/use-mobile"

export interface RouteBodyProps extends WorkflowEditorSeed {
  onReady?: () => void
}
export default function RouteBody({ onReady, ...seed }: RouteBodyProps) {
  const store = useWorkflowEditorStore(seed)
  const compact = useIsMobile()
  return (
    <>
      <UnsavedEdits key={seed.workflow.id} store={store} edits={seed.unsavedEdits} />
      {compact ? (
        <div className="min-h-0 w-full flex-1 overflow-hidden">
          <MobileWorkflowEditor store={store} onReady={onReady} />
        </div>
      ) : (
        <div className="h-full w-full overflow-hidden" data-bg-target="canvas">
          <WorkflowEditorCanvas store={store} onReady={onReady} />
        </div>
      )}
    </>
  )
}
