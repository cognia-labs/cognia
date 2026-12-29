import {
  __resetSpawnPlacementsForTests,
  acquireSpawnToolHostLeases,
  clearAllSpawnPlacementsForHostSwitch,
  clearSpawnPlacement,
  holdPersonSpawn,
  holdSpawnRun,
  pendingSpawnPlacementIds,
  placementIdentity,
  pooledSpawnAgentId,
  recordSpawnPlacementDecision,
  registerSpawnPlacement,
  runsInSandbox,
  spawnOriginFor,
  spawnedPlacementDigest,
  spawnedPlacementDigestIn,
  spawnPlacementFor,
  spawnRunFor,
  withSpawnOrigin,
  withSpawnPlacement,
} from "./spawn-placement-registry"
import type {
  EnvironmentSpec,
  RemoteWorkspaceSource,
  SandboxPlacement,
} from "@cognia/plugin-contract/types/sandbox/environment-spec"

const DIGEST = `sha256:${"a".repeat(64)}`

function placement(projectId = "prj1", specDigest = "b".repeat(64)): SandboxPlacement {
  const spec: EnvironmentSpec = {
    version: 1,
    specDigest,
    projectId,
    source: { kind: "deployment-default", catalogEntryId: "default" },
    image: { registry: "ghcr.io", repository: "acme/dev", digest: DIGEST },
    bundle: { digest: DIGEST, releaseTag: "v1", pinned: false },
    isolation: { minimum: "container" },
    sizeClassId: "small",
    lifecycle: "persistent",
    user: {},
    containerEnv: {},
    lifecycleCommands: {},
    forwardPorts: [],
    egress: { tier: "allowlist", presetIds: [], approvedDomains: [] },
  }
  return { kind: "container", spec, isolationMandatory: false }
}

const sandboxOf = (args: Record<string, unknown>) =>
  (args.config as { sandbox?: SandboxPlacement }).sandbox

beforeEach(() => {
  __resetSpawnPlacementsForTests()
})

describe("turn-owned plugin leases", () => {
  it("keeps concurrent sessions attached and restores the selected placement after both end", () => {
    const selected = placement()
    registerSpawnPlacement("agent", selected)
    const first = acquireSpawnToolHostLeases("agent", ["shared", "first"])
    const second = acquireSpawnToolHostLeases("agent", ["shared", "second"])
    first()
    first()
    expect(spawnPlacementFor("agent")?.hostedToolHostLeaseIds).toEqual(["shared", "second"])
    expect(
      sandboxOf(withSpawnPlacement({ config: { id: "agent:session" } }))?.hostedToolHostLeaseIds
    ).toEqual(["shared", "second"])
    second()
    expect(spawnPlacementFor("agent")).toBe(selected)
  })

  it.each([true, false])(
    "does not restore an environment after replacement or removal (%s)",
    (replace) => {
      registerSpawnPlacement("agent", placement())
      const release = acquireSpawnToolHostLeases("agent", ["old"])
      const next = placement("next")
      if (replace) registerSpawnPlacement("agent", next)
      else clearSpawnPlacement("agent")
      release()
      expect(spawnPlacementFor("agent")).toBe(replace ? next : undefined)
    }
  )
})

describe("the current placement", () => {
  it("is what a later spawn of the agent reads", () => {
    const current = placement()
    registerSpawnPlacement("agent-1", current)
    expect(pendingSpawnPlacementIds()).toEqual(["agent-1"])
    expect(spawnPlacementFor("agent-1")).toBe(current)
  })

  it("is forgotten once a resolution no longer places the agent", () => {
    registerSpawnPlacement("agent-1", placement())
    clearSpawnPlacement("agent-1")
    expect(spawnPlacementFor("agent-1")).toBeUndefined()
    expect(pendingSpawnPlacementIds()).toEqual([])
  })

  it("follows the newest resolution", () => {
    registerSpawnPlacement("agent-1", placement("old"))
    const newer = placement("new")
    registerSpawnPlacement("agent-1", newer)
    expect(spawnPlacementFor("agent-1")).toBe(newer)
  })
})

