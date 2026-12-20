const mockChannel = { trust: jest.fn() }
const mockInspect = jest.fn()
jest.mock("@/lib/terminal/ssh-workspace-git", () => ({
  createSshWorkspaceGit: () => mockChannel,
  inspectSshWorkspaceRepository: (...args: unknown[]) => mockInspect(...args),
}))

import type { AgentTeamConfig } from "@cognia/plugin-contract/types/agent/agent-team"
import type { ProjectEnvironmentVersion } from "@cognia/plugin-contract/types/project-environment"
import {
  SQUAD_READINESS_BLOCKER_CODES,
  evaluateSquadReadiness,
  type SquadReadinessDeps,
} from "./squad-readiness"

const primary = { id: "primary", role: "primary" as const, path: "/repo", writable: true }
const env = { environmentId: "env-1", versionId: "env-1:v3" }
const version = {
  id: "env-1:v3",
  environmentId: "env-1",
  projectId: "ws",
  version: 3,
  policy: { requiredRuntimeCapabilities: [] },
} as unknown as ProjectEnvironmentVersion

const ready: SquadReadinessDeps = {
  getEnvironmentVersion: async () => version,
  preflight: () => ({ ok: true, missing: [] }),
  hostIsAuthoritative: () => true,
  workspaceControllerAvailable: () => true,
  now: () => 1_000,
}

function evaluate(config: Partial<AgentTeamConfig>, deps: SquadReadinessDeps = ready) {
  return evaluateSquadReadiness(
    {
      team: { id: "t", config: config as AgentTeamConfig },
      teammates: [{ role: "lead" }, { role: "teammate" }],
    },
    deps
  )
}

