import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

import { ENVIRONMENT_FIELDS, environmentDifferences } from "./environment-differences"
import { FOLLOWS_HOST } from "./runtime-selection"

const environment: ProjectEnvironment = {
  id: "env",
  projectId: "project",
  name: "Tools",
  isEnabled: true,
  setupScript: { default: "pnpm install" },
  actions: [],
  variables: { A: "1", B: "2" },
  keyringReferences: [],
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
}

it("finds nothing in what no one decides, nor in how it is written down", () => {
  expect(
    environmentDifferences(environment, {
      ...environment,
      ...{ revision: 9, updatedAt: 99 },
      setupScript: { default: "pnpm install", byOs: {} },
      variables: { B: "2", A: "1" },
      setupReuse: undefined,
      policy: { requiredRuntimeCapabilities: [] },
    })
  ).toEqual([])
})

it("names each differing part, in the editor's order", () => {
  expect(
    environmentDifferences(environment, {
      ...environment,
      policy: { requiredRuntimeCapabilities: [], network: "off" },
      variables: { A: "1" },
      isEnabled: false,
      name: "Other",
    })
  ).toEqual(["name", "isEnabled", "variables", "policy"])
})

it("reads no run location as the one it stands for, whenever that was chosen", () => {
  const follows = { ...environment, runtime: { ...FOLLOWS_HOST, updatedAt: 5 } }
  const process = { ...FOLLOWS_HOST, target: { kind: "process" as const } }
  expect(environmentDifferences(environment, follows)).toEqual([])
  expect(environmentDifferences(follows, { ...environment, runtime: process })).toEqual(["runtime"])
})

it("keeps an empty string and the order of a list", () => {
  const action = (id: string) => ({ id, name: id, script: { default: "" } })
  expect(
    environmentDifferences(
      { ...environment, variables: { A: "" }, actions: [action("one"), action("two")] },
      { ...environment, variables: {}, actions: [action("two"), action("one")] }
    )
  ).toEqual(["variables", "actions"])
})

it("covers every part of an environment that a person can change", () => {
  const kept = ["id", "projectId", "revision", "createdAt", "updatedAt"]
  const complete: Required<ProjectEnvironment> = {
    ...environment,
    policy: { requiredRuntimeCapabilities: [] },
    runtime: { kind: "devcontainer" } as never,
    setupReuse: { enabled: false, inputs: [], outputs: [] },
    bootstrapAgent: {} as never,
  }
  expect(Object.keys(complete).sort()).toEqual([...kept, ...ENVIRONMENT_FIELDS].sort())
})
