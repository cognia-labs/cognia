/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

import { getDb } from "@/lib/db/schema"
import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"
import {
  ALL_RECOVERY_CHOICES,
  LEGACY_RECOVERY_CHOICES,
  RECOVERY_REASONS,
  SAME_HOST_RECOVERY_CHOICES,
  applyTeamRecoveryDecision,
  applyTeamRecoveryFromControl,
  armPendingTeamRecoveries,
  ensureTeamRecoveryInterrupt,
  type TeamRecoveryDeps,
} from "./team-recovery"
import { createSquadRunRecords } from "../squad/squad-run-records"
import { createDurableTeamCoordinator } from "./durable-runtime"
import { controlSquadRun } from "./durable-control"
import { startSquadRun } from "../squad/start-squad-run"

jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  ...jest.requireActual("@/lib/ai/agent/execution/sidecar-client"),
}))
jest.mock("@/lib/native/local-runtime", () => ({
  ...jest.requireActual("@/lib/native/local-runtime"),
  getLiveSidecarSessionIds: async () => new Set<string>(),
}))

const RUN = "run_team_rec01"
const EXECUTION = `execution:team:${RUN}`

const SSH_WORKSPACE = {
  remoteWorkspace: { kind: "ssh", profileId: "profile-1", remoteRoot: "/srv/repo" },
}

async function seedParkedRun(
  recoveryReason = "uncertain_side_effect",
  constraints: Record<string, unknown> = {}
) {
  await createSquadRunRecords({
    runId: RUN,
    teamId: "team-1",
    objective: "o",
    origin: "chat",
    executionConstraints: {
      version: 1,
      teamConfig: {},
      origin: "chat",
      triggeredFrom: { source: "ui" },
      requirePlanApprovalFloor: true,
      ...constraints,
    },
    projectId: "ws-1",
    startedAt: 1_000,
  })
  await getDb().agentTeamRuns.update(RUN, { status: "needs_input", recoveryReason })
}

async function seedInterrupt(
  id: string,
  status: ExecutionRunInterrupt["status"],
  subject?: Record<string, unknown>
) {
  await getDb().executionRunInterrupts.add({
    id,
    runId: EXECUTION,
    type: "team_recovery",
    status,
    title: "recovery",
    reviewKind: "team_recovery",
    ...(subject ? { subject } : {}),
    createdAt: 1,
    expiresAt: 10_000_000,
  } as ExecutionRunInterrupt)
}

function harness(over: Partial<TeamRecoveryDeps> = {}) {
  const armed: Array<{ instance: string; subject: Record<string, unknown> }> = []
  const retried: Array<[string, string | undefined]> = []
  const controlled: Array<[string, string]> = []
  const deps: TeamRecoveryDeps = {
    arm: async (input) => {
      armed.push({ instance: input.instance, subject: input.subject })
      return { interruptId: `int-${input.instance}`, pending: true }
    },
    retryChild: async (childId, hostRef) => {
      retried.push([childId, hostRef])
    },
    control: async (runId, action) => {
      controlled.push([runId, action])
      return { ok: true }
    },
    startReplacement: async () => ({ started: true, executionRunId: "execution:team:run_new" }),
    listChildren: async () => [
      { id: "c1", taskId: "t1", status: "needs_input", updatedAt: 1, hostRef: "host-a" },
      { id: "c2", taskId: "t2", status: "needs_input", updatedAt: 1, hostRef: "host-a" },
    ],
    assessReplay: async () => ({ safe: false, uncertainChildIds: ["c1", "c2"] }),
    ...over,
  }
  return { deps, armed, retried, controlled }
}

