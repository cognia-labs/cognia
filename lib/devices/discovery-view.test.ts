import type {
  DiscoveryOverview,
  DiscoveryRecords,
  DiscoveryRecordView,
  DiscoverySource,
} from "@/lib/plugin/discovery/protocol"

import {
  groupFound,
  originLabels,
  readKeyOf,
  serviceOrigin,
  sourceStatus,
  type KnownHere,
  type ReadState,
} from "./discovery-view"

const source = (id: string, change: Partial<DiscoverySource> = {}): DiscoverySource => ({
  pluginId: "demo",
  pluginName: "Demo",
  declarationId: "tool",
  endpointId: id,
  kind: "program",
  label: id,
  target: "/bin/tool",
  state: "ready",
  isThisHost: true,
  reads: [
    { sourceId: "s", readId: "all", label: "All", records: [], contactsOtherMachines: false },
  ],
  actions: [],
  ...change,
})
const overview = (...sources: DiscoverySource[]): DiscoveryOverview => ({
  platform: "macos",
  supported: true,
  kinds: [],
  sources,
})
const answer = (
  records: DiscoveryRecordView[],
  change: Partial<DiscoveryRecords> = {}
): ReadState => ({ loading: false, answer: { records, complete: true, readAt: 10, ...change } })
const states = (...all: [DiscoverySource, ReadState][]) =>
  new Map(all.map(([of, state]) => [readKeyOf(of, of.reads[0]), state]))
const nobody: KnownHere = { modelOrigins: new Set(), sshHosts: [] }

const worktree = (path: string, change: object = {}): DiscoveryRecordView => ({
  id: path,
  name: path.split("/").pop()!,
  kind: "worktree",
  path,
  place: "this-host",
  ...change,
})

describe("groupFound", () => {
  it("shows a folder that two tools know once, with the actions of both", () => {
    const action = { sourceId: "s", actionId: "stop", label: "Stop", risk: "write" as const }
    const one = source("one", { actions: [{ ...action, records: ["worktree"] }] })
    const two = source("two", { actions: [{ ...action, records: ["project"] }] })
    const groups = groupFound(
      overview(one, two),
      states(
        [one, answer([worktree("/w/a", { branch: "fix/a" }), worktree("/w/b")])],
        [two, answer([{ id: "p", name: "A", kind: "project", path: "/w/a", place: "this-host" }])]
      ),
      nobody
    )
    expect(groups.folders.map(({ path }) => path)).toEqual(["/w/a", "/w/b"])
    const [merged] = groups.folders
    expect(originLabels(merged)).toEqual(["one", "two"])
    expect(merged.branch).toBe("fix/a")
    expect(merged.origins.map(({ actions }) => actions.length)).toEqual([1, 1])
  })

  it("keeps the same path on another machine apart", () => {
    const one = source("one")
    const two = source("two")
    const { folders } = groupFound(
      overview(one, two),
      states(
        [one, answer([worktree("/w/a")])],
        [two, answer([worktree("/w/a", { place: "another-host" })])]
      ),
      nobody
    )
    expect(folders.map(({ place }) => place)).toEqual(["this-host", "another-host"])
  })

  it("folds away what Cognia uses already", () => {
    const local = source("local", { kind: "http", target: "http://localhost:11434" })
    const tool = source("tool")
    const service: DiscoveryRecordView = { id: "m", name: "Ollama", kind: "service", models: [] }
    const groups = groupFound(
      overview(local, tool),
      states(
        [local, answer([service])],
        [
          tool,
          answer([
            worktree("/w/a", { workspaceId: "w1" }),
            { id: "h", name: "Build", kind: "host", sshAlias: "build-mac" },
            { id: "x", name: "Other", kind: "host", sshAlias: "other" },
            { id: "n", name: "No alias", kind: "host" },
            { id: "e", name: "Second", kind: "environment", platform: "linux" },
          ]),
        ]
      ),
      {
        modelOrigins: new Set(["http://127.0.0.1:11434"]),
        sshHosts: [{ id: "ssh-1", name: "Build box", host: "build-mac" }],
      }
    )
    expect(groups.inUse.map(({ name }) => name)).toEqual(["Ollama", "a", "Build"])
    expect(groups.inUse[2]).toMatchObject({ sshHostId: "ssh-1" })
    expect(groups.hosts.map(({ name }) => name)).toEqual(["Other", "No alias", "Second"])
    expect(groups.services).toEqual([])
    expect(groups.folders).toEqual([])
  })

  it("gives a service an address only from a source that is one", () => {
    const record: DiscoveryRecordView = { id: "m", name: "M", kind: "service", models: ["a"] }
    const http = source("http", { kind: "http", target: "http://10.0.0.2:8000" })
    const program = source("program")
    const { services } = groupFound(
      overview(http, program),
      states([http, answer([record])], [program, answer([record])]),
      nobody
    )
    expect(services.map(({ address }) => address)).toEqual(["http://10.0.0.2:8000", undefined])
  })
})

it("treats the names of the loopback as one address", () => {
  const origin = "http://127.0.0.1:11434"
  expect(serviceOrigin("http://localhost:11434/v1")).toBe(origin)
  expect(serviceOrigin("http://[::1]:11434")).toBe(origin)
  expect(serviceOrigin("http://192.168.1.2:11434/")).toBe("http://192.168.1.2:11434")
  expect(serviceOrigin("nothing")).toBeNull()
  expect(serviceOrigin("file:///etc")).toBeNull()
  expect(serviceOrigin(undefined)).toBeNull()
})

describe("sourceStatus", () => {
  const one = source("one")
  const of = (state: ReadState, from = one) => sourceStatus(from, states([from, state]))

  it("says how the last read went", () => {
    expect(of({ loading: true })).toEqual({ code: "reading" })
    expect(of(answer([], { toolVersion: "1.2" }))).toEqual({
      code: "read",
      readAt: 10,
      toolVersion: "1.2",
    })
    expect(of(answer([], { complete: false })).code).toBe("partial")
    expect(of({ loading: false, failed: true })).toEqual({ code: "host-failed", remedy: "retry" })
    expect(sourceStatus(one, new Map())).toEqual({ code: "on-request" })
  })

  it("names one step for each failure, and keeps the time of the last success", () => {
    expect(of(answer([], { failure: { code: "not-running" } }))).toEqual({
      code: "not-running",
      remedy: "retry",
      readAt: 10,
    })
    const old = { code: "unsupported-version", minimumVersion: "1.4" } as const
    expect(of(answer([], { failure: old }))).toMatchObject({ ...old, remedy: "retry" })
    const denied = answer([], { failure: { code: "access-denied" } })
    expect(of(denied).remedy).toBe("retry")
    expect(of(denied, source("m", { kind: "mcp" })).remedy).toBe("sign-in")
    expect(of(denied, source("h", { kind: "http" })).remedy).toBe("model-settings")
  })

  it("puts the state of the endpoint before any read", () => {
    const state = (value: DiscoverySource["state"]) =>
      sourceStatus(source("one", { state: value }), new Map())
    expect(state("missing")).toEqual({ code: "program-missing", remedy: "choose-again" })
    expect(state("needs-confirmation")).toEqual({
      code: "confirmation-required",
      remedy: "confirm",
    })
    expect(state("sign-in-required")).toEqual({ code: "sign-in-required", remedy: "sign-in" })
  })
})