describe("evaluateSquadReadiness", () => {
  it("is ready when both bindings resolve on an authoritative host", async () => {
    const result = await evaluate({ repositories: [primary], environmentRef: env })
    expect(result).toEqual({ ready: true, blockers: [], evaluatedAt: 1_000 })
  })

  it("names every missing binding rather than stopping at the first", async () => {
    const result = await evaluate({})
    expect(result.ready).toBe(false)
    expect(result.blockers.map((b) => b.code)).toEqual([
      "missing_primary_repository",
      "missing_environment_ref",
    ])
    expect(result.blockers[0]?.action).toBe("configure_repository")
    expect(result.blockers[1]?.action).toBe("configure_environment")
  })

  it("reports an environment version that no longer exists", async () => {
    const result = await evaluate(
      { repositories: [primary], environmentRef: env },
      { ...ready, getEnvironmentVersion: async () => undefined }
    )
    expect(result.blockers).toEqual([
      {
        code: "environment_not_found",
        action: "configure_environment",
        detail: { environmentId: "env-1", versionId: "env-1:v3" },
      },
    ])
  })

  it("reports a version that belongs to another environment as not found", async () => {
    const result = await evaluate(
      { repositories: [primary], environmentRef: { ...env, environmentId: "env-2" } },
      ready
    )
    expect(result.blockers[0]?.code).toBe("environment_not_found")
  })

  it("reports what the host cannot enforce", async () => {
    const result = await evaluate(
      { repositories: [primary], environmentRef: env },
      { ...ready, preflight: () => ({ ok: false, missing: ["sandbox"] }) }
    )
    expect(result.blockers[0]).toMatchObject({
      code: "environment_unenforceable",
      detail: { missingCapabilities: ["sandbox"] },
    })
  })

  it("flags two primaries as ambiguous, with their ids", async () => {
    const result = await evaluate({
      repositories: [primary, { ...primary, id: "second" }],
      environmentRef: env,
    })
    expect(result.blockers[0]).toEqual({
      code: "ambiguous_primary_repository",
      action: "configure_repository",
      detail: { repositoryIds: ["primary", "second"] },
    })
  })

  it("blocks a companion host and points at the desktop", async () => {
    const result = await evaluate(
      { repositories: [primary], environmentRef: env },
      { ...ready, hostIsAuthoritative: () => false }
    )
    expect(result.blockers).toEqual([{ code: "host_unavailable", action: "open_on_host" }])
  })

  it("blocks an authoritative host with no workspace controller", async () => {
    const result = await evaluate(
      { repositories: [primary], environmentRef: env },
      { ...ready, workspaceControllerAvailable: () => false }
    )
    expect(result.blockers[0]?.code).toBe("workspace_controller_unavailable")
  })

  it("requires a worker when the roster is supplied", async () => {
    const result = await evaluateSquadReadiness(
      {
        team: {
          id: "t",
          config: { repositories: [primary], environmentRef: env } as AgentTeamConfig,
        },
        teammates: [{ role: "lead" }],
      },
      ready
    )
    expect(result.blockers).toEqual([{ code: "no_teammates", action: "add_teammate" }])
  })

  it("skips the roster rule for a definition-only check", async () => {
    const result = await evaluateSquadReadiness(
      {
        team: {
          id: "t",
          config: { repositories: [primary], environmentRef: env } as AgentTeamConfig,
        },
      },
      ready
    )
    expect(result.ready).toBe(true)
  })

  it("treats a failing environment lookup as not found rather than throwing", async () => {
    const result = await evaluate(
      { repositories: [primary], environmentRef: env },
      {
        ...ready,
        getEnvironmentVersion: async () => {
          throw new Error("db locked")
        },
      }
    )
    expect(result.blockers[0]?.code).toBe("environment_not_found")
  })

  it("names each member whose binding cannot run, with the action that holds its fix", async () => {
    const memberBindingIssues = jest.fn(async () => [
      {
        teammateId: "m1",
        diagnostic: {
          code: "deployment_unknown" as const,
          fix: "member" as const,
          deploymentRef: "gone",
        },
      },
      {
        teammateId: "m2",
        diagnostic: {
          code: "deployment_disabled" as const,
          fix: "provider" as const,
          deploymentRef: "openai",
          providerId: "openai",
        },
      },
      {
        teammateId: "m3",
        diagnostic: {
          code: "role_unresolved" as const,
          fix: "routing" as const,
          role: "fast" as const,
          providerId: "relay",
        },
      },
    ])
    const teammates = [{ role: "lead" as const }, { role: "teammate" as const, id: "m1" }]
    const result = await evaluateSquadReadiness(
      {
        team: {
          id: "t",
          config: { repositories: [primary], environmentRef: env } as AgentTeamConfig,
        },
        teammates,
      },
      { ...ready, memberBindingIssues }
    )
    expect(memberBindingIssues).toHaveBeenCalledWith({
      team: expect.objectContaining({ id: "t" }),
      teammates,
    })
    expect(result.ready).toBe(false)
    expect(result.blockers).toEqual([
      {
        code: "member_binding_invalid",
        action: "configure_teammates",
        detail: {
          teammateIds: ["m1"],
          binding: { issue: "deployment_unknown", deploymentRef: "gone" },
        },
      },
      {
        code: "member_binding_invalid",
        action: "configure_provider",
        detail: {
          teammateIds: ["m2"],
          binding: { issue: "deployment_disabled", deploymentRef: "openai", providerId: "openai" },
        },
      },
      {
        code: "member_binding_invalid",
        action: "configure_routing",
        detail: {
          teammateIds: ["m3"],
          binding: { issue: "role_unresolved", role: "fast", providerId: "relay" },
        },
      },
    ])
  })

  it("leaves a binding it cannot judge to dispatch, and skips it for a definition-only check", async () => {
    const failing = jest.fn(async () => {
      throw new Error("db locked")
    })
    const config = { repositories: [primary], environmentRef: env } as AgentTeamConfig
    expect(await evaluate(config, { ...ready, memberBindingIssues: failing })).toMatchObject({
      ready: true,
    })
    await evaluateSquadReadiness(
      { team: { id: "t", config } },
      { ...ready, memberBindingIssues: failing }
    )
    expect(failing).toHaveBeenCalledTimes(1)
  })

  it("lists every code exactly once", () => {
    expect(new Set(SQUAD_READINESS_BLOCKER_CODES).size).toBe(SQUAD_READINESS_BLOCKER_CODES.length)
  })
})

