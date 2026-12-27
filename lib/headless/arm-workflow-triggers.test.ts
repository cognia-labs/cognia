/** @jest-environment node */
import { reconcileWorkflowTriggerRegistrations } from "@/lib/workflow/runtime/reconcile-trigger-registrations"
import { armWorkflowTriggers } from "./arm-workflow-triggers"
import type { HeadlessRuntimeContext } from "./types"

jest.mock("@/lib/workflow/runtime/reconcile-trigger-registrations", () => ({
  reconcileWorkflowTriggerRegistrations: jest.fn(async () => undefined),
}))

it("arms the published triggers and only logs when that fails", async () => {
  const log = jest.fn()
  const ctx = { log } as unknown as HeadlessRuntimeContext
  await armWorkflowTriggers(ctx)
  expect(reconcileWorkflowTriggerRegistrations).toHaveBeenCalledWith({ log })
  expect(log).not.toHaveBeenCalled()
  jest.mocked(reconcileWorkflowTriggerRegistrations).mockRejectedValueOnce(new Error("busy"))
  await expect(armWorkflowTriggers(ctx)).resolves.toBeUndefined()
  expect(log).toHaveBeenCalledWith("warn", "workflow trigger sync failed: busy")
})
