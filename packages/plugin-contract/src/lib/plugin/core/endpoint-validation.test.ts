import { validateDiscoverySources, validateEndpoints } from "./endpoint-validation"

type Manifest = Parameters<typeof validateEndpoints>[0]

function codes(check: typeof validateEndpoints, manifest: Manifest): string[] {
  const found: string[] = []
  check(manifest, (field, code) => found.push(`${field} ${code.replace(/^manifest\.\w+\./, "")}`))
  return found
}

const program = {
  id: "cli",
  label: "Tool",
  kind: "program",
  program: { macos: "tool", linux: "tool-cli" },
}
const http = {
  id: "server",
  label: "Server",
  kind: "http",
  requests: [{ method: "GET", path: "/v1/models", risk: "read" }],
  suggestedPorts: [11434],
}
const mcp = {
  id: "service",
  label: "Service",
  kind: "mcp",
  tools: [{ name: "list", risk: "read" }],
  scopes: ["read"],
}
const requires = { binaries: [{ name: "tool" }, { name: "tool-cli" }] }
const permissions = ["endpoint:program", "endpoint:http", "endpoint:mcp"]
const source = {
  id: "tool",
  label: "Tool",
  endpoint: "cli",
  minimumToolVersion: "1.4",
  entry: "dist/index.js",
  export: "create",
  reads: [{ id: "worktrees", label: "Worktrees", records: ["worktree", "project"] }],
  actions: [{ id: "open", label: "Open", records: ["worktree"], risk: "write" }],
}

describe("validateEndpoints", () => {
  it("accepts one endpoint of each kind", () => {
    expect(
      codes(validateEndpoints, { endpoints: [program, http, mcp], requires, permissions })
    ).toEqual([])
  })

  it("asks for the permission of each kind once", () => {
    const second = { ...http, id: "server-2" }
    expect(codes(validateEndpoints, { endpoints: [http, second], permissions: [] })).toEqual([
      "permissions permission.missing",
    ])
  })

  it("ties a program to requires.binaries", () => {
    const manifest = {
      endpoints: [program],
      permissions,
      requires: { binaries: [{ name: "tool" }] },
    }
    expect(codes(validateEndpoints, manifest)).toEqual([
      "endpoints[0].program.linux program.undeclared",
    ])
  })

  it.each([
    [{ ...program, program: { beos: "tool" } }, "endpoints[0].program.beos platform.unknown"],
    [{ ...program, program: {} }, "endpoints[0].program program.invalid"],
    [{ ...http, requests: [] }, "endpoints[0].requests requests.empty"],
    [{ ...http, requests: undefined }, "endpoints[0].requests invalid"],
    [
      { ...http, requests: [{ method: "DELETE", path: "/x", risk: "read" }] },
      "endpoints[0].requests[0].method method.invalid",
    ],
    [
      { ...http, requests: [{ method: "GET", path: "x", risk: "read" }] },
      "endpoints[0].requests[0].path path.invalid",
    ],
    [
      { ...http, requests: [{ method: "GET", path: "/x" }] },
      "endpoints[0].requests[0].risk risk.invalid",
    ],
    [{ ...http, suggestedPorts: [0] }, "endpoints[0].suggestedPorts ports.invalid"],
    [{ ...mcp, tools: [{ name: "", risk: "read" }] }, "endpoints[0].tools[0].name tool.invalid"],
    [{ ...mcp, scopes: [1] }, "endpoints[0].scopes scopes.invalid"],
    [{ ...mcp, id: "a/b" }, "endpoints[0].id id.invalid"],
    [{ ...mcp, label: "" }, "endpoints[0].label label.missing"],
    [{ ...mcp, kind: "ssh" }, "endpoints[0].kind kind.invalid"],
    ["mcp", "endpoints[0] entry.invalid"],
  ])("refuses %j", (endpoint, problem) => {
    expect(codes(validateEndpoints, { endpoints: [endpoint], requires, permissions })).toEqual([
      problem,
    ])
  })

  it("refuses a repeated id and a list that is none", () => {
    expect(codes(validateEndpoints, { endpoints: [http, http], permissions })).toEqual([
      "endpoints[1].id id.duplicate",
    ])
    expect(codes(validateEndpoints, { endpoints: {}, permissions })).toEqual(["endpoints invalid"])
  })
})

describe("validateDiscoverySources", () => {
  const check = (change: object) =>
    codes(validateDiscoverySources, {
      endpoints: [program],
      discoverySources: [{ ...source, ...change }],
    })

  it("accepts a source with reads and actions", () => {
    expect(check({})).toEqual([])
    expect(check({ actions: undefined, minimumToolVersion: undefined })).toEqual([])
  })

  it.each([
    [{ endpoint: "other" }, "discoverySources[0].endpoint endpoint.unknown"],
    [{ backend: "python" }, "discoverySources[0].backend backend.unsupported"],
    [{ minimumToolVersion: "latest" }, "discoverySources[0].minimumToolVersion version.invalid"],
    [{ reads: [] }, "discoverySources[0].reads reads.empty"],
    [
      { reads: [{ id: "a", label: "A", records: ["device"] }] },
      "discoverySources[0].reads[0].records records.invalid",
    ],
    [
      { actions: [{ id: "a", label: "A", records: ["host"], risk: "low" }] },
      "discoverySources[0].actions[0].risk risk.invalid",
    ],
  ])("refuses %j", (change, problem) => {
    expect(check(change)).toEqual([problem])
  })
})