describe("withSpawnPlacement", () => {
  // Q39. Not "an equal object": the SAME object, so nothing downstream can
  // serialize a reordered or extended payload on a deployment that never
  // enabled runtime environments.
  it("returns the caller's own arguments when nothing was ever placed", () => {
    const args = { config: { id: "agent-1", command: "codex" } }
    expect(withSpawnPlacement(args)).toBe(args)
    // …and records nothing on that path.
    expect(spawnedPlacementDigest("agent-1")).toBeUndefined()
  })

  it("returns the caller's own arguments for an agent with no placement", () => {
    registerSpawnPlacement("other", placement())
    const args = { config: { id: "agent-1", command: "codex" } }
    expect(withSpawnPlacement(args)).toBe(args)
  })

  it("attaches the placement under config without disturbing the rest", () => {
    const current = placement()
    registerSpawnPlacement("agent-1", current)
    const args = { config: { id: "agent-1", command: "codex", args: ["acp"] } }

    expect(withSpawnPlacement(args)).toEqual({
      config: { id: "agent-1", command: "codex", args: ["acp"], sandbox: current },
    })
    // The caller's object is left alone; the attached copy is a new one.
    expect(args.config).not.toHaveProperty("sandbox")
  })

  // The manager respawns an agent after a crash or a retried connect without
  // resolving again. A placement consumed by the first spawn would let every
  // one of those start on the host, silently.
  it("places every respawn of the agent, not only the first", () => {
    const current = placement()
    registerSpawnPlacement("agent-1", current)
    expect(sandboxOf(withSpawnPlacement({ config: { id: "agent-1" } }))).toBe(current)
    expect(sandboxOf(withSpawnPlacement({ config: { id: "agent-1" } }))).toBe(current)
  })

  // Pi starts one process per session, `<agentId>:<sessionId>`, so no spawn
  // carries the bare id the run was placed under. Without this every Pi
  // session of a placed run would start unsandboxed while the panel said
  // otherwise.
  it("places every session process of a placed agent", () => {
    const current = placement()
    registerSpawnPlacement("pi-agent", current)

    expect(sandboxOf(withSpawnPlacement({ config: { id: "pi-agent:session-1" } }))).toBe(current)
    expect(sandboxOf(withSpawnPlacement({ config: { id: "pi-agent:session-2" } }))).toBe(current)
  })

  it("says whether a process or a session of its agent goes in a sandbox", () => {
    registerSpawnPlacement("pi-agent", placement())
    expect(runsInSandbox("pi-agent")).toBe(true)
    expect(runsInSandbox("pi-agent:session-1")).toBe(true)
    expect(runsInSandbox("other-agent")).toBe(false)

    recordSpawnPlacementDecision("pi-agent", "/proj", null)
    expect(runsInSandbox("pi-agent:session-1")).toBe(false)
  })

  it("resolves a session to its own agent when agent ids nest", () => {
    const outer = placement("outer")
    const inner = placement("inner")
    registerSpawnPlacement("acp:agent", outer)
    registerSpawnPlacement("acp:agent:pi", inner)

    expect(sandboxOf(withSpawnPlacement({ config: { id: "acp:agent:pi:session-1" } }))).toBe(inner)
  })

  it("prefers an exact agent over a shorter one whose sessions it resembles", () => {
    const outer = placement("outer")
    const exact = placement("exact")
    registerSpawnPlacement("acp", outer)
    registerSpawnPlacement("acp:agent", exact)

    expect(sandboxOf(withSpawnPlacement({ config: { id: "acp:agent" } }))).toBe(exact)
  })

  it("does not treat a mere shared prefix as a session of that agent", () => {
    registerSpawnPlacement("pi", placement())
    const args = { config: { id: "pilot:session-1" } }
    expect(withSpawnPlacement(args)).toBe(args)
  })

  // Guessing an id from a malformed payload would attach a placement to the
  // wrong run. A spawn without a config is the Host's to refuse.
  it("leaves arguments it cannot identify untouched", () => {
    registerSpawnPlacement("agent-1", placement())
    for (const args of [
      {} as Record<string, unknown>,
      { config: null } as Record<string, unknown>,
      { config: "agent-1" } as Record<string, unknown>,
      { config: { id: 7 } } as Record<string, unknown>,
      { config: { id: "" } } as Record<string, unknown>,
    ]) {
      expect(withSpawnPlacement(args)).toBe(args)
    }
    expect(spawnPlacementFor("agent-1")).toBeDefined()
  })
})

