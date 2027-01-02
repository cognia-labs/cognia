import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { workflowWriteAuthority } from "@/lib/workflow/remote/write-authority"
import { runAgainBlock, runEnvironment } from "./run-again"

jest.mock("@/lib/workflow/remote/write-authority", () => ({ workflowWriteAuthority: jest.fn() }))
const authority = jest.mocked(workflowWriteAuthority)
beforeEach(() => authority.mockReturnValue("local"))

const run = (environment?: string) =>
  ({ executionBinding: { versionId: "v1", environment } }) as Pick<
    WorkflowRunRow,
    "executionBinding"
  >

it("runs again only what was published, and only where the run is at home", () => {
  expect(runAgainBlock(run())).toBeUndefined()
  expect(runAgainBlock({})).toBe("draft")
  authority.mockReturnValue("host")
  expect(runAgainBlock(run())).toBe("onHost")
})

it("takes a run from before environments were recorded for a production run", () => {
  expect(runEnvironment(run("staging"))).toBe("staging")
  expect(runEnvironment(run())).toBe("production")
  expect(runEnvironment({})).toBe("production")
})
