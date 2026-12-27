import type { WorkflowDependencyLock } from "@cognia/plugin-contract/types/workflow/deployment"

import { dependencyLockFields, lockedVersionIds } from "./locked-versions"

const pin = (versionId: string, dependencyLock?: WorkflowDependencyLock) => ({
  workflowId: `wf_${versionId}`,
  versionId,
  deploymentId: `d_${versionId}`,
  deploymentRevision: 1,
  ...(dependencyLock ? { dependencyLock } : {}),
})

const nested: WorkflowDependencyLock = {
  indexes: {},
  workflows: {
    a: pin("v1", { indexes: {}, workflows: { c: pin("v2") } }),
    b: pin("v2"),
  },
}

it("names every version a lock pins once, at any depth (WF69)", () => {
  expect(lockedVersionIds(nested)).toEqual(["v1", "v2"])
  expect(lockedVersionIds(undefined)).toEqual([])
})

it("stores the pinned ids beside the lock, and nothing for a lock that pins none", () => {
  expect(dependencyLockFields(nested)).toEqual({
    dependencyLock: nested,
    lockedVersionIds: ["v1", "v2"],
  })
  const empty: WorkflowDependencyLock = { indexes: {}, workflows: {} }
  expect(dependencyLockFields(empty)).toEqual({ dependencyLock: empty })
  expect(dependencyLockFields(undefined)).toEqual({})
})
