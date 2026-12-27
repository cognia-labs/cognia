import type { HeadlessRuntimeContext } from "./types"

/** Arm the triggers of every published workflow. A failure is logged, not thrown. */
export async function armWorkflowTriggers(ctx: HeadlessRuntimeContext): Promise<void> {
  try {
    const { reconcileWorkflowTriggerRegistrations } =
      await import("@/lib/workflow/runtime/reconcile-trigger-registrations")
    await reconcileWorkflowTriggerRegistrations({ log: ctx.log })
  } catch (error) {
    ctx.log(
      "warn",
      `workflow trigger sync failed: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}