describe("spawnedPlacementDigest", () => {
  // What a running process was started with decides whether a changed
  // project environment needs the agent restarted.
  it("records the spec each process was spawned with, and a host spawn as null", () => {
    registerSpawnPlacement("agent-1", placement("prj1", "c".repeat(64)))
    withSpawnPlacement({ config: { id: "agent-1" } })
    expect(spawnedPlacementDigest("agent-1")).toBe("c".repeat(64))

    clearSpawnPlacement("agent-1")
    withSpawnPlacement({ config: { id: "agent-1" } })
    expect(spawnedPlacementDigest("agent-1")).toBeNull()
  })

  // Once the feature has been used, a spawn that carries nothing is still a
  // fact worth recording — otherwise a process restarted on the host would
  // keep reading as sandboxed.
  it("keeps recording after the last placement is cleared", () => {
    registerSpawnPlacement("agent-1", placement())
    withSpawnPlacement({ config: { id: "agent-1" } })
    clearSpawnPlacement("agent-1")

    const args = { config: { id: "agent-2" } }
    expect(withSpawnPlacement(args)).toBe(args)
    expect(spawnedPlacementDigest("agent-2")).toBeNull()
  })
})

// ADR-0269 §4: the origin a spawn declares is the door's, held for as long
// as a person's turn waits on the agent; anything else is derived.
describe("spawn origin", () => {
  it("is derived unless a person's turn holds the agent", () => {
    expect(spawnOriginFor("agent-1")).toBe("derived")
    const release = holdPersonSpawn("agent-1")
    expect(spawnOriginFor("agent-1")).toBe("person")
    expect(spawnOriginFor("agent-2")).toBe("derived")
    release()
    expect(spawnOriginFor("agent-1")).toBe("derived")
  })

  it("stays a person's while any of their turns on the agent still runs", () => {
    const first = holdPersonSpawn("agent-1")
    const second = holdPersonSpawn("agent-1")
    first()
    first()
    expect(spawnOriginFor("agent-1")).toBe("person")
    second()
    expect(spawnOriginFor("agent-1")).toBe("derived")
  })

  it("covers the agent's session processes, not a mere shared prefix", () => {
    const release = holdPersonSpawn("agent-1")
    expect(spawnOriginFor("agent-1:session-9")).toBe("person")
    expect(spawnOriginFor("agent-10")).toBe("derived")
    release()
  })

  it("is declared only on a placed spawn, leaving the off path untouched", () => {
    const unplaced = { config: { id: "agent-1" } }
    expect(withSpawnOrigin(unplaced)).toBe(unplaced)
    const placed = withSpawnPlacement(
      (registerSpawnPlacement("agent-1", placement()), { config: { id: "agent-1" } })
    )
    expect(withSpawnOrigin(placed)).toEqual({ ...placed, origin: "derived" })
    const release = holdPersonSpawn("agent-1")
    expect(withSpawnOrigin(placed)).toEqual({ ...placed, origin: "person" })
    release()
    expect(withSpawnOrigin({ config: { sandbox: placement() } })).toEqual({
      config: { sandbox: placement() },
    })
  })

  it("forgets every hold on reset", () => {
    holdPersonSpawn("agent-1")
    holdSpawnRun("agent-1", "run-1")
    __resetSpawnPlacementsForTests()
    expect(spawnOriginFor("agent-1")).toBe("derived")
    expect(spawnRunFor("agent-1")).toBeUndefined()
  })
})

