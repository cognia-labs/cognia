import type { AgentTeamRunRecord } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"

const mockCreateSshWorkspaceGit = jest.fn()
jest.mock("@/lib/terminal/ssh-workspace-git", () => ({
  createSshWorkspaceGit: (...args: unknown[]) => mockCreateSshWorkspaceGit(...args),
}))

const mockDispatchRunControl = jest.fn(async (..._args: unknown[]) => ({ accepted: true }))
jest.mock("@/lib/execution/run-control-dispatch", () => ({
  dispatchRunControl: (...args: unknown[]) => mockDispatchRunControl(...args),
}))

import {
  SSH_SQUAD_HOST_WATCH_SURFACE,
  listParkedSshSquadRuns,
  probeSshSquadHost,
  readSshSquadRunState,
  resumeParkedSshSquadRun,
  startSshSquadHostWatch,
  type SshSquadResumeDeps,
} from "./ssh-squad-resume"

const BINDING = { kind: "ssh" as const, profileId: "box", remoteRoot: "/srv/app" }
const OTHER = { kind: "ssh" as const, profileId: "box", remoteRoot: "/srv/other" }

function run(id: string, overrides: Record<string, unknown> = {}): AgentTeamRunRecord {
  return {
    id,
    teamId: "squad-1",
    objective: "o",
    status: "needs_input",
    priority: 1,
    decisionVersion: 1,
    recoveryReason: "ssh_host_unreachable",
    executionConstraints: { version: 1, teamConfig: {}, remoteWorkspace: BINDING },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as unknown as AgentTeamRunRecord
}

function review(runId: string, overrides: Partial<ExecutionRunInterrupt> = {}) {
  return {
    id: `rev-${runId}`,
    runId: `execution:team:${runId}`,
    type: "team_recovery",
    status: "pending",
    ...overrides,
  } as ExecutionRunInterrupt
}

function deps(runs: AgentTeamRunRecord[], interrupts: ExecutionRunInterrupt[] = []) {
  return {
    listRuns: jest.fn(async (teamId?: string) =>
      runs.filter((row) => teamId === undefined || row.teamId === teamId)
    ),
    listInterrupts: jest.fn(async (executionRunId: string) =>
      interrupts.filter((row) => row.runId === executionRunId)
    ),
    ensureInterrupt: jest.fn(async (runId: string) => ({ interruptId: `raised-${runId}` })),
    probe: jest.fn(async () => "ok" as const),
    dispatch: jest.fn(
      async (_input: {
        executionRunId: string
        interruptId: string
        hostProfile: string
        surface: string
      }) => ({ accepted: true })
    ),
  } satisfies SshSquadResumeDeps
}

describe("listParkedSshSquadRuns", () => {
  it("lists runs parked on their SSH host with the frozen folder and pending review, newest first", async () => {
    const d = deps(
      [
        run("old", { updatedAt: 1 }),
        run("new", { updatedAt: 5, recoveryReason: "ssh_workspace_untrusted" }),
        run("other-reason", { recoveryReason: "reentry_failed" }),
        run("running", { status: "running" }),
        run("local", { executionConstraints: { version: 1, teamConfig: {} } }),
        run("broken", {
          executionConstraints: { version: 1, teamConfig: {}, remoteWorkspace: { kind: "x" } },
        }),
      ],
      [review("old"), review("new", { status: "approved" } as never)]
    )
    await expect(listParkedSshSquadRuns(d)).resolves.toEqual([
      {
        runId: "new",
        teamId: "squad-1",
        executionRunId: "execution:team:new",
        reason: "ssh_workspace_untrusted",
        binding: BINDING,
        interruptId: null,
      },
      {
        runId: "old",
        teamId: "squad-1",
        executionRunId: "execution:team:old",
        reason: "ssh_host_unreachable",
        binding: BINDING,
        interruptId: "rev-old",
      },
    ])
  })
})

describe("readSshSquadRunState", () => {
  it("tells a parked run apart from one that is underway, and ignores finished runs", async () => {
    await expect(
      readSshSquadRunState("squad-1", deps([run("p"), run("done", { status: "completed" })]))
    ).resolves.toMatchObject({ active: false, parked: { runId: "p" } })
    await expect(
      readSshSquadRunState("squad-1", deps([run("r", { status: "running" })]))
    ).resolves.toEqual({ active: true, parked: null })
    await expect(
      readSshSquadRunState("squad-1", deps([run("c", { status: "cancelled" })]))
    ).resolves.toEqual({ active: false, parked: null })
  })
})

describe("resumeParkedSshSquadRun", () => {
  const parked = {
    runId: "p",
    executionRunId: "execution:team:p",
    binding: BINDING,
    interruptId: "rev-p",
  }

  it("answers the review with retry_same_host once the host answers", async () => {
    const d = deps([])
    await expect(
      resumeParkedSshSquadRun({ parked, hostProfile: "desktop", surface: "here" }, d)
    ).resolves.toBe("resumed")
    expect(d.probe).toHaveBeenCalledWith(BINDING, undefined)
    expect(d.dispatch).toHaveBeenCalledWith({
      executionRunId: "execution:team:p",
      interruptId: "rev-p",
      hostProfile: "desktop",
      surface: "here",
    })
  })

  it("goes through the shared control gate as an approve with retry_same_host", async () => {
    const { dispatch: _ownDispatch, ...d } = deps([])
    await expect(
      resumeParkedSshSquadRun({ parked, hostProfile: "desktop", surface: "here" }, d)
    ).resolves.toBe("resumed")
    expect(mockDispatchRunControl).toHaveBeenCalledWith({
      runId: "execution:team:p",
      action: "approve",
      surface: "here",
      hostProfile: "desktop",
      interruptId: "rev-p",
      reviewDecision: { kind: "team_recovery", choice: "retry_same_host" },
    })
  })

  it.each(["host_unreachable", "host_unverified", "untrusted"] as const)(
    "keeps the run parked while the probe says %s",
    async (probe) => {
      const d = deps([])
      d.probe.mockResolvedValue(probe as never)
      await expect(
        resumeParkedSshSquadRun({ parked, hostProfile: "desktop", surface: "here" }, d)
      ).resolves.toBe(probe)
      expect(d.dispatch).not.toHaveBeenCalled()
    }
  )

  it("raises a review lost between parking and raising it", async () => {
    const d = deps([])
    await resumeParkedSshSquadRun(
      { parked: { ...parked, interruptId: null }, hostProfile: "desktop", surface: "here" },
      d
    )
    expect(d.ensureInterrupt).toHaveBeenCalledWith("p")
    expect(d.dispatch).toHaveBeenCalledWith(expect.objectContaining({ interruptId: "raised-p" }))
  })

  it("is not resumable when no review can be raised or the gate refuses", async () => {
    const d = deps([])
    d.ensureInterrupt.mockResolvedValue(undefined as never)
    await expect(
      resumeParkedSshSquadRun(
        { parked: { ...parked, interruptId: null }, hostProfile: "desktop", surface: "here" },
        d
      )
    ).resolves.toBe("not_resumable")
    const refused = deps([])
    refused.dispatch.mockResolvedValue({ accepted: false })
    await expect(
      resumeParkedSshSquadRun({ parked, hostProfile: "desktop", surface: "here" }, refused)
    ).resolves.toBe("not_resumable")
  })
})

describe("probeSshSquadHost", () => {
  function channel(trust: string, reachable: boolean | Error) {
    return {
      trust: async () => ({ state: trust }),
      reachable: async () => {
        if (reachable instanceof Error) throw reachable
        return reachable
      },
    }
  }

  it("checks trust first, then a trivial command, through the trust-gated channel", async () => {
    mockCreateSshWorkspaceGit.mockReturnValue(channel("trusted", true))
    await expect(probeSshSquadHost(BINDING)).resolves.toBe("ok")
    expect(mockCreateSshWorkspaceGit).toHaveBeenCalledWith(BINDING)
    mockCreateSshWorkspaceGit.mockReturnValue(channel("restricted", true))
    await expect(probeSshSquadHost(BINDING)).resolves.toBe("untrusted")
    mockCreateSshWorkspaceGit.mockReturnValue(channel("trusted", false))
    await expect(probeSshSquadHost(BINDING)).resolves.toBe("host_unreachable")
    mockCreateSshWorkspaceGit.mockReturnValue(
      channel("trusted", Object.assign(new Error("key"), { code: "ssh_workspace_host_unverified" }))
    )
    await expect(probeSshSquadHost(BINDING)).resolves.toBe("host_unverified")
    mockCreateSshWorkspaceGit.mockImplementation(() => {
      throw Object.assign(new Error("gone"), { code: "remote_workspace_profile_unavailable" })
    })
    await expect(probeSshSquadHost(BINDING)).resolves.toBe("host_unreachable")
  })
})

describe("startSshSquadHostWatch", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve()
  }

  it("resumes parked runs whose host answers, probing each folder once per pass", async () => {
    const d = deps(
      [
        run("a", { updatedAt: 3 }),
        run("b", { updatedAt: 2 }),
        run("c", {
          updatedAt: 1,
          executionConstraints: { version: 1, teamConfig: {}, remoteWorkspace: OTHER },
        }),
      ],
      [review("a"), review("b"), review("c")]
    )
    d.probe.mockImplementation((async (binding: typeof BINDING) =>
      binding.remoteRoot === "/srv/app" ? "ok" : "host_unreachable") as never)
    const log = jest.fn()
    const stop = startSshSquadHostWatch({ hostProfile: "desktop", log, deps: d })
    await flush()
    expect(d.probe).toHaveBeenCalledTimes(2)
    expect(d.dispatch.mock.calls.map(([input]) => input.interruptId)).toEqual(["rev-a", "rev-b"])
    expect(d.dispatch.mock.calls[0]![0].surface).toBe(SSH_SQUAD_HOST_WATCH_SURFACE)
    expect(log).toHaveBeenCalledWith("info", expect.stringContaining("a resumed"))
    stop()
  })

  it("checks again on the interval and on a trust change, and stops on teardown", async () => {
    const d = deps([run("a")], [review("a")])
    d.probe.mockResolvedValue("host_unreachable" as never)
    let trustListener: (() => void) | undefined
    const unsubscribe = jest.fn()
    const stop = startSshSquadHostWatch({
      hostProfile: "desktop",
      log: jest.fn(),
      intervalMs: 1_000,
      onTrustChange: (listener) => {
        trustListener = listener
        return unsubscribe
      },
      deps: d,
    })
    await flush()
    expect(d.probe).toHaveBeenCalledTimes(1)
    jest.advanceTimersByTime(1_000)
    await flush()
    expect(d.probe).toHaveBeenCalledTimes(2)
    d.probe.mockResolvedValue("ok" as never)
    trustListener!()
    await flush()
    expect(d.dispatch).toHaveBeenCalledTimes(1)
    stop()
    expect(unsubscribe).toHaveBeenCalled()
    jest.advanceTimersByTime(5_000)
    await flush()
    expect(d.probe).toHaveBeenCalledTimes(3)
  })

  it("never overlaps passes: a request during one runs once more after it", async () => {
    let release: (() => void) | undefined
    const d = deps([run("a")], [review("a")])
    d.listRuns.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve([run("a")])
        })
    )
    d.probe.mockResolvedValue("host_unreachable" as never)
    let trustListener: (() => void) | undefined
    const stop = startSshSquadHostWatch({
      hostProfile: "desktop",
      log: jest.fn(),
      onTrustChange: (listener) => {
        trustListener = listener
        return () => undefined
      },
      deps: d,
    })
    trustListener!()
    trustListener!()
    expect(d.listRuns).toHaveBeenCalledTimes(1)
    release!()
    await flush()
    expect(d.listRuns).toHaveBeenCalledTimes(2)
    stop()
  })

  it("logs a failed pass and keeps watching", async () => {
    const d = deps([])
    d.listRuns.mockRejectedValueOnce(new Error("database closed"))
    const log = jest.fn()
    const stop = startSshSquadHostWatch({ hostProfile: "desktop", log, intervalMs: 1_000, deps: d })
    await flush()
    expect(log).toHaveBeenCalledWith("warn", expect.stringContaining("database closed"))
    jest.advanceTimersByTime(1_000)
    await flush()
    expect(d.listRuns).toHaveBeenCalledTimes(2)
    stop()
  })
})
