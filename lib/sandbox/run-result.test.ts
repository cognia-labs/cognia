const listeners = new Map<string, (payload: unknown) => void>()
const mockSubscribe = jest.fn(async (event: string, handler: (payload: unknown) => void) => {
  listeners.set(event, handler)
  return () => undefined
})
jest.mock("@/lib/tauri/events", () => ({
  onTauriEvent: (event: string, handler: (payload: unknown) => void) =>
    mockSubscribe(event, handler),
}))

import type { SandboxPlacement } from "@cognia/plugin-contract/types/sandbox/environment-spec"
import { setActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import type { Transport } from "@/lib/tauri/transport-types"

import type { SandboxPlacementOutcome } from "./environment-placement"
import { __resetPlacementReportsForTests } from "./placement-report"
import {
  __resetPlacementWatchForTests,
  onSandboxInstances,
  runResult,
  sandboxInstances,
  watchPlacements,
} from "./run-result"
import {
  __resetSpawnPlacementsForTests,
  pooledSpawnAgentId,
  recordSpawnPlacementDecision,
  withSpawnPlacement,
} from "./spawn-placement-registry"

const placement = (specDigest: string, provider?: string) =>
  ({
    kind: "container",
    spec: { specDigest, projectId: "app" },
    ...(provider && { provider }),
  }) as SandboxPlacement
const placed = (value: SandboxPlacement): SandboxPlacementOutcome => ({
  kind: "placed",
  placement: value,
  notices: [],
})

/** Decide `value` for a run in `cwd` and start the process that serves it. */
function start(value: SandboxPlacement, cwd: string, id = pooledSpawnAgentId("codex", cwd, "x")) {
  recordSpawnPlacementDecision(id, cwd, value)
  withSpawnPlacement({ config: { id, cwd } })
  return id
}
const report = (agentId: string, answer: object) =>
  listeners.get("external-agent://placement")!({ agentId, placement: answer })

const end = (agentId: string, reason: string, endedAtMs: number) =>
  listeners.get("external-agent://sandbox-receipt")!({
    agentId,
    receipt: {
      provider: "local",
      driver: "container",
      requestedAtMs: 1,
      endedAtMs,
      limits: [],
      start: { kind: "cold", prepareMs: 1 },
      usage: { peakMemoryMib: null, cpuMs: null },
      exit: { reason },
      recovery: { files: "workspace", agentSession: "unknown", processes: false },
    },
  })

beforeEach(async () => {
  setActiveRemoteTransport(null)
  __resetSpawnPlacementsForTests()
  __resetPlacementReportsForTests()
  __resetPlacementWatchForTests()
  listeners.clear()
  mockSubscribe.mockClear()
  await watchPlacements()
})

describe("a run that asked for no sandbox, or got no further", () => {
  it.each<[SandboxPlacementOutcome, object]>([
    [{ kind: "off" }, { kind: "process" }],
    [
      { kind: "fallback", code: "sandbox_fallback_pool_disabled", notices: [] },
      { kind: "process", fallback: "sandbox_fallback_pool_disabled" },
    ],
    [
      {
        kind: "refused",
        code: "sandbox_provider_unavailable",
        detail: { provider: "k8s" },
        notices: [],
      },
      { kind: "refused", code: "sandbox_provider_unavailable", detail: { provider: "k8s" } },
    ],
  ])("%j is final without the Host's report", (outcome, result) => {
    expect(runResult(outcome, "codex", "/repo")).toEqual(result)
  })
})

describe("a run that asked for a sandbox", () => {
  const spec = placement("a")

  it("is what the Host reported for its own process", () => {
    expect(runResult(placed(spec), "codex", "/repo")).toEqual({ kind: "starting" })
    const here = start(spec, "/repo")
    const other = start(spec, "/other")
    report(other, { kind: "fallback", code: "sandbox_fallback_daemon_unreachable" })
    expect(runResult(placed(spec), "codex", "/repo")).toEqual({ kind: "starting" })
    report(here, { kind: "sandbox", specDigest: "a", isolationTier: "gvisor" })
    expect(runResult(placed(spec), "codex", "/repo/")).toEqual({ kind: "sandbox", tier: "gvisor" })
    expect(runResult(placed(spec), "codex", "/other")).toEqual({
      kind: "process",
      fallback: "sandbox_fallback_daemon_unreachable",
    })
  })

  it("names the remote provider, and says why a start never ran", () => {
    const remote = placement("a", "k8s")
    const id = start(remote, "/repo")
    report(id, { kind: "waiting", reason: "ledger" })
    expect(runResult(placed(remote), "codex", "/repo")).toEqual({ kind: "starting" })
    report(id, { kind: "sandbox", specDigest: "a", isolationTier: "container", provider: "k8s" })
    expect(runResult(placed(remote), "codex", "/repo")).toEqual({
      kind: "sandbox",
      tier: "container",
      provider: "k8s",
    })
    report(id, { kind: "not_started", code: "sandbox_capacity_timeout" })
    expect(runResult(placed(remote), "codex", "/repo")).toEqual({
      kind: "not_started",
      code: "sandbox_capacity_timeout",
    })
  })

  it("waits for a new report when the process moves to another sandbox", () => {
    const id = start(spec, "/repo", "codex")
    report(id, { kind: "sandbox", specDigest: "a", isolationTier: "container" })
    const next = placement("b")
    expect(runResult(placed(next), "codex", "/repo")).toEqual({ kind: "starting" })
    start(next, "/repo", "codex")
    expect(runResult(placed(next), "codex", "/repo")).toEqual({ kind: "starting" })
    report(id, { kind: "sandbox", specDigest: "b", isolationTier: "container" })
    expect(runResult(placed(next), "codex", "/repo")).toEqual({
      kind: "sandbox",
      tier: "container",
    })
  })

  it("finds an isolated instance, which works in its agent's directory", () => {
    const id = start(spec, "/agent-home", "codex:iso:key")
    report(id, { kind: "sandbox", specDigest: "a", isolationTier: "container" })
    expect(runResult(placed(spec), "codex", "/repo")).toMatchObject({ kind: "sandbox" })
    // `codex-2` is another agent, not an instance of this one.
    expect(runResult(placed(spec), "code", "/repo")).toEqual({ kind: "starting" })
  })
})

describe("a project's sandboxes", () => {
  const sandbox = (specDigest: string) => ({ kind: "sandbox", specDigest })

  it("are none before one started here", () => {
    expect(sandboxInstances("app")).toEqual({ running: 0, outdated: 0, waiting: 0 })
  })

  it("count what runs, what runs with other settings, and what waits", () => {
    report(start(placement("a"), "/repo"), sandbox("a"))
    report(start(placement("b"), "/worktree"), sandbox("b"))
    report(start(placement("a"), "/other"), { kind: "waiting", reason: "ledger" })
    report(start(placement("a"), "/host"), {
      kind: "fallback",
      code: "sandbox_fallback_daemon_unreachable",
    })
    expect(sandboxInstances("app", "a")).toEqual({ running: 2, outdated: 1, waiting: 1 })
    // Without a next run in a sandbox there is nothing to differ from.
    expect(sandboxInstances("app")).toEqual({ running: 2, outdated: 0, waiting: 1 })
    expect(sandboxInstances("another")).toEqual({ running: 0, outdated: 0, waiting: 0 })
  })

  it("tell when one starts and when one ends", () => {
    const changed = jest.fn()
    const stop = onSandboxInstances(changed)
    const id = start(placement("a"), "/repo")
    report(id, sandbox("a"))
    expect(changed).toHaveBeenCalledTimes(1)
    end(id, "completed", 5)
    expect(changed).toHaveBeenCalledTimes(2)
    stop()
    report(id, sandbox("a"))
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it("say how the last one ended until one runs again", () => {
    const first = start(placement("a"), "/repo")
    const second = start(placement("a"), "/worktree")
    report(first, sandbox("a"))
    report(second, sandbox("a"))
    end(first, "oom_killed", 20)
    expect(sandboxInstances("app")).toEqual({ running: 1, outdated: 0, waiting: 0 })
    end(second, "idle_reclaimed", 10)
    expect(sandboxInstances("app")).toEqual({
      running: 0,
      outdated: 0,
      waiting: 0,
      last: { reason: "oom_killed", endedAtMs: 20 },
    })
    report(first, sandbox("a"))
    expect(sandboxInstances("app")).toEqual({ running: 1, outdated: 0, waiting: 0 })
  })
})

describe("watching", () => {
  it("listens once, and again after a failure", async () => {
    await watchPlacements()
    expect(mockSubscribe.mock.calls.map(([event]) => event)).toEqual([
      "external-agent://placement",
      "external-agent://sandbox-receipt",
    ])
    __resetPlacementWatchForTests()
    mockSubscribe.mockRejectedValueOnce(new Error("offline"))
    await expect(watchPlacements()).rejects.toThrow("offline")
    mockSubscribe.mockClear()
    await watchPlacements()
    expect(mockSubscribe).toHaveBeenCalledTimes(2)
  })

  it("keeps a report under the Host that sent it", () => {
    const spec = placement("a")
    const remote = { call: jest.fn(), subscribe: () => () => undefined } as unknown as Transport
    setActiveRemoteTransport(remote)
    const id = start(spec, "/repo")
    report(id, { kind: "sandbox", specDigest: "a", isolationTier: "vm" })
    expect(runResult(placed(spec), "codex", "/repo")).toEqual({ kind: "sandbox", tier: "vm" })
    setActiveRemoteTransport(null)
    start(spec, "/repo")
    expect(runResult(placed(spec), "codex", "/repo")).toEqual({ kind: "starting" })
  })
})