describe("evaluateSquadReadiness: a lightweight SSH workspace (ADR-0082, 2026-12-17)", () => {
  const BINDING = { kind: "ssh" as const, profileId: "box", remoteRoot: "/srv/app" }
  const clean = {
    kind: "inspected" as const,
    repository: {
      kind: "repository" as const,
      gitVersion: "2.43.0",
      head: "abc",
      branch: "main",
      dirtyFiles: 0,
    },
  }
  type Member = { role: "lead" | "teammate"; id?: string; config?: Record<string, unknown> }

  function remote(
    config: Partial<AgentTeamConfig>,
    inspection: Awaited<ReturnType<NonNullable<SquadReadinessDeps["inspectRemoteWorkspace"]>>>,
    options: { reentry?: boolean; teammates?: Member[]; deps?: Partial<SquadReadinessDeps> } = {}
  ) {
    const inspect = jest.fn(async () => inspection)
    const workspaceControllerAvailable = jest.fn(() => false)
    const result = evaluateSquadReadiness(
      {
        team: { id: "t", config: config as AgentTeamConfig },
        teammates: (options.teammates ?? [
          { role: "lead" },
          { role: "teammate", id: "m1" },
        ]) as never,
        remoteWorkspace: { binding: BINDING, ...(options.reentry ? { reentry: true } : {}) },
      },
      {
        ...ready,
        workspaceControllerAvailable,
        inspectRemoteWorkspace: inspect,
        ...options.deps,
      }
    )
    return { result, inspect, workspaceControllerAvailable }
  }

  it("is ready for a clean repository folder without any local repository binding", async () => {
    const { result, inspect, workspaceControllerAvailable } = remote({ environmentRef: env }, clean)
    await expect(result).resolves.toEqual({ ready: true, blockers: [], evaluatedAt: 1_000 })
    expect(inspect).toHaveBeenCalledWith(BINDING)
    // The local Registry is not what a run in the folder uses.
    expect(workspaceControllerAvailable).not.toHaveBeenCalled()
  })

  it("asks for trust first, with the trust action, and inspects nothing else", async () => {
    const { result } = remote(
      { environmentRef: env },
      { kind: "untrusted", trustState: "unpinned" }
    )
    expect((await result).blockers).toEqual([
      {
        code: "remote_workspace_untrusted",
        action: "trust_remote_folder",
        detail: { trustState: "unpinned" },
      },
    ])
  })

  it.each([
    [{ kind: "profile_unavailable" as const }, [{ code: "remote_profile_unavailable" }]],
    [{ kind: "unreachable" as const }, [{ code: "remote_host_unreachable" }]],
    [
      { kind: "unverified" as const, reason: "host_key_changed" as const },
      [{ code: "remote_host_unverified", detail: { hostReason: "host_key_changed" } }],
    ],
  ])("reports a host it cannot use: %j", async (inspection, blockers) => {
    expect((await remote({ environmentRef: env }, inspection).result).blockers).toEqual(blockers)
  })

  it.each([
    [{ kind: "git_missing" }, { code: "remote_git_missing" }],
    [
      { kind: "git_too_old", version: "2.11.0" },
      { code: "remote_git_too_old", detail: { gitVersion: "2.11.0" } },
    ],
    [
      { kind: "not_repository", gitVersion: "2.43.0" },
      { code: "remote_not_git_repository", action: "init_remote_repository" },
    ],
    [
      { kind: "not_repository_root", topLevel: "/srv", gitVersion: "2.43.0" },
      { code: "remote_not_repository_root", detail: { topLevel: "/srv" } },
    ],
    [{ kind: "linked_checkout", gitVersion: "2.43.0" }, { code: "remote_linked_checkout" }],
    [
      { kind: "repository", gitVersion: "2.43.0", head: null, branch: "main", dirtyFiles: 0 },
      { code: "remote_repository_no_commit", action: "init_remote_repository" },
    ],
  ])("names what the folder is: %j", async (repository, blocker) => {
    const { result } = remote(
      { environmentRef: env },
      { kind: "inspected", repository: repository as never }
    )
    expect((await result).blockers).toEqual([blocker])
  })

  it("offers git init only for a folder in no repository, never for a nested one", async () => {
    const nested = await remote(
      { environmentRef: env },
      {
        kind: "inspected",
        repository: { kind: "not_repository_root", topLevel: "/srv", gitVersion: "2.43.0" },
      }
    ).result
    expect(nested.blockers[0]).not.toHaveProperty("action")
  })

  it("refuses a dirty or detached checkout at start, and lets a resuming run through", async () => {
    const config: Partial<AgentTeamConfig> = {
      environmentRef: env,
      workspaceIsolation: {
        enabled: true,
        reconcile: "merge-all",
        integration: { target: "base" },
      } as never,
    }
    const dirty = {
      kind: "inspected" as const,
      repository: { ...clean.repository, branch: null, dirtyFiles: 3 },
    }
    expect((await remote(config, dirty).result).blockers).toEqual([
      { code: "remote_checkout_dirty", detail: { dirtyFiles: 3 } },
      { code: "remote_checkout_detached", action: "configure_delivery" },
    ])
    expect((await remote(config, dirty, { reentry: true }).result).blockers).toEqual([])
    // A detached checkout only matters when the run integrates into it.
    expect(
      (
        await remote(
          { environmentRef: env },
          { ...dirty, repository: { ...dirty.repository, dirtyFiles: 0 } }
        ).result
      ).blockers
    ).toEqual([])
  })

  it("names what the Squad would need from this desktop, each with where to change it", async () => {
    const { result } = remote(
      {
        environmentRef: env,
        repositories: [primary, { id: "sdk", role: "dependency", path: "/sdk", writable: false }],
        githubDeliveryPolicy: { mode: "stacked" } as never,
        workspaceIsolation: {
          enabled: true,
          reconcile: "merge-all",
          integration: { requiredChecks: ["unit"] },
        } as never,
      },
      clean,
      {
        teammates: [
          { role: "lead" },
          { role: "teammate", id: "cli", config: { runtime: "codex" } },
          { role: "teammate", id: "net", config: { cogniaModel: "m" } },
          { role: "teammate", id: "fuse", config: { fusionAction: "fuse" } },
          { role: "teammate", id: "plain", config: { fusionAction: "auto" } },
        ],
      }
    )
    expect((await result).blockers).toEqual([
      {
        code: "remote_additional_repositories",
        action: "configure_repository",
        detail: { repositoryIds: ["primary", "sdk"] },
      },
      { code: "remote_github_delivery", action: "configure_delivery" },
      { code: "remote_acceptance_checks", action: "configure_delivery" },
      {
        code: "remote_external_member",
        action: "configure_teammates",
        detail: { teammateIds: ["cli", "net"] },
      },
      {
        code: "remote_member_fusion",
        action: "configure_teammates",
        detail: { teammateIds: ["fuse"] },
      },
    ])
  })

  it("refuses an environment that reads this desktop's keyring or runs a bootstrap agent here", async () => {
    const { result } = remote({ environmentRef: env }, clean, {
      deps: {
        getEnvironmentVersion: async () =>
          ({ ...version, keyringReferences: [{ name: "TOKEN" }] }) as never,
      },
    })
    expect((await result).blockers).toEqual([
      {
        code: "remote_environment_secrets",
        action: "configure_environment",
        detail: { environmentId: "env-1", versionId: "env-1:v3" },
      },
    ])
  })

  it("judges the environment without the sandbox and network policy a host cannot enforce", async () => {
    const policy = {
      ...version,
      policy: { requiredRuntimeCapabilities: ["sandbox"] },
    } as unknown as ProjectEnvironmentVersion
    const { result } = remote({ environmentRef: env }, clean, {
      deps: { getEnvironmentVersion: async () => policy, preflight: undefined },
    })
    expect((await result).blockers).toEqual([
      expect.objectContaining({
        code: "environment_unenforceable",
        detail: expect.objectContaining({ missingCapabilities: ["sandbox"] }),
      }),
    ])
  })

  it("still points a companion at the desktop before asking the host anything", async () => {
    const { result, inspect } = remote({ environmentRef: env }, clean, {
      deps: { hostIsAuthoritative: () => false },
    })
    expect((await result).blockers).toEqual([{ code: "host_unavailable", action: "open_on_host" }])
    expect(inspect).not.toHaveBeenCalled()
  })
})