describe("spawn run (ADR-0269 C8)", () => {
  afterEach(() => __resetSpawnPlacementsForTests())

  it("is the latest turn holding the agent, until it lets go", () => {
    expect(spawnRunFor("agent-1")).toBeUndefined()
    const first = holdSpawnRun("agent-1", "run-1")
    const second = holdSpawnRun("agent-1", "run-2")
    expect(spawnRunFor("agent-1")).toBe("run-2")
    second()
    second()
    expect(spawnRunFor("agent-1")).toBe("run-1")
    first()
    expect(spawnRunFor("agent-1")).toBeUndefined()
  })

  it("covers the agent's session processes through the longest prefix", () => {
    const outer = holdSpawnRun("pi", "run-outer")
    const inner = holdSpawnRun("pi:lab", "run-inner")
    expect(spawnRunFor("pi:session-7")).toBe("run-outer")
    expect(spawnRunFor("pi:lab:session-8")).toBe("run-inner")
    expect(spawnRunFor("pixel")).toBeUndefined()
    outer()
    inner()
  })
})

describe("one agent working in several directories", () => {
  const inA = placement("prj-a", "a".repeat(64))
  const inB = placement("prj-b", "b".repeat(64))

  it("keeps each directory's placement, whatever order the runs resolve in", () => {
    recordSpawnPlacementDecision("codex-1", "/proj/a", inA)
    recordSpawnPlacementDecision("codex-1", "/proj/b", inB)
    recordSpawnPlacementDecision("codex-1", "/proj/a", inA)
    expect(spawnPlacementFor("codex-1", "/proj/a")).toBe(inA)
    expect(spawnPlacementFor("codex-1", "/proj/a/")).toBe(inA)
    expect(spawnPlacementFor("codex-1", "/proj/b")).toBe(inB)
  })

  it("keeps a run on the host there while another directory's run is placed", () => {
    recordSpawnPlacementDecision("codex-1", "/proj/a", null)
    recordSpawnPlacementDecision("codex-1", "/proj/b", inB)
    expect(spawnPlacementFor("codex-1", "/proj/a")).toBeUndefined()

    const onHost = { config: { id: "codex-1", cwd: "/proj/a" } }
    expect(withSpawnPlacement(onHost)).toBe(onHost)
    expect(sandboxOf(withSpawnPlacement({ config: { id: "codex-1", cwd: "/proj/b" } }))).toBe(inB)
    expect(spawnedPlacementDigestIn("codex-1", "/proj/a")).toBeNull()
    expect(spawnedPlacementDigestIn("codex-1", "/proj/b")).toBe("b".repeat(64))
    expect(spawnedPlacementDigestIn("codex-1", "/proj/c")).toBeUndefined()
  })

  it("starts a session process where its own directory's run goes", () => {
    recordSpawnPlacementDecision("pi-1", "/proj/a", null)
    recordSpawnPlacementDecision("pi-1", "/proj/b", inB)
    const session = (cwd: string) =>
      sandboxOf(withSpawnPlacement({ config: { id: "pi-1:session-1", cwd } }))
    expect(session("/proj/a")).toBeUndefined()
    expect(session("/proj/b")).toBe(inB)
  })

  it("starts a placed process that names no directory in the one decided for", () => {
    recordSpawnPlacementDecision("pi-1", "/proj/b", inB)
    const probe = withSpawnPlacement({ config: { id: "pi-1:version-probe:1", command: "pi" } })
    expect(probe.config).toEqual({
      id: "pi-1:version-probe:1",
      command: "pi",
      cwd: "/proj/b",
      sandbox: inB,
    })
    expect(spawnedPlacementDigestIn("pi-1", "/proj/b")).toBe("b".repeat(64))
    expect(
      withSpawnPlacement({ config: { id: "pi-1:s", cwd: "/proj/b/sub" } }).config
    ).toMatchObject({ cwd: "/proj/b/sub", sandbox: inB })

    // On the host it keeps the folder the host gives it.
    recordSpawnPlacementDecision("pi-1", "/proj/a", null)
    const onHost = { config: { id: "pi-1:version-probe:2", command: "pi" } }
    expect(withSpawnPlacement(onHost)).toBe(onHost)
  })

  it("keeps a host pool's session process on the host", () => {
    const pool = pooledSpawnAgentId("pi-1", "/proj/a", null)
    recordSpawnPlacementDecision("pi-1", "/proj/a", null)
    recordSpawnPlacementDecision(pool, undefined, null)
    // The same directory resolves again while the pool's turn still runs.
    recordSpawnPlacementDecision("pi-1", "/proj/a", inA)
    const args = { config: { id: `${pool}:session-1`, cwd: "/proj/a" } }
    expect(withSpawnPlacement(args)).toBe(args)
    expect(spawnedPlacementDigestIn("pi-1", "/proj/a")).toBeNull()
  })

  it("answers with the latest placement only where nothing was decided", () => {
    registerSpawnPlacement("codex-1", inB)
    expect(spawnPlacementFor("codex-1", "/proj/a")).toBe(inB)
    recordSpawnPlacementDecision("codex-1", "/proj/a", null)
    expect(spawnPlacementFor("codex-1", "/proj/a")).toBeUndefined()
  })

  it("carries a turn's service leases to the directory it runs in", () => {
    recordSpawnPlacementDecision("codex-1", "/proj/a", inA)
    const release = acquireSpawnToolHostLeases("codex-1", ["lease"])
    expect(spawnPlacementFor("codex-1", "/proj/a")?.hostedToolHostLeaseIds).toEqual(["lease"])
    release()
    expect(spawnPlacementFor("codex-1", "/proj/a")).toBe(inA)
  })

  it("forgets every directory with the agent, and every agent with the Host", () => {
    recordSpawnPlacementDecision("codex-1", "/proj/a", inA)
    recordSpawnPlacementDecision("codex-1", "/proj/a", inB)
    clearSpawnPlacement("codex-1")
    expect(spawnPlacementFor("codex-1", "/proj/a")).toBeUndefined()

    recordSpawnPlacementDecision("codex-1", "/proj/a", inA)
    withSpawnPlacement({ config: { id: "codex-1", cwd: "/proj/a" } })
    clearAllSpawnPlacementsForHostSwitch()
    expect(spawnPlacementFor("codex-1", "/proj/a")).toBeUndefined()
    expect(spawnedPlacementDigestIn("codex-1", "/proj/a")).toBeUndefined()
    expect(pendingSpawnPlacementIds()).toEqual([])
  })

  it("propagates spawned digest from Pi session process (<agentId>:<sid>) back to owning agentId (EXT06)", () => {
    const p = placement("prj-pi", "c".repeat(64))
    registerSpawnPlacement("pi-1", p)
    const args = withSpawnPlacement({ config: { id: "pi-1:sess-42" } })
    expect(sandboxOf(args)).toEqual(p)
    expect(spawnedPlacementDigest("pi-1:sess-42")).toBe("c".repeat(64))
    expect(spawnedPlacementDigest("pi-1")).toBe("c".repeat(64))
  })
})

describe("placementIdentity", () => {
  const remote = (workspace: Partial<RemoteWorkspaceSource> = {}) =>
    placementIdentity({
      ...placement(),
      provider: "cloud",
      workspace: {
        remoteUrl: "https://git.example/acme/app",
        baseRef: "main",
        branch: "cognia/codex",
        ...workspace,
      },
    })

  it("tells remote clones apart by repository, base and work branch", () => {
    const identities = [
      remote(),
      remote({ baseRef: "next" }),
      remote({ remoteUrl: "https://git.example/acme/other" }),
      remote({ branch: "cognia/pi" }),
      placementIdentity({ ...placement(), provider: "cloud" }),
      placementIdentity(placement()),
    ]
    expect(new Set(identities).size).toBe(identities.length)
  })

  it("is the same run again for the same clone, and never holds its credential", () => {
    expect(remote({ credential: "secret-token" })).toBe(remote())
    expect(remote({ credential: "secret-token" })).not.toContain("secret-token")
  })
})
