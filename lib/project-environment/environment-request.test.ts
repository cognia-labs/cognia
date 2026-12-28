import {
  HostRequestInvalidError,
  parseEnvironmentDefinitions,
  parseEnvironmentDelete,
  parseEnvironmentList,
  parseEnvironmentSave,
  REQUEST_INVALID_SENTINEL,
} from "./environment-request"

const environment = {
  id: "env",
  projectId: "project",
  name: "Tools",
  isEnabled: true,
  setupScript: { default: "pnpm install", byOs: { windows: "pnpm.cmd install" } },
  actions: [{ id: "test", name: "Test", script: { default: "pnpm test" } }],
  variables: { A: "1" },
  keyringReferences: [{ variable: "TOKEN", keyringRef: "credential" }],
}

const refused = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(HostRequestInvalidError)
    return (error as Error).message
  }
  throw new Error("the request was accepted")
}

it("takes a change as it was sent, without what the RPC layer added", () => {
  expect(
    parseEnvironmentSave({
      environment,
      baseRevision: 3,
      defaultEnvironmentId: null,
      adminLease: "token",
      pairedReader: "owner",
    })
  ).toEqual({ environment, baseRevision: 3, defaultEnvironmentId: null })
  expect(
    parseEnvironmentDelete({ projectId: "project", environmentId: "env", baseRevision: 3 })
  ).toEqual({ projectId: "project", environmentId: "env", baseRevision: 3 })
  expect(parseEnvironmentList({ rootPath: "/repo", pairedReader: "member" })).toEqual({
    rootPath: "/repo",
  })
})

it.each([
  ["no revision at all", { environment }, "baseRevision"],
  ["a revision that was never given out", { environment, baseRevision: 0 }, "baseRevision"],
  [
    "a definition with a field no Host knows",
    { environment: { ...environment, secretValues: { TOKEN: "x" } }, baseRevision: 1 },
    "environment",
  ],
  [
    "a variable that is not text",
    { environment: { ...environment, variables: { A: 1 } }, baseRevision: 1 },
    "environment.variables.A",
  ],
  [
    "a keyring entry with a value next to its name",
    {
      environment: {
        ...environment,
        keyringReferences: [{ variable: "TOKEN", keyringRef: "credential", value: "secret" }],
      },
      baseRevision: 1,
    },
    "environment.keyringReferences.0",
  ],
])("refuses %s and says where", (_what, request, where) => {
  expect(refused(() => parseEnvironmentSave(request))).toMatch(
    new RegExp(`^${REQUEST_INVALID_SENTINEL.replace(/[[\]]/g, "\\$&")} ${where}: `)
  )
})

it("refuses what is no request at all", () => {
  for (const raw of [null, undefined, "env", 1]) {
    expect(refused(() => parseEnvironmentDelete(raw))).toContain(REQUEST_INVALID_SENTINEL)
  }
  expect(refused(() => parseEnvironmentList({ projectId: "" }))).toContain("projectId")
})

it("checks each environment a workspace brings along", () => {
  expect(parseEnvironmentDefinitions([environment])).toEqual([environment])
  expect(
    refused(() => parseEnvironmentDefinitions([environment, { ...environment, name: " " }]))
  ).toContain("1.name")
  expect(
    refused(() => parseEnvironmentDefinitions(Array.from({ length: 101 }, () => environment)))
  ).toContain("request")
})