describe("evaluateSquadReadiness: the folder through the trust-gated channel", () => {
  const BINDING = { kind: "ssh" as const, profileId: "box", remoteRoot: "/srv/app" }
  const run = () =>
    evaluateSquadReadiness(
      {
        team: { id: "t", config: { environmentRef: env } as AgentTeamConfig },
        remoteWorkspace: { binding: BINDING },
      },
      ready
    )
  const coded = (code: string, extra: Record<string, unknown> = {}) =>
    Object.assign(new Error(code), { code, ...extra })

  beforeEach(() => {
    mockChannel.trust.mockReset()
    mockInspect.mockReset()
  })

  it("reads trust before running anything, and inspects only a trusted folder", async () => {
    mockChannel.trust.mockResolvedValue({ state: "restricted" })
    expect((await run()).blockers.map((b) => b.code)).toEqual(["remote_workspace_untrusted"])
    expect(mockInspect).not.toHaveBeenCalled()

    mockChannel.trust.mockResolvedValue({ state: "trusted" })
    mockInspect.mockResolvedValue({ kind: "not_repository", gitVersion: "2.43.0" })
    expect((await run()).blockers.map((b) => b.code)).toEqual(["remote_not_git_repository"])
    expect(mockInspect).toHaveBeenCalledWith(mockChannel)
  })

  it.each([
    [coded("remote_workspace_profile_unavailable"), "remote_profile_unavailable"],
    [coded("lightweight_ssh_workspace_untrusted"), "remote_workspace_untrusted"],
    [
      coded("ssh_workspace_host_unverified", { reason: "sign_in_required" }),
      "remote_host_unverified",
    ],
    [coded("ssh_workspace_unreachable"), "remote_host_unreachable"],
    [new Error("socket hang up"), "remote_host_unreachable"],
  ])("maps a refused inspection %#", async (error, code) => {
    mockChannel.trust.mockResolvedValue({ state: "trusted" })
    mockInspect.mockRejectedValue(error)
    expect((await run()).blockers.map((b) => b.code)).toEqual([code])
  })
})
