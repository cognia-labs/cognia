import type { IssueProjectResource } from "@cognia/plugin-contract/types/issues/index"
import {
  isGithubImportBinding,
  isSyncedResource,
  remoteContainerId,
  remoteContainerOwners,
  resourceKey,
  resourceLabel,
  unownedSyncBindings,
} from "./bindings"

const repo: IssueProjectResource = { kind: "github-repo", repoFullName: "o/r", addedAt: 1 }
const importRepo: IssueProjectResource = { ...repo, sync: { mode: "import" } }
const root: IssueProjectResource = { kind: "workspace-root", rootId: "root-1", addedAt: 1 }
const tasklist: IssueProjectResource = {
  kind: "lark-tasklist",
  adapterId: "cai_1",
  tasklistGuid: "tl-1",
  name: "Team tasks",
  addedAt: 1,
}
const bitable: IssueProjectResource = {
  kind: "lark-bitable",
  adapterId: "cai_1",
  appToken: "app",
  tableId: "tbl",
  name: "Backlog table",
  fieldMap: { title: "Name" },
  addedAt: 1,
}

describe("resourceKey / resourceLabel", () => {
  it("gives every kind a distinct stable key and a printable label", () => {
    const keys = [repo, root, tasklist, bitable].map(resourceKey)
    expect(new Set(keys).size).toBe(4)
    expect(resourceKey(repo)).toBe("github-repo:o/r")
    expect(resourceLabel(repo)).toBe("o/r")
    expect(resourceLabel(root)).toBe("root-1")
    expect(resourceLabel(tasklist)).toBe("Team tasks")
    expect(resourceLabel(bitable)).toBe("Backlog table")
  })
})

describe("classification", () => {
  it("explicitly marks future resource kinds unavailable", () => {
    const future = { kind: "future" } as unknown as IssueProjectResource
    expect(resourceKey(future)).toBe("unavailable")
    expect(resourceLabel(future)).toBe("unavailable")
    expect(isSyncedResource(future)).toBe(false)
  })
  it("knows which resources feed the engine and which repos import", () => {
    expect(isSyncedResource(root)).toBe(false)
    expect(isSyncedResource(repo)).toBe(true)
    expect(isSyncedResource(tasklist)).toBe(true)
    expect(isGithubImportBinding(repo)).toBe(false)
    expect(isGithubImportBinding(importRepo)).toBe(true)
    expect(isGithubImportBinding(tasklist)).toBe(false)
  })
})

describe("remote container ownership", () => {
  const container = (id: string, projectId: string, resources: IssueProjectResource[]) =>
    ({ id, projectId, name: id, resources }) as never

  it("names a remote container whatever the mode, casing or account", () => {
    expect(remoteContainerId({ kind: "github-repo", repoFullName: "O/R", addedAt: 1 })).toBe(
      remoteContainerId(importRepo)
    )
    expect(remoteContainerId({ ...tasklist, adapterId: "other" } as IssueProjectResource)).toBe(
      remoteContainerId(tasklist)
    )
    expect(remoteContainerId(bitable)).toBe("lark-bitable:app:tbl")
    expect(remoteContainerId(root)).toBeUndefined()
  })

  it("gives it to the first bind and reports the others", () => {
    const later = container("a", "w1", [{ ...repo, addedAt: 5 }, tasklist])
    const first = container("b", "w2", [importRepo])
    expect(remoteContainerOwners([later, first]).get(remoteContainerId(repo)!)).toEqual({
      id: "b",
      projectId: "w2",
      name: "b",
    })
    expect(unownedSyncBindings([later, first])).toEqual([
      {
        label: "o/r",
        issueProjectId: "a",
        projectId: "w1",
        owner: { id: "b", projectId: "w2", name: "b" },
      },
    ])
  })

  it("keeps the first bind when a plugin resource, which records no time, sits between", () => {
    const plugin: IssueProjectResource = {
      kind: "plugin",
      providerId: "plugin:acme/tracker",
      schemaVersion: 1,
      config: { project: "a" },
    }
    const later = container("a", "w1", [{ ...repo, addedAt: 5 }])
    const between = container("m", "w1", [plugin])
    const first = container("z", "w2", [repo])
    expect(remoteContainerOwners([later, between, first]).get(remoteContainerId(repo)!)?.id).toBe(
      "z"
    )
  })
})