describe("team recovery", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(restoreDb)

  it.each(["retry_same_host", "retry_host", "restart_run", "terminate"] as const)(
    "refuses a recovery whose uncertain child moved before %s",
    async (choice) => {
      await seedParkedRun()
      let epoch = 4
      const h = harness({
        listChildren: async () => [
          { id: "c1", taskId: "t1", status: "needs_input", updatedAt: 1, dispatchEpoch: epoch },
          { id: "c2", taskId: "t2", status: "needs_input", updatedAt: 1, dispatchEpoch: 3 },
        ],
      })
      await ensureTeamRecoveryInterrupt(RUN, h.deps)
      const subject = h.armed[0]!.subject
      expect(subject.uncertainChildEpochs).toEqual({ c1: 4, c2: 3 })
      epoch = 5
      const replacement = jest.fn(async () => ({ started: true, executionRunId: "replacement" }))
      const result = await applyTeamRecoveryDecision(
        RUN,
        { subject },
        "approve",
        {
          kind: "team_recovery",
          choice,
          ...(choice === "retry_host" ? { hostRef: "host-b" } : {}),
        },
        { ...h.deps, startReplacement: replacement }
      )
      expect(result).toMatchObject({ applied: false, reason: "interrupt_stale" })
      expect(h.retried).toEqual([])
      expect(h.controlled).toEqual([])
      expect(replacement).not.toHaveBeenCalled()
      expect((await getDb().agentTeamRuns.get(RUN))?.status).toBe("needs_input")
    }
  )

  describe("ensureTeamRecoveryInterrupt", () => {
    it("raises a first recovery with every choice and the uncertain children", async () => {
      await seedParkedRun()
      const h = harness()
      const result = await ensureTeamRecoveryInterrupt(RUN, h.deps)
      expect(result).toEqual({ interruptId: "int-r1", pending: true })
      expect(h.armed).toEqual([
        {
          instance: "r1",
          subject: {
            reason: "uncertain_side_effect",
            choices: [...ALL_RECOVERY_CHOICES],
            uncertainChildIds: ["c1", "c2"],
            uncertainChildEpochs: { c1: 0, c2: 0 },
            hostRef: "host-a",
          },
        },
      ])
    })

    it("offers a run whose replacement cleanup failed only restart or terminate, and reads no children", async () => {
      await seedParkedRun("replacement_cleanup_failed")
      const listChildren = jest.fn(async () => [])
      const h = harness({ listChildren })
      await ensureTeamRecoveryInterrupt(RUN, h.deps)
      expect(listChildren).not.toHaveBeenCalled()
      expect(h.armed[0]?.subject).toMatchObject({
        reason: "replacement_cleanup_failed",
        choices: [...LEGACY_RECOVERY_CHOICES],
        uncertainChildIds: [],
      })
    })

    it("offers a Squad that is not ready restart or terminate only", async () => {
      await seedParkedRun("squad_not_ready")
      const h = harness()
      await ensureTeamRecoveryInterrupt(RUN, h.deps)
      expect(h.armed[0]?.subject).toMatchObject({
        reason: "squad_not_ready",
        choices: [...LEGACY_RECOVERY_CHOICES],
        uncertainChildIds: [],
      })
    })

    it.each(["ssh_host_unreachable", "ssh_host_unverified", "ssh_workspace_untrusted"])(
      "offers a run waiting for its SSH host (%s) the same host, a restart or a stop",
      async (reason) => {
        await seedParkedRun(reason, SSH_WORKSPACE)
        const h = harness()
        await ensureTeamRecoveryInterrupt(RUN, h.deps)
        expect(h.armed[0]?.subject).toMatchObject({
          reason,
          choices: ["retry_same_host", "restart_run", "terminate"],
          uncertainChildIds: ["c1", "c2"],
        })
        expect(SAME_HOST_RECOVERY_CHOICES).not.toContain("retry_host")
      }
    )

    it.each([
      ["a delivery's worktree", { colocateTeammates: true }],
      ["an SSH folder", SSH_WORKSPACE],
    ])("never offers another host to a run that works in %s", async (_name, constraints) => {
      await seedParkedRun("uncertain_side_effect", constraints)
      const h = harness()
      await ensureTeamRecoveryInterrupt(RUN, h.deps)
      expect(h.armed[0]?.subject.choices).toEqual([...SAME_HOST_RECOVERY_CHOICES])
    })

    it.each(["integration_awaiting_approval", "integration_blocked"])(
      "offers a run whose changes are not integrated (%s) another try here",
      async (reason) => {
        await seedParkedRun(reason)
        const h = harness()
        await ensureTeamRecoveryInterrupt(RUN, h.deps)
        expect(h.armed[0]?.subject).toMatchObject({
          reason,
          choices: ["retry_same_host", "restart_run", "terminate"],
        })
        expect(RECOVERY_REASONS.has(reason)).toBe(true)
      }
    )

    it("returns the pending recovery instead of raising a second", async () => {
      await seedParkedRun()
      await seedInterrupt("int-open", "pending")
      const h = harness()
      const result = await ensureTeamRecoveryInterrupt(RUN, h.deps)
      expect(result).toEqual({ interruptId: "int-open", pending: true })
      expect(h.armed).toEqual([])
    })

    it("raises a fresh instance after an earlier recovery was answered", async () => {
      await seedParkedRun()
      await seedInterrupt("int-old", "approved")
      const h = harness()
      await ensureTeamRecoveryInterrupt(RUN, h.deps)
      expect(h.armed[0]?.instance).toBe("r2")
    })

    it.each(["completed", "failed", "cancelled", "terminated"] as const)(
      "raises nothing for a %s or unknown run",
      async (status) => {
        const h = harness()
        expect(await ensureTeamRecoveryInterrupt("missing", h.deps)).toBeUndefined()
        await seedParkedRun()
        await getDb().agentTeamRuns.update(RUN, { status })
        expect(await ensureTeamRecoveryInterrupt(RUN, h.deps)).toBeUndefined()
        expect(h.armed).toEqual([])
      }
    )
  })

  describe("armPendingTeamRecoveries", () => {
    it.each(["dispatch_initialization_failed", "evidence_incomplete"])(
      "re-arms actionable recovery after restart for %s",
      async (reason) => {
        await seedParkedRun(reason)
        const h = harness()
        expect(await armPendingTeamRecoveries(h.deps)).toEqual({ armed: 1, alreadyPending: 0 })
        expect(h.armed[0]?.subject).toMatchObject({ reason, choices: ALL_RECOVERY_CHOICES })
      }
    )
    it("re-arms every parked run without a pending recovery and counts the rest", async () => {
      await seedParkedRun()
      await createSquadRunRecords({
        runId: "run_team_rec02",
        teamId: "team-2",
        objective: "o",
        origin: "chat",
        startedAt: 1_000,
      })
      await getDb().agentTeamRuns.update("run_team_rec02", {
        status: "needs_input",
        recoveryReason: "squad_not_ready",
      })
      await getDb().executionRunInterrupts.add({
        id: "int-open-2",
        runId: "execution:team:run_team_rec02",
        type: "team_recovery",
        status: "pending",
        title: "recovery",
        reviewKind: "team_recovery",
        createdAt: 1,
        expiresAt: 10_000_000,
      } as ExecutionRunInterrupt)
      const h = harness()
      const outcome = await armPendingTeamRecoveries(h.deps)
      expect(outcome).toEqual({ armed: 1, alreadyPending: 1 })
      expect(h.armed.map((a) => a.instance)).toEqual(["r1"])
    })

    it("re-arms a run that parked waiting for its SSH host", async () => {
      await seedParkedRun("ssh_host_unreachable", SSH_WORKSPACE)
      const h = harness()
      expect(await armPendingTeamRecoveries(h.deps)).toEqual({ armed: 1, alreadyPending: 0 })
      expect(h.armed[0]?.subject).toMatchObject({
        reason: "ssh_host_unreachable",
        choices: [...SAME_HOST_RECOVERY_CHOICES],
      })
    })

    it("ignores runs parked for a deliberate operator reason", async () => {
      await seedParkedRun("operator_pause")
      const h = harness()
      expect(await armPendingTeamRecoveries(h.deps)).toEqual({ armed: 0, alreadyPending: 0 })
    })
  })

  describe("applyTeamRecoveryDecision", () => {
    it("never moves a run in an SSH folder to another host, and resumes it on the same one", async () => {
      await seedParkedRun("ssh_host_unreachable", SSH_WORKSPACE)
      const h = harness({
        listChildren: async () => [],
        assessReplay: async () => ({ safe: true, uncertainChildIds: [] }),
      })
      await ensureTeamRecoveryInterrupt(RUN, h.deps)
      const subject = h.armed[0]!.subject
      await expect(
        applyTeamRecoveryDecision(
          RUN,
          { subject },
          "approve",
          { kind: "team_recovery", choice: "retry_host", hostRef: "host-b" },
          h.deps
        )
      ).resolves.toMatchObject({ applied: false, reason: "choice_not_offered" })
      expect(h.controlled).toEqual([])
      await expect(
        applyTeamRecoveryDecision(
          RUN,
          { subject },
          "approve",
          { kind: "team_recovery", choice: "retry_same_host" },
          h.deps
        )
      ).resolves.toMatchObject({ applied: true, choice: "retry_same_host" })
      expect(h.controlled).toEqual([[RUN, "resume"]])
    })

    it.each([false, true])(
      "restarts a stopped local child without replaying its checkpoint (unsafe=%s)",
      async (unsafe) => {
        await seedParkedRun()
        const coordinator = createDurableTeamCoordinator()
        await coordinator.registerChild({
          runId: RUN,
          childRunId: "started-local",
          runtime: "claude",
          executorRegistry: "sidecar",
          teammateId: "m",
          taskId: "task",
          repositoryId: "repo",
          access: "read",
        })
        await coordinator.store.updateChild("started-local", { startedAt: 1, dispatchEpoch: 1 })
        if (unsafe)
          await coordinator.checkpoint("started-local", {
            trajectorySequence: 0,
            replay: "needs_input",
            sideEffects: [{ id: "write", kind: "Write", state: "unknown", replay: "unknown" }],
          })
        // The host confirms no live local executor; retry still cannot replay this history.
        await expect(coordinator.assessTaskRecovery(RUN, "task")).resolves.toMatchObject({
          eligible: false,
          reason: "uncertain_side_effect",
        })
        const startReplacement = jest.fn(async () => ({
          started: true,
          executionRunId: "replacement",
        }))
        const result = await applyTeamRecoveryDecision(
          RUN,
          {
            subject: { choices: ALL_RECOVERY_CHOICES },
          },
          "approve",
          { kind: "team_recovery", choice: "restart_run" },
          {
            startReplacement,
            control: (id, action) => controlSquadRun({ runId: id }, action),
          }
        )
        expect(result).toMatchObject({ applied: true, replacementExecutionRunId: "replacement" })
        expect(startReplacement).toHaveBeenCalledTimes(1)
        expect(await getDb().agentTeamRuns.get(RUN)).toMatchObject({ status: "cancelled" })
        expect(await getDb().executionRuns.get(EXECUTION)).toMatchObject({ status: "cancelled" })
      }
    )

    it("does not reopen a finalized run when stop reports an error after finalization", async () => {
      await seedParkedRun()
      const result = await applyTeamRecoveryDecision(
        RUN,
        {
          subject: { choices: ALL_RECOVERY_CHOICES },
        },
        "approve",
        { kind: "team_recovery", choice: "restart_run" },
        {
          control: async (id, action) => {
            await controlSquadRun({ runId: id }, action)
            throw new Error("late control failure")
          },
        }
      )
      expect(result).toMatchObject({ applied: false, reason: "stop_unconfirmed" })
      expect(await getDb().agentTeamRuns.get(RUN)).toMatchObject({ status: "cancelled" })
      expect(await getDb().executionRuns.get(EXECUTION)).toMatchObject({ status: "cancelled" })
    })
    it("composes real retry and resume state machines without stranding recovering work", async () => {
      await seedParkedRun()
      const coordinator = createDurableTeamCoordinator()
      await coordinator.registerChild({
        runId: RUN,
        childRunId: "real-child",
        teammateId: "m1",
        taskId: "task1",
        repositoryId: "repo",
        access: "read",
      })
      await getDb().agentTeamChildRuns.update("real-child", {
        stop: {
          state: "confirmed",
          epoch: 0,
          requestedAt: 1,
          proof: { kind: "ack", epoch: 0, at: 2 },
        },
      })
      await coordinator.checkpoint("real-child", {
        replay: "safe",
        sideEffects: [],
        trajectorySequence: 0,
      })
      const reenter = jest.fn(async () => undefined)
      const result = await applyTeamRecoveryDecision(
        RUN,
        {
          subject: { choices: ALL_RECOVERY_CHOICES, uncertainChildIds: ["real-child"] },
        },
        "approve",
        { kind: "team_recovery", choice: "retry_same_host" },
        {
          retryChild: (id, host) => coordinator.retryChild(id, host),
          control: (id, action) =>
            controlSquadRun({ runId: id }, action, { isLive: () => false, reenter }),
        }
      )
      expect(result).toEqual({ applied: true, choice: "retry_same_host" })
      expect(reenter).toHaveBeenCalledTimes(1)
      expect((await getDb().agentTeamRuns.get(RUN))?.status).toBe("running")
    })

    describe("children of one run that ran on different hosts", () => {
      const flag = process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH
      beforeEach(() => {
        process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH = "true"
      })
      afterEach(() => {
        if (flag === undefined) delete process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH
        else process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH = flag
      })

      async function seedRemoteChildren(hosts: Record<string, string>) {
        const coordinator = createDurableTeamCoordinator()
        for (const [id, hostRef] of Object.entries(hosts)) {
          await coordinator.registerChild({
            runId: RUN,
            childRunId: id,
            teammateId: "m1",
            taskId: `task-${id}`,
            repositoryId: "repo",
            access: "read",
          })
          await getDb().agentTeamChildRuns.update(id, {
            status: "needs_input",
            hostRef,
            startedAt: 1,
            dispatchEpoch: 1,
            remoteDispatchEpoch: 1,
            stop: {
              state: "confirmed",
              epoch: 1,
              requestedAt: 1,
              proof: { kind: "ack", epoch: 1, at: 2 },
            },
          })
          await coordinator.checkpoint(id, {
            replay: "safe",
            sideEffects: [],
            trajectorySequence: 0,
          })
        }
        return coordinator
      }
      const decide = (choice: "retry_same_host" | "retry_host", hostRef?: string) => {
        const reenter = jest.fn(async () => undefined)
        return applyTeamRecoveryDecision(
          RUN,
          // Only the first was in doubt when the question was raised; the restart
          // that raised it parked the other one too.
          { subject: { choices: ALL_RECOVERY_CHOICES, uncertainChildIds: ["on-a"] } },
          "approve",
          { kind: "team_recovery", choice, ...(hostRef ? { hostRef } : {}) } as never,
          {
            control: (id, action) =>
              controlSquadRun({ runId: id }, action, { isLive: () => false, reenter }),
          }
        )
      }

      it("retry_same_host sends each one back to its own", async () => {
        await seedParkedRun()
        await seedRemoteChildren({ "on-a": "device:a", "on-b": "device:b" })
        await expect(decide("retry_same_host")).resolves.toEqual({
          applied: true,
          choice: "retry_same_host",
        })
        expect(await getDb().agentTeamChildRuns.get("on-a")).toMatchObject({
          status: "queued",
          retryHostRef: "device:a",
        })
        expect(await getDb().agentTeamChildRuns.get("on-b")).toMatchObject({
          status: "queued",
          retryHostRef: "device:b",
        })
      })

      it("retry_host sends all of them to the named one", async () => {
        await seedParkedRun()
        await seedRemoteChildren({ "on-a": "device:a", "on-b": "device:b" })
        await expect(decide("retry_host", "device:c")).resolves.toMatchObject({ applied: true })
        const children = await getDb().agentTeamChildRuns.toArray()
        expect(children.map((child) => child.retryHostRef)).toEqual(["device:c", "device:c"])
      })

      it("keeps the run parked when its hosts cannot be used, instead of moving the work here", async () => {
        process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH = "false"
        await seedParkedRun()
        await seedRemoteChildren({ "on-a": "device:a", "on-b": "device:b" })
        await expect(decide("retry_same_host")).resolves.toEqual({
          applied: false,
          choice: "retry_same_host",
          reason: "host_refused",
        })
        expect(await getDb().agentTeamChildRuns.get("on-a")).toMatchObject({
          status: "needs_input",
        })
        expect(await getDb().agentTeamRuns.get(RUN)).toMatchObject({
          status: "needs_input",
          recoveryReason: "uncertain_side_effect",
        })
      })
    })

    it("does not re-queue finished work or a teammate's superseded attempt", async () => {
      await seedParkedRun()
      const h = harness({
        listChildren: async () => [
          // Acknowledged since the question was raised: nothing left to retry.
          { id: "c1", taskId: "t1", status: "completed", updatedAt: 5 },
          { id: "c2-old", taskId: "t2", status: "failed", updatedAt: 1 },
          { id: "c2", taskId: "t2", status: "needs_input", updatedAt: 2 },
        ],
      })
      const result = await applyTeamRecoveryDecision(
        RUN,
        { subject },
        "approve",
        { kind: "team_recovery", choice: "retry_same_host" },
        h.deps
      )
      expect(result.applied).toBe(true)
      expect(h.retried).toEqual([["c2", undefined]])
    })

    it.each([false, true])(
      "restarts through the real launch transaction without replaying history (unsafe=%s)",
      async (unsafe) => {
        await seedParkedRun()
        const coordinator = createDurableTeamCoordinator()
        await coordinator.registerChild({
          runId: RUN,
          childRunId: "old-local",
          runtime: "claude",
          executorRegistry: "sidecar",
          teammateId: "m",
          taskId: "task",
          repositoryId: "repo",
          access: "read",
        })
        await coordinator.store.updateChild("old-local", { startedAt: 1, dispatchEpoch: 1 })
        if (unsafe)
          await coordinator.checkpoint("old-local", {
            trajectorySequence: 0,
            replay: "needs_input",
            sideEffects: [{ id: "old-write", kind: "Write", state: "unknown", replay: "unknown" }],
          })
        const runLifecycle = jest.fn(async () => undefined)
        const stopReplacedRun = jest.fn(async () => undefined)
        const result = await applyTeamRecoveryDecision(
          RUN,
          {
            subject: { choices: ALL_RECOVERY_CHOICES, uncertainChildIds: [] },
          },
          "approve",
          { kind: "team_recovery", choice: "restart_run" },
          {
            startReplacement: (input) =>
              startSquadRun(
                {
                  squadId: input.teamId,
                  goal: input.objective,
                  origin: "interactive",
                  triggeredFrom: { source: "ui" },
                  parentRunId: input.parentExecutionRunId,
                  executionConstraints: input.executionConstraints,
                },
                {
                  awaitRuntimeReady: async () => true,
                  loadStore: async () => ({
                    getTeam: () => ({ id: "team-1", task: "changed after launch", config: {} }),
                    getTeammates: () => [],
                    getTeamTasks: () => [],
                    updateTeam: () => undefined,
                  }),
                  evaluateReadiness: async () => ({ ready: true, blockers: [], evaluatedAt: 1 }),
                  runLifecycle,
                  stopReplacedRun,
                }
              ),
            control: (id, action) => controlSquadRun({ runId: id }, action),
          }
        )
        expect(result.applied).toBe(true)
        expect(stopReplacedRun).not.toHaveBeenCalled() // The recovery controller stopped the parent before launch.
        expect(runLifecycle).toHaveBeenCalledWith(
          expect.objectContaining({ requirePlanApprovalFloor: true, origin: "chat" })
        )
        expect((await getDb().agentTeamRuns.get(RUN))?.status).toBe("cancelled")
      }
    )
    const subject = {
      reason: "uncertain_side_effect",
      choices: [...ALL_RECOVERY_CHOICES],
      uncertainChildIds: ["c1", "c2"],
      hostRef: "host-a",
    }

    it("terminate stops the run", async () => {
      await seedParkedRun()
      const h = harness()
      const result = await applyTeamRecoveryDecision(
        RUN,
        { subject },
        "approve",
        { kind: "team_recovery", choice: "terminate" },
        h.deps
      )
      expect(result).toEqual({ applied: true, choice: "terminate" })
      expect(h.controlled).toEqual([[RUN, "stop"]])
    })

    it("a deny is a terminate", async () => {
      await seedParkedRun()
      const h = harness()
      const result = await applyTeamRecoveryDecision(RUN, { subject }, "deny", undefined, h.deps)
      expect(result.choice).toBe("terminate")
      expect(h.controlled).toEqual([[RUN, "stop"]])
    })

    it("retry_same_host re-queues the uncertain children where they ran, then resumes", async () => {
      await seedParkedRun()
      const h = harness()
      const result = await applyTeamRecoveryDecision(
        RUN,
        { subject },
        "approve",
        { kind: "team_recovery", choice: "retry_same_host" },
        h.deps
      )
      expect(result).toEqual({ applied: true, choice: "retry_same_host" })
      expect(h.retried).toEqual([
        ["c1", undefined],
        ["c2", undefined],
      ])
      expect(h.controlled).toEqual([[RUN, "resume"]])
    })

    it("retry_host names the host, and a refused cross-host move leaves the run parked", async () => {
      await seedParkedRun()
      const h = harness({
        retryChild: async () => {
          throw new Error("Cross-host retry requires a safe checkpoint")
        },
      })
      const result = await applyTeamRecoveryDecision(
        RUN,
        { subject },
        "approve",
        { kind: "team_recovery", choice: "retry_host", hostRef: "host-b" },
        h.deps
      )
      expect(result).toEqual({ applied: false, choice: "retry_host", reason: "cross_host_unsafe" })
      expect(h.controlled).toEqual([])
    })

    it("restart_run without proof neither cancels the old run nor launches a replacement", async () => {
      await seedParkedRun("stop_unconfirmed")
      const coordinator = createDurableTeamCoordinator()
      await coordinator.registerChild({
        runId: RUN,
        childRunId: "unconfirmed",
        teammateId: "m",
        taskId: "task",
        repositoryId: "repo",
        access: "read",
      })
      await coordinator.store.claimDispatchLease({
        childRunId: "unconfirmed",
        leaseId: "remote-unconfirmed",
        hostRef: "host-a",
        now: 1,
      })
      await coordinator.checkpoint("unconfirmed", {
        replay: "safe",
        sideEffects: [],
        trajectorySequence: 0,
      })
      const startReplacement = jest.fn(async () => ({
        started: true,
        executionRunId: "replacement",
      }))
      const result = await applyTeamRecoveryDecision(
        RUN,
        { subject },
        "approve",
        { kind: "team_recovery", choice: "restart_run" },
        { startReplacement }
      )
      expect(result).toMatchObject({ applied: false, reason: "stop_unconfirmed" })
      expect(startReplacement).not.toHaveBeenCalled()
      expect(await getDb().agentTeamRuns.get(RUN)).toMatchObject({
        status: "needs_input",
        recoveryReason: "stop_unconfirmed",
      })
      expect(
        (await getDb().executionRunEvents.toArray()).some((event) => event.type === "run.cancelled")
      ).toBe(false)
    })

    it("restart_run stops the parent before launching a linked replacement", async () => {
      await seedParkedRun()
      const order: string[] = []
      const h = harness({
        startReplacement: async (input) => {
          order.push(`start:${input.parentExecutionRunId}`)
          return { started: true, executionRunId: "execution:team:run_new" }
        },
        control: async (_runId, action) => {
          order.push(action)
          return { ok: true }
        },
      })
      const result = await applyTeamRecoveryDecision(
        RUN,
        { subject },
        "approve",
        { kind: "team_recovery", choice: "restart_run" },
        h.deps
      )
      expect(result).toEqual({
        applied: true,
        choice: "restart_run",
        replacementExecutionRunId: "execution:team:run_new",
      })
      expect(order).toEqual(["stop", `start:${EXECUTION}`])
    })

    it("a refused replacement does not undo the confirmed parent stop", async () => {
      await seedParkedRun()
      const h = harness({
        startReplacement: async () => ({ started: false, reason: "not_ready" }),
      })
      const result = await applyTeamRecoveryDecision(
        RUN,
        { subject },
        "approve",
        { kind: "team_recovery", choice: "restart_run" },
        h.deps
      )
      expect(result).toEqual({ applied: false, choice: "restart_run", reason: "restart_refused" })
      expect(h.controlled).toEqual([[RUN, "stop"]])
    })

    it("refuses a choice the interrupt did not offer", async () => {
      await seedParkedRun("squad_not_ready")
      const h = harness()
      const result = await applyTeamRecoveryDecision(
        RUN,
        { subject: { ...subject, choices: [...LEGACY_RECOVERY_CHOICES] } },
        "approve",
        { kind: "team_recovery", choice: "retry_same_host" },
        h.deps
      )
      expect(result).toEqual({
        applied: false,
        choice: "retry_same_host",
        reason: "choice_not_offered",
      })
      expect(h.retried).toEqual([])
    })
  })

  describe("applyTeamRecoveryFromControl", () => {
    it("stops before the next retry or resume when the original claim was taken over", async () => {
      await seedParkedRun()
      await seedInterrupt("claimed-recovery", "pending", {
        choices: [...ALL_RECOVERY_CHOICES],
        uncertainChildIds: ["c1", "c2"],
      })
      await getDb().executionRunInterrupts.update("claimed-recovery", {
        decidingClaim: { token: "original", action: "approve", at: Date.now() },
      })
      const retried: string[] = []
      const h = harness({
        claimToken: "original",
        retryChild: async (id) => {
          retried.push(id)
          await getDb().executionRunInterrupts.update("claimed-recovery", {
            decidingClaim: { token: "replacement", action: "deny", at: Date.now() },
          })
        },
      })
      await expect(
        applyTeamRecoveryFromControl(
          {
            runId: EXECUTION,
            action: "approve",
            interruptId: "claimed-recovery",
            idempotencyKey: "old-owner",
            expectedRevision: 1,
            actor: {},
            reviewDecision: { kind: "team_recovery", choice: "retry_same_host" },
          },
          h.deps
        )
      ).rejects.toThrow("interrupt_resolved")
      expect(retried).toEqual(["c1"])
      expect(h.controlled).toEqual([])
      expect((await getDb().agentTeamRuns.get(RUN))?.status).toBe("needs_input")
    })

    it("reads the interrupt behind the command and applies its stored decision", async () => {
      await seedParkedRun()
      await seedInterrupt("int-ctl", "pending", {
        reason: "uncertain_side_effect",
        choices: [...ALL_RECOVERY_CHOICES],
        uncertainChildIds: ["c1"],
      })
      const h = harness()
      const result = await applyTeamRecoveryFromControl(
        {
          runId: EXECUTION,
          action: "approve",
          idempotencyKey: "k",
          expectedRevision: 1,
          actor: {},
          interruptId: "int-ctl",
          reviewDecision: { kind: "team_recovery", choice: "retry_same_host" },
        },
        h.deps
      )
      expect(result).toEqual({ applied: true, choice: "retry_same_host" })
      expect(h.retried).toEqual([
        ["c1", undefined],
        ["c2", undefined],
      ])
    })

    it("refuses a command whose interrupt is not a recovery", async () => {
      await seedParkedRun()
      await getDb().executionRunInterrupts.add({
        id: "int-plan",
        runId: EXECUTION,
        type: "plan_approval",
        status: "pending",
        title: "plan",
        createdAt: 1,
        expiresAt: 10_000_000,
      } as ExecutionRunInterrupt)
      const result = await applyTeamRecoveryFromControl(
        {
          runId: EXECUTION,
          action: "approve",
          idempotencyKey: "k",
          expectedRevision: 1,
          actor: {},
          interruptId: "int-plan",
        },
        harness().deps
      )
      expect(result).toMatchObject({ applied: false, reason: "not_a_recovery" })
    })
  })
})
