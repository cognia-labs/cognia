const deliver = jest.fn(async (_request: unknown): Promise<unknown> => ({ delivered: true }))
jest.mock("./delivery/live", () => ({ deliver: (request: unknown) => deliver(request) }))
jest.mock("@/lib/db/workflows", () => ({
  getWorkflow: async (id: string) => (id === "w1" ? { name: "Nightly" } : undefined),
}))

import { getExecutor } from "@/lib/workflow/nodes/registry"
import { workflowNodeKinds } from "./workflow-nodes"

const run = (params: Record<string, unknown>, workflowId = "w1") =>
  getExecutor("action.pet.deliver", 1)!.execute({ params, workflowId } as never)

describe("action.pet.deliver", () => {
  it("delivers under the workflow's name", async () => {
    expect(workflowNodeKinds).toEqual(["action.pet.deliver"])
    await expect(run({ text: " done ", title: "", link: "https://e.org" })).resolves.toEqual({
      output: { delivered: true },
    })
    expect(deliver).toHaveBeenCalledWith({
      source: { kind: "workflow", id: "w1", name: "Nightly" },
      text: "done",
      link: "https://e.org",
    })
    await run({ text: "x" }, "gone")
    expect(deliver).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: { kind: "workflow", id: "gone", name: "gone" } })
    )
  })

  it("reports a refusal instead of failing, and is never retried", async () => {
    deliver.mockResolvedValueOnce({ delivered: false, reason: "cap" })
    await expect(run({ text: "x" })).resolves.toEqual({
      output: { delivered: false, reason: "cap" },
    })
    await expect(run({ text: "  " })).rejects.toThrow("requires 'text'")
    expect(getExecutor("action.pet.deliver", 1)!.retryable).toBe(false)
  })
})
