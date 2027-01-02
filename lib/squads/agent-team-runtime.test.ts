/**
 * Tests for the F-path synthesizer (ADR-0022, durable-only under ADR-0169).
 * The legacy in-place orchestrator was rewritten to a thin synthesizer that
 * delegates to workflow runtime. Tests below exercise the contract:
 *  - storeReader / storeWriter shape
 *  - plan-approval gate as a durable Squad review (interrupt + receipt)
 *  - terminal status mapping ({completed, failed, cancelled})
 *  - double-start prevention via inflightControllers
 *
 * Every team here carries the two bindings the coordinator requires, and the
 * Registry controller plus the environment setup executor are mocked, so the
 * durable admission path runs for real against the Dexie fixture.
 */

// The Registry workspace controller opens Bundle Turn leases through the
// native task-workspace crate. A fake keeps the durable dispatch path honest
// (leases are opened and settled) without a Registry.
const abortWorkspaceMock = jest.fn(async () => undefined)
// `var` avoids TDZ when mocked modules run during top-level imports.
// eslint-disable-next-line no-var
var mockDesktopRuntimeForTest = false
const resolveSendOptionsHook = jest.fn<Promise<Record<string, unknown>> | null, [unknown]>(
  () => null
)
const runAndCaptureHook = jest.fn<
  Promise<{ text: string }> | null,
  [string, string, unknown, unknown]
>(() => null)
jest.mock("@/lib/platform/capabilities", () => {
  const actual = jest.requireActual("@/lib/platform/capabilities")
  return {
    ...actual,
    detectHostProfile: () => (mockDesktopRuntimeForTest ? "desktop" : actual.detectHostProfile()),
  }
})
jest.mock("@/lib/claude/build-options", () => {
  const actual = jest.requireActual("@/lib/claude/build-options")
  return {
    ...actual,
    resolveSendOptions: (...args: [unknown]) => {
      const overridden = resolveSendOptionsHook(...args)
      return overridden ?? actual.resolveSendOptions(...args)
    },
  }
})
jest.mock("@/lib/ai/agent/execution/run-and-capture", () => {
  const actual = jest.requireActual("@/lib/ai/agent/execution/run-and-capture")
  return {
    ...actual,
    runAndCaptureAssistantReply: (...args: [string, string, unknown, unknown]) => {
      const overridden = runAndCaptureHook(...args)
      return overridden ?? actual.runAndCaptureAssistantReply(...args)
    },
  }
})
const createProviderModelHook = jest.fn<unknown, []>(() => null)
jest.mock("@/lib/ai/provider-consumption", () => {
  const actual = jest.requireActual("@/lib/ai/provider-consumption")
  return {
    ...actual,
    createFeatureProviderModel: (...args: unknown[]) =>
      createProviderModelHook() ?? actual.createFeatureProviderModel(...args),
  }
})
jest.mock("@/lib/git/commands", () => ({
  ...jest.requireActual("@/lib/git/commands"),
  gitStackSetParent: jest.fn(async () => undefined),
  gitStackValidate: jest.fn(async () => [
    { branch: "a", parent: "main", head: "sha-a", containsParent: true, checkedOutIn: null },
    { branch: "b", parent: "a", head: "sha-b", containsParent: true, checkedOutIn: null },
  ]),
}))
let outboundSettings: object = { agentPermissions: {} }
jest.mock("@/lib/policy/action-review/plan-context", () => ({
  ...jest.requireActual("@/lib/policy/action-review/plan-context"),
  readAppSettings: () => outboundSettings,
}))
jest.mock("@/lib/integrations/outbound-hold", () => ({
  pushHeldIntegrationJob: jest.fn(async () => undefined),
  withdrawHeldIntegrationJob: jest.fn(),
}))
const executeEnvironmentMock = jest.fn(async (_input?: unknown) => ({ success: true }))
jest.mock("@/lib/terminal/ssh-workspace-git", () => ({
  ...jest.requireActual("@/lib/terminal/ssh-workspace-git"),
  createSshWorkspaceGit: () => ({
    remoteRoot: "/srv/link",
    realRoot: async () => "/srv/physical",
    git: async ([command]: string[]) => {
      if (command === "for-each-ref") return { stdout: "", stderr: "", exitCode: 0 }
      throw new Error("member checkout failed")
    },
  }),
}))
const getProjectEnvironmentVersionMock = jest.fn()
jest.mock("@/lib/db/project-environments", () => ({
  ...jest.requireActual("@/lib/db/project-environments"),
  getProjectEnvironmentVersion: (...args: unknown[]) => getProjectEnvironmentVersionMock(...args),
}))
const updateRunIfCurrentMock = jest.fn()
const beforeListChildrenMock = jest.fn(async () => undefined)
jest.mock("@/lib/db/agent-team-runtime", () => ({
  ...jest.requireActual("@/lib/db/agent-team-runtime"),
  settleAgentTeamRunIfCurrent: (...args: unknown[]) => updateRunIfCurrentMock(...args),
  listAgentTeamChildRuns: async (...args: unknown[]) => {
    await beforeListChildrenMock()
    return jest.requireActual("@/lib/db/agent-team-runtime").listAgentTeamChildRuns(...args)
  },
}))
import type { TurnMeter } from "@/lib/usage/turn-meter"
import type { WorkspaceBundleTurnLease } from "@/lib/task-workspace/run-lease"
import type { TaskRun } from "@/lib/task-workspace/types"
import type {
  AgentTeamRegistryWorkspaceController,
  AgentTeamRegistryWorkspaceControllerOptions,
  AgentTeamWorkspaceReconcileResult,
  OpenAgentTeamWorkspaceDispatch,
} from "./workspace/registry-controller"

function buildTypedWorkspaceLeaseFixture(
  options: AgentTeamRegistryWorkspaceControllerOptions,
  input: OpenAgentTeamWorkspaceDispatch
): WorkspaceBundleTurnLease {
  const primary =
    options.roots.find((root) => root.logicalRootId === input.repositoryId) ?? options.roots[0]!
  const primaryAlias =
    options.roots.length > 1
      ? `/alias/${input.taskId}/${primary.logicalRootId}`
      : `/alias/${input.taskId}`
  const additionalAliases = options.roots
    .filter((root) => root.logicalRootId !== primary.logicalRootId)
    .map((root) => `/alias/${input.taskId}/${root.logicalRootId}`)
  const makeTaskRun = (logicalRootId: string, executionRoot: string): TaskRun => ({
    runId: `ws-${input.taskId}-${logicalRootId}`,
    taskId: `task:team:${options.runId}`,
    parentRunId: null,
    agentId: input.teammateId,
    agentKind: "agent-team",
    executionRoot,
    isolationKind: "gitWorktree",
    isolationRef: null,
    workspaceId: `workspace-${logicalRootId}`,
    base: options.base,
    workspaceKey: input.workspaceKey ?? null,
    executionRunId: options.runId,
    traceId: input.traceId ?? null,
    turnId: `turn-${input.taskId}`,
    attemptId: "a1",
    providerAttemptId: null,
    surface: "team",
    trackingPolicy: { generatedOutputRoots: [], autoDetect: true },
    baselineRevision: 0,
    state: "running",
    createdAt: 1,
    settledAt: null,
  })
  const primaryRun = makeTaskRun(primary.logicalRootId, primaryAlias)
  return {
    bundleTurnId: `bundle-turn-${input.taskId}`,
    bundleId: `bundle-${options.runId}-${input.taskId}`,
    run: primaryRun,
    runs: options.roots.map((root) => {
      const alias =
        root.logicalRootId === primary.logicalRootId
          ? primaryAlias
          : `/alias/${input.taskId}/${root.logicalRootId}`
      return {
        workspaceId: `workspace-${root.logicalRootId}`,
        logicalRootIds: [root.logicalRootId],
        run:
          root.logicalRootId === primary.logicalRootId
            ? primaryRun
            : makeTaskRun(root.logicalRootId, alias),
      }
    }),
    primaryAlias,
    additionalAliases,
    settle: async () => [],
    abort: async () => {
      await abortWorkspaceMock()
      return []
    },
  } satisfies WorkspaceBundleTurnLease
}

type FakeControllerSurface = Pick<
  AgentTeamRegistryWorkspaceController,
  | "openDispatch"
  | "recordDispatchResult"
  | "recordChildResult"
  | "getDispatchSourceRoot"
  | "getDispatchExecutionRoot"
  | "recover"
  | "reconcile"
>

const reconcileMock = jest.fn<Partial<AgentTeamWorkspaceReconcileResult>, []>(() => ({}))
const recoverWorkspacesMock = jest.fn()

const openWorkspaceDispatchMock = jest.fn()

jest.mock("./workspace/registry-controller", () => ({
  AgentTeamRegistryWorkspaceController: class FakeController implements FakeControllerSurface {
    constructor(public readonly options: AgentTeamRegistryWorkspaceControllerOptions) {}
    async openDispatch(input: OpenAgentTeamWorkspaceDispatch): Promise<WorkspaceBundleTurnLease> {
      openWorkspaceDispatchMock(input)
      return buildTypedWorkspaceLeaseFixture(this.options, input)
    }
    recordDispatchResult(): void {}
    recordChildResult(): void {}
    getDispatchSourceRoot(taskId: string): string | undefined {
      void taskId
      return this.options.roots[0]?.sourceRoot
    }
    getDispatchExecutionRoot(): string | undefined {
      return undefined
    }
    async recover(children: Parameters<FakeControllerSurface["recover"]>[0]): Promise<void> {
      recoverWorkspacesMock(children)
    }
    async reconcile(options: {
      mode: AgentTeamWorkspaceReconcileResult["mode"]
    }): Promise<AgentTeamWorkspaceReconcileResult> {
      return {
        mode: options.mode,
        branches: [],
        handles: [],
        summary: "reconciled",
        ...reconcileMock(),
      }
    }
  },
}))
jest.mock("@/lib/squads/squad-readiness", () => {
  const actual = jest.requireActual("@/lib/squads/squad-readiness")
  return { ...actual, evaluateSquadReadiness: jest.fn(actual.evaluateSquadReadiness) }
})
jest.mock("@/lib/project-environment/executor", () => ({
  executeProjectEnvironment: (input: unknown) => executeEnvironmentMock(input),
}))
// Mock plugin hooks so we don't need to boot the plugin store.
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: jest.fn(() => ({
    dispatchWorkflowStart: jest.fn(),
    dispatchWorkflowStepComplete: jest.fn(),
    dispatchWorkflowComplete: jest.fn(),
    dispatchWorkflowError: jest.fn(),
    dispatchWorkflowNodeStart: jest.fn(),
    dispatchWorkflowNodeComplete: jest.fn(),
    dispatchWorkflowNodeError: jest.fn(),
  })),
  getPluginLifecycleHooks: jest.fn(() => ({
    dispatchOnTeamStart: jest.fn(),
    dispatchOnTeamPlanReady: jest.fn(),
    dispatchOnTeammateClaim: jest.fn(),
    dispatchOnTeammateRelease: jest.fn(),
    dispatchOnTeamBudgetWarn: jest.fn(),
    dispatchOnTeamComplete: jest.fn(),
    dispatchOnAgentStart: jest.fn(),
    dispatchOnAgentComplete: jest.fn(),
    dispatchOnAgentError: jest.fn(),
    dispatchOnConsensusOpened: jest.fn(),
    dispatchOnConsensusVoted: jest.fn(),
    dispatchOnConsensusResolved: jest.fn(),
    dispatchOnSharedMemoryWrite: jest.fn(),
    dispatchOnSharedMemoryDelete: jest.fn(),
    dispatchOnTeamDelegationStart: jest.fn(),
    dispatchOnTeamDelegationComplete: jest.fn(),
  })),
}))

jest.mock("@/lib/ai/agent/agent-executor", () => ({
  executeAgent: jest.fn(),
}))
import { executeAgent } from "@/lib/ai/agent/agent-executor"

// Stub the twin runtime so the per-run twin block is observable without the
// vector store / Dexie. Returning no twinDeps keeps every non-twin test's
// behavior identical to before this feature existed.
jest.mock("./teammate/twin-context", () => ({
  resolveTeamTwinRuntime: jest.fn(async () => ({ availableTwins: [] })),
  applyTeammateTwinContext: jest.fn(async (i: { baseSystemPrompt: string }) => ({
    systemPrompt: i.baseSystemPrompt,
    applied: false,
  })),
  searchTwinKnowledge: jest.fn(async () => ({ hits: [], degraded: false })),
  gatherTeamTwins: jest.fn(async () => []),
}))
import { resolveTeamTwinRuntime } from "./teammate/twin-context"
const resolveTeamTwinRuntimeMock = resolveTeamTwinRuntime as jest.Mock

import { getDb } from "@/lib/db/schema"
import { createSquadRunRecords } from "./squad/squad-run-records"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  approveAndPublishGithubStack,
  declineGithubStackPublish,
  prepareAndPublishGithubStack,
} from "./delivery/github-delivery-adapter"
import { runSquadLifecycle } from "./squad/squad-lifecycle-runner"
import { controlSquadRun } from "./durable/durable-control"
import { watchSquadRunSettlement } from "./squad/watch-squad-run"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import { createDeliveryGraphService } from "./delivery/delivery-graph"
import { STACKED_DELIVERY_DEFAULTS } from "@/lib/stack/team-policy"
import { createIntegrationAccount } from "@/lib/db/integrations"
import { resolveGithubReader } from "@/lib/integrations/github-read-credential"
import { GITHUB_DOT_COM } from "@/lib/github/host"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  runTeamLifecycle,
  abortTeam,
  __getInflightControllerForTesting,
  getInflightTeamRunId,
  parseProposedPlan,
  __resetInflightForTesting,
  type RunTeamLifecycleDeps,
} from "./agent-team-runtime"
import { __setSquadReviewTestHooksForTesting, settleSquadReview } from "./gates/squad-review-gate"
import type { SquadReviewKind } from "@cognia/plugin-contract/types/execution/run"
import { getTeamRunContext } from "./team-run-context"
import { runSquadTaskTool } from "./autonomy/task-tools"
import type {
  AgentTeam,
  AgentTeammate,
  AgentTeamTask,
} from "@cognia/plugin-contract/types/agent/agent-team"

type PlanApprovalRequest = Parameters<NonNullable<RunTeamLifecycleDeps["planApprovalDelegate"]>>[0]

const lead: AgentTeammate = {
  id: "lead-1",
  teamId: "team-1",
  name: "Lead",
  description: "lead",
  role: "lead",
  status: "idle",
  config: {},
  completedTaskIds: [],
  tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  progress: 0,
  createdAt: new Date(),
} as AgentTeammate

const worker = (id: string): AgentTeammate =>
  ({
    id,
    teamId: "team-1",
    name: id,
    description: "",
    role: "teammate",
    status: "idle",
    config: {},
    completedTaskIds: [],
    tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    progress: 0,
    createdAt: new Date(),
  }) as AgentTeammate

const baseTeam: AgentTeam = {
  id: "team-1",
  projectId: "project-1",
  name: "Test",
  description: "",
  task: "do a thing",
  status: "idle",
  config: {
    maxTeammates: 5,
    maxConcurrentTeammates: 2,
    executionMode: "coordinated",
    displayMode: "expanded",
    repositories: [{ id: "primary", role: "primary", path: "/repo", writable: true }],
    environmentRef: { environmentId: "env-1", versionId: "env-1:v1" },
    // The mocked executor writes no diff and runs no tests. The evidence gate
    // is exercised by `durable-dispatch.test.ts`, not here.
    evidencePolicy: {
      requireActivity: false,
      requireOutcome: false,
      requireCodeDiff: false,
      requireVerification: false,
      requireVisualForUi: false,
    },
  },
  leadId: "lead-1",
  teammateIds: ["lead-1", "w1", "w2"],
  taskIds: [],
  messageIds: [],
  progress: 0,
  totalTokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  createdAt: new Date(),
} as AgentTeam

const task = (id: string, deps: string[] = []): AgentTeamTask =>
  ({
    id,
    teamId: "team-1",
    title: id,
    description: `desc ${id}`,
    status: "pending",
    priority: "normal",
    dependencies: deps,
    tags: [],
    createdAt: new Date(),
    order: 0,
  }) as AgentTeamTask

const buildDeps = (
  team: AgentTeam,
  tasks: AgentTeamTask[],
  members: AgentTeammate[]
): RunTeamLifecycleDeps & {
  _messages: Array<Record<string, unknown>>
  _taskStatuses: Record<string, string>
} => {
  const messages: Array<Record<string, unknown>> = []
  const taskStatuses: Record<string, string> = {}
  return {
    storeReader: {
      getTeam: (id: string) => (id === team.id ? team : undefined),
      getTeammates: () => members,
      getTeamTasks: () => tasks,
    },
    storeWriter: {
      addMessage: (m) => {
        messages.push(m as unknown as Record<string, unknown>)
      },
      setTaskStatus: (id: string, status: string) => {
        taskStatuses[id] = status
      },
      updateTeammate: () => {},
    },
    runLeadPlanning: jest.fn(async () => ({
      planText: '```json\n{"summary":"x","steps":[]}\n```',
    })),
    notifierDeps: {
      toast: () => {},
      osNotify: async () => {},
      log: async () => {},
    },
    _messages: messages,
    _taskStatuses: taskStatuses,
  }
}

const dbFixture = createDbTestFixture()

/**
 * Answer the newest pending Squad review of `kind`, the way the control plane
 * would, once it exists. Polls because the lifecycle opens the interrupt on
 * its own schedule.
 */
async function answerPendingReview(
  kind: SquadReviewKind,
  outcome: "approve" | "deny",
  extra: Record<string, unknown> = {}
): Promise<void> {
  const deadline = Date.now() + 4_000
  while (Date.now() < deadline) {
    const pending = (
      await getDb().executionRunInterrupts.where("status").equals("pending").toArray()
    )
      .filter((row) => row.reviewKind === kind)
      .sort((a, b) => b.createdAt - a.createdAt)
    const row = pending[0]
    if (row) {
      const parts = row.id.split(":")
      // action-review:squad-review:<runId>:<kind>:<instance>
      const runId = parts[2]!
      const instance = parts.slice(4).join(":")
      await settleSquadReview({ runId, kind, instance }, { kind, outcome, ...extra } as never, {
        authority: "human",
        actorKind: "local-user",
      })
      return
    }
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`no pending ${kind} review appeared`)
}

async function pendingReviews(kind: SquadReviewKind) {
  return (await getDb().executionRunInterrupts.where("status").equals("pending").toArray()).filter(
    (row) => row.reviewKind === kind
  )
}

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  outboundSettings = { agentPermissions: {} }
  beforeListChildrenMock.mockReset().mockResolvedValue(undefined)
  getProjectEnvironmentVersionMock
    .mockReset()
    .mockImplementation(
      jest.requireActual("@/lib/db/project-environments").getProjectEnvironmentVersion
    )
  updateRunIfCurrentMock
    .mockReset()
    .mockImplementation(
      jest.requireActual("@/lib/db/agent-team-runtime").settleAgentTeamRunIfCurrent
    )
  abortWorkspaceMock.mockReset().mockResolvedValue(undefined)
  openWorkspaceDispatchMock.mockReset()
  reconcileMock.mockReset().mockReturnValue({})
  recoverWorkspacesMock.mockReset()
  executeEnvironmentMock.mockReset().mockResolvedValue({ success: true })
  await dbFixture.restore()
  await getDb().workflowRuns.clear()
  await getDb().workflowRunEvents.clear()
  await getDb().projectEnvironmentVersions.put({
    id: "env-1:v1",
    environmentId: "env-1",
    projectId: "project-1",
    version: 1,
    name: "dev",
    setupScript: { default: "" },
    actions: [],
    variables: {},
    keyringReferences: [],
    policy: { requiredRuntimeCapabilities: [] },
    createdAt: 1,
  })
  __resetInflightForTesting()
  // Disable Dexie.liveQuery's 3000ms cache-TTL timer in Node tests so the
  // polling hook drives review wakeups without leaving open timer handles.
  __setSquadReviewTestHooksForTesting({ pollIntervalMs: 10, subscribe: () => () => {} })
  ;(executeAgent as jest.Mock).mockReset()
})

afterEach(() => {
  __resetInflightForTesting()
  __setSquadReviewTestHooksForTesting(null)
})

afterAll(dbFixture.dispose)

describe("parseProposedPlan", () => {
  it("parses a fenced ```json block", () => {
    const r = parseProposedPlan('```json\n{"a":1}\n```')
    expect(r).toEqual({ ok: true, plan: { a: 1 } })
  })

  it("returns ok:false for empty input", () => {
    expect(parseProposedPlan("")).toMatchObject({ ok: false, reason: "empty plan text" })
  })

  it("returns ok:false for malformed JSON", () => {
    const r = parseProposedPlan("not json")
    expect(r.ok).toBe(false)
  })
})

describe("runTeamLifecycle (F-path synthesizer)", () => {
  it.each(["success", "failure", "cancel", "cancel-race", "refused"] as const)(
    "round 4: real Squad hold, approval/publish %s releases its settlement watcher",
    async (outcome) => {
      const runId = `held-publish-${outcome}`
      const team = {
        ...baseTeam,
        taskIds: ["publish-task"],
        config: {
          ...baseTeam.config,
          workingDir: "/repo",
          githubDeliveryPolicy: STACKED_DELIVERY_DEFAULTS,
        },
      }
      const previousStore = useAgentTeamStore.getState()
      useAgentTeamStore.setState({
        teams: { [team.id]: team },
        teammates: { [lead.id]: lead, w1: worker("w1") },
        tasks: { "publish-task": task("publish-task") },
      })
      let stop: (() => void) | undefined
      try {
        await createSquadRunRecords({
          runId,
          teamId: team.id,
          objective: "Publish",
          origin: "interactive",
          startedAt: Date.now(),
          localAuthorization: LOCAL_PERSON_RUN,
          executionConstraints: {
            version: 1,
            teamConfig: team.config,
            origin: "interactive",
            triggeredFrom: { source: "ui" },
            requirePlanApprovalFloor: false,
          },
        })
        await createDeliveryGraphService({}).create({
          id: `graph-${runId}`,
          runId,
          repositories: [
            {
              repositoryId: "primary",
              baseBranch: "main",
              layers: [
                { id: "layer-a", branch: "a", title: "A" },
                { id: "layer-b", branch: "b", title: "B" },
              ],
            },
          ],
        })
        const account = await createIntegrationAccount("github-delivery", {
          integrationId: "github",
          providerId: "github-pat",
          authSessionId: "pat",
          remoteAccountId: "me",
          label: "PAT",
        })
        const request = jest.fn(async (route: string) => {
          if (outcome === "failure" && route.startsWith("POST"))
            throw new Error("publish unavailable")
          return route.startsWith("GET")
            ? { status: 200, headers: {}, data: [] }
            : {
                status: 201,
                headers: {},
                data: {
                  number: 1,
                  html_url: "https://github.com/acme/repo/pull/1",
                  head: { sha: "sha" },
                },
              }
        })
        const resolveTeamRepo = async () => ({
          fullName: "acme/repo",
          defaultBranch: "main",
          defaultBranchExists: true,
        })
        const resolveOctokit: NonNullable<RunTeamLifecycleDeps["resolvePrObserveOctokit"]> = async (
          repo,
          _host,
          context
        ) => {
          const reader = await resolveGithubReader(repo, GITHUB_DOT_COM, context, {
            listAccounts: async () => [account],
            hostForSession: async () => GITHUB_DOT_COM,
            open: async () => ({ token: "pat" }) as never,
          })
          expect(reader.kind).toBe("account")
          return reader.kind === "account" ? { request } : null
        }
        outboundSettings = {
          agentPermissions: { outboundAuthorizationByCategory: { github: "enforce" } },
        }
        ;(executeAgent as jest.Mock).mockResolvedValue({ channel: "text", text: "done" })
        const deps = buildDeps(team, [task("publish-task")], [lead, worker("w1")])
        await runSquadLifecycle(
          { teamId: team.id, runId },
          {
            runtimeDeps: {
              runLeadPlanning: deps.runLeadPlanning,
              notifierDeps: deps.notifierDeps,
              resolveTeamRepo,
              resolvePrObserveOctokit: resolveOctokit,
            },
          }
        )
        expect(await getDb().agentTeamRuns.get(runId)).toMatchObject({
          status: "needs_input",
          recoveryReason: "delivery_awaiting_approval",
        })
        expect(await getDb().executionRuns.get(`execution:team:${runId}`)).toMatchObject({
          status: "waiting",
        })
        expect(request.mock.calls.filter(([route]) => route.startsWith("POST"))).toHaveLength(0)
        const settled = jest.fn()
        stop = watchSquadRunSettlement({
          executionRunId: `execution:team:${runId}`,
          onSettled: settled,
          subscribeDexie: false,
          pollIntervalMs: 5,
        })
        if (outcome === "refused") {
          const { repositoryTarget } = await import("@/lib/policy/action-review/outbound-targets")
          await declineGithubStackPublish(team, runId, [repositoryTarget("acme/repo")!])
          expect(await getDb().agentTeamRuns.get(runId)).toMatchObject({
            status: "needs_input",
            recoveryReason: "delivery_refused",
          })
          expect(await getDb().executionRuns.get(`execution:team:${runId}`)).toMatchObject({
            status: "waiting",
          })
          expect(request.mock.calls.filter(([route]) => route.startsWith("POST"))).toHaveLength(0)
          expect(settled).not.toHaveBeenCalled()
          return
        }
        if (outcome === "cancel") {
          await controlSquadRun({ runId }, "stop")
        } else if (outcome === "cancel-race") {
          let release!: () => void
          let entered!: () => void
          const blocked = new Promise<void>((resolve) => {
            release = resolve
          })
          const started = new Promise<void>((resolve) => {
            entered = resolve
          })
          beforeListChildrenMock.mockImplementationOnce(async () => {
            entered()
            await blocked
          })
          const stopping = controlSquadRun({ runId }, "stop")
          await started
          try {
            await approveAndPublishGithubStack(team, runId, {
              resolveTeamRepo,
              resolveOctokit,
              pushLayers: async () => {},
            })
          } finally {
            release()
          }
          await expect(stopping).resolves.toMatchObject({
            ok: false,
            reason: "already_terminal",
            status: "completed",
          })
        } else {
          const publish = approveAndPublishGithubStack(team, runId, {
            resolveTeamRepo,
            resolveOctokit,
            pushLayers: async () => {},
          })
          if (outcome === "failure") await expect(publish).rejects.toThrow("publish unavailable")
          else await expect(publish).resolves.toBe(`graph-${runId}`)
        }
        if (outcome === "success" || outcome === "cancel-race") {
          expect(request.mock.calls.filter(([route]) => route.startsWith("POST"))).toHaveLength(2)
        }
        const status =
          outcome === "success" || outcome === "cancel-race"
            ? "completed"
            : outcome === "cancel"
              ? "cancelled"
              : "failed"
        expect(await getDb().agentTeamRuns.get(runId)).toMatchObject({ status })
        expect(await getDb().executionRuns.get(`execution:team:${runId}`)).toMatchObject({ status })
        const deadline = Date.now() + 1_000
        while (settled.mock.calls.length === 0 && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 5))
        expect(settled).toHaveBeenCalledTimes(1)
        expect(settled).toHaveBeenCalledWith(status)
      } finally {
        stop?.()
        useAgentTeamStore.setState(previousStore, true)
      }
    }
  )

  it("refuses stack publish with 0 GitHub calls when the Squad run carries undisclosed personal marks", async () => {
    const runId = "held-publish-tainted"
    const team = {
      ...baseTeam,
      taskIds: ["publish-task"],
      config: {
        ...baseTeam.config,
        workingDir: "/repo",
        githubDeliveryPolicy: {
          ...STACKED_DELIVERY_DEFAULTS,
          consent: { by: "local-user" as const, at: 1, repositoryPaths: ["/repo"] },
        },
      },
    }
    const previousStore = useAgentTeamStore.getState()
    useAgentTeamStore.setState({
      teams: { [team.id]: team },
      teammates: { [lead.id]: lead, w1: worker("w1") },
      tasks: { "publish-task": task("publish-task") },
    })
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {})
    try {
      await createSquadRunRecords({
        runId,
        teamId: team.id,
        objective: "Publish",
        origin: "interactive",
        startedAt: Date.now(),
        localAuthorization: LOCAL_PERSON_RUN,
        executionConstraints: {
          version: 1,
          teamConfig: team.config,
          origin: "interactive",
          triggeredFrom: { source: "ui" },
          requirePlanApprovalFloor: false,
        },
      })
      await createDeliveryGraphService({}).create({
        id: `graph-${runId}`,
        runId,
        repositories: [
          {
            repositoryId: "primary",
            baseBranch: "main",
            layers: [
              { id: "tainted-a", branch: "a", title: "A" },
              { id: "tainted-b", branch: "b", title: "B" },
            ],
          },
        ],
      })
      const { addPersonalMarksToRun } = await import("@/lib/execution/personal-marks")
      await addPersonalMarksToRun({ executionRunId: `execution:team:${runId}` }, [
        { person: { kind: "local-person" }, source: "lark-user", markedAt: 1 },
      ])
      const request = jest.fn()
      const resolveOctokit = jest.fn(async () => ({ request }))
      outboundSettings = {
        agentPermissions: { outboundAuthorizationByCategory: { github: "enforce" } },
      }
      ;(executeAgent as jest.Mock).mockResolvedValue({ channel: "text", text: "done" })
      const deps = buildDeps(team, [task("publish-task")], [lead, worker("w1")])
      await runSquadLifecycle(
        { teamId: team.id, runId },
        {
          runtimeDeps: {
            runLeadPlanning: deps.runLeadPlanning,
            notifierDeps: deps.notifierDeps,
            resolveTeamRepo: async () => ({
              fullName: "acme/repo",
              defaultBranch: "main",
              defaultBranchExists: true,
            }),
            resolvePrObserveOctokit: resolveOctokit,
          },
        }
      )
      expect(await getDb().agentTeamRuns.get(runId)).toMatchObject({
        status: "needs_input",
        recoveryReason: "delivery_failed",
      })
      expect(resolveOctokit).not.toHaveBeenCalled()
      expect(request).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
      useAgentTeamStore.setState(previousStore, true)
    }
  })
  it.each(["hold", "failure"] as const)(
    "settles the real finally after publication %s without leaking its execution",
    async (mode) => {
      const runId = `publish-${mode}`
      await createSquadRunRecords({
        runId,
        teamId: baseTeam.id,
        objective: "Publish",
        origin: "interactive",
        startedAt: Date.now(),
        localAuthorization: LOCAL_PERSON_RUN,
      })
      ;(executeAgent as jest.Mock).mockResolvedValue({ channel: "text", text: "done" })
      const operation = runTeamLifecycle(baseTeam.id, {
        ...buildDeps(baseTeam, [task("publish-task")], [lead, worker("w1")]),
        runId,
        beforeCompletion: async () => {
          if (mode === "failure") throw new Error("publication failed")
          await getDb().agentTeamRuns.update(runId, {
            status: "needs_input",
            recoveryReason: "delivery_awaiting_approval",
          })
        },
      })
      if (mode === "failure") await expect(operation).rejects.toThrow("publication failed")
      else await operation
      expect(await getDb().executionRuns.get(`execution:team:${runId}`)).toMatchObject({
        status: mode === "hold" ? "waiting" : "failed",
      })
      expect(__getInflightControllerForTesting(baseTeam.id)).toBeUndefined()
    }
  )
  it("publishes with PAT in the real finally before terminal settlement", async () => {
    const runId = "run-publish-finally"
    await createSquadRunRecords({
      runId,
      teamId: baseTeam.id,
      objective: "Publish",
      origin: "interactive",
      startedAt: Date.now(),
      localAuthorization: LOCAL_PERSON_RUN,
    })
    // The real finally calls the real publisher and PAT resolver before its
    // terminal writes. Only git/native and provider boundaries are substituted.
    await createDeliveryGraphService({}).create({
      id: "publish-graph",
      runId,
      repositories: [
        {
          repositoryId: "primary",
          baseBranch: "main",
          layers: [
            { id: "publish-a", branch: "a", title: "A" },
            { id: "publish-b", branch: "b", title: "B" },
          ],
        },
      ],
    })
    const account = await createIntegrationAccount("github-delivery", {
      integrationId: "github",
      providerId: "github-pat",
      authSessionId: "pat-session",
      remoteAccountId: "me",
      label: "PAT",
    })
    let pullNumber = 0
    const request = jest.fn(async (route: string) =>
      route.startsWith("GET")
        ? { status: 200, headers: {}, data: [] }
        : {
            status: 201,
            headers: {},
            data: {
              number: ++pullNumber,
              html_url: `https://github.com/acme/repo/pull/${pullNumber}`,
              head: { sha: `sha-${pullNumber}` },
            },
          }
    )
    ;(executeAgent as jest.Mock).mockResolvedValue({ channel: "text", text: "done" })
    const result = await runTeamLifecycle(baseTeam.id, {
      ...buildDeps(baseTeam, [task("publish-task")], [lead, worker("w1")]),
      runId,
      beforeCompletion: async () => {
        expect(await getDb().executionRuns.get(`execution:team:${runId}`)).toMatchObject({
          status: "running",
        })
        await expect(
          prepareAndPublishGithubStack(
            {
              ...baseTeam,
              config: { ...baseTeam.config, githubDeliveryPolicy: STACKED_DELIVERY_DEFAULTS },
            },
            runId,
            {
              resolveTeamRepo: async () => ({
                fullName: "acme/repo",
                defaultBranch: "main",
                defaultBranchExists: true,
              }),
              resolveOctokit: async (repo, _host, context) => {
                const reader = await resolveGithubReader(repo, GITHUB_DOT_COM, context, {
                  listAccounts: async () => [account],
                  hostForSession: async () => GITHUB_DOT_COM,
                  open: async () => ({ token: "pat" }) as never,
                })
                expect(reader.kind).toBe("account")
                return reader.kind === "account" ? { request } : null
              },
              recordParent: async () => {},
              pushLayers: async () => {},
              validateLayers: async () => [
                {
                  branch: "a",
                  parent: "main",
                  head: "sha-a",
                  containsParent: true,
                  checkedOutIn: null,
                },
                {
                  branch: "b",
                  parent: "a",
                  head: "sha-b",
                  containsParent: true,
                  checkedOutIn: null,
                },
              ],
              planDeps: { settings: () => ({ agentPermissions: {} }) },
            }
          )
        ).resolves.toBe("publish-graph")
      },
    })
    expect(result.status).toBe("completed")
    expect(await getDb().agentTeamRuns.get(runId)).toMatchObject({ status: "completed" })
    expect(pullNumber).toBe(2)
    expect(await getDb().executionRuns.get(`execution:team:${runId}`)).toMatchObject({
      status: "completed",
    })
  })
  it("registers a defensive copy of workflow knowledge authority for all teammate turns", async () => {
    const observed: unknown[] = []
    const knowledgeAccess = {
      entrypoint: "http" as const,
      allowedKnowledgeBaseIds: ["kb"],
      revisionBindings: { kb: ["gen"] },
    }
    ;(executeAgent as jest.Mock).mockImplementation(async () => {
      observed.push(getTeamRunContext("run_team_knowledge")?.knowledgeAccess)
      return { channel: "text", text: "result" }
    })
    const result = await runTeamLifecycle("team-1", {
      ...buildDeps(baseTeam, [task("t1")], [lead, worker("w1")]),
      runId: "run_team_knowledge",
      knowledgeAccess,
    })
    expect(result.status).toBe("completed")
    expect(observed).toContainEqual(knowledgeAccess)
    expect(observed[0]).not.toBe(knowledgeAccess)
  })
  it("fails fast when team not found", async () => {
    const deps = buildDeps(baseTeam, [], [lead, worker("w1")])
    const result = await runTeamLifecycle("missing", deps)
    expect(result.status).toBe("failed")
    expect(result.reason).toMatch(/not found/)
  })

  it("fails fast when no workers", async () => {
    const deps = buildDeps(baseTeam, [task("t1")], [lead])
    const result = await runTeamLifecycle("team-1", deps)
    expect(result.status).toBe("failed")
    expect(result.reason).toMatch(/No teammates/)
  })

  it("fails fast when no tasks", async () => {
    const deps = buildDeps(baseTeam, [], [lead, worker("w1")])
    const result = await runTeamLifecycle("team-1", deps)
    expect(result.status).toBe("failed")
    expect(result.reason).toMatch(/No tasks/)
  })

  it("settles a remote run even if SSH cleanup fails after a member checkout error", async () => {
    const runId = "run_ssh_cleanup"
    const { AgentTeamSshWorkspaceController } = await import("./workspace/ssh-workspace-controller")
    const { loggers } = await import("@cognia/logging")
    const warn = jest.spyOn(loggers.agent, "warn").mockImplementation(() => {})
    const cleanup = jest
      .spyOn(AgentTeamSshWorkspaceController.prototype, "cleanup")
      .mockRejectedValue(new Error("host disconnected during cleanup"))
    try {
      await createSquadRunRecords({
        runId,
        teamId: baseTeam.id,
        objective: "SSH work",
        origin: "interactive",
        startedAt: Date.now(),
        localAuthorization: LOCAL_PERSON_RUN,
      })
      const result = await runTeamLifecycle(baseTeam.id, {
        ...buildDeps(baseTeam, [task("t1")], [lead, worker("w1")]),
        runId,
        remoteWorkspace: { kind: "ssh", profileId: "box", remoteRoot: "/srv/link" },
      })
      expect(cleanup).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("clean up"), {
        runId,
        error: "host disconnected during cleanup",
      })
      expect(result.status).toBe("failed")
      expect(await getDb().agentTeamRuns.get(runId)).toMatchObject({ status: "failed" })
    } finally {
      cleanup.mockRestore()
      warn.mockRestore()
    }
  })

  it("happy path: independent tasks complete via workflow", async () => {
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "result",
      usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
    })

    const deps = buildDeps(baseTeam, [task("t1"), task("t2")], [lead, worker("w1"), worker("w2")])
    const result = await runTeamLifecycle("team-1", deps)
    expect(result.status).toBe("completed")
    expect(deps._taskStatuses).toMatchObject({ t1: "completed", t2: "completed" })
  })

  it("shows this run's own answers as the team's result, never an earlier run's (F04)", async () => {
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "this run's answer",
      usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
    })
    const deps = buildDeps(baseTeam, [task("t1"), task("t2")], [lead, worker("w1"), worker("w2")])
    const written: Array<string | undefined> = []
    deps.storeWriter.setFinalResult = (_teamId, result) => {
      written.push(result)
    }

    const result = await runTeamLifecycle("team-1", deps)

    expect(result.status).toBe("completed")
    // Both terminal tasks' answers; before, a task run left the team's field
    // as whatever an earlier Ultracode run had written.
    expect(written).toEqual(["this run's answer\n\nthis run's answer"])
  })

  it("clears the team's result when the run ends without one", async () => {
    ;(executeAgent as jest.Mock).mockRejectedValue(new Error("provider down"))
    const deps = buildDeps(
      { ...baseTeam, config: { ...baseTeam.config, maxRetries: 0 } } as AgentTeam,
      [task("t1")],
      [lead, worker("w1")]
    )
    const written: Array<string | undefined> = []
    deps.storeWriter.setFinalResult = (_teamId, result) => {
      written.push(result)
    }

    const result = await runTeamLifecycle("team-1", deps)

    expect(result.status).toBe("failed")
    expect(written).toEqual([undefined])
  })

  it("threads an IM triggeredFrom onto the team run row for progress fan-out", async () => {
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "result",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
    const deps = {
      ...buildDeps(baseTeam, [task("t1")], [lead, worker("w1")]),
      runId: "run_team_connector_bound",
      triggeredFrom: {
        source: "im" as const,
        adapterId: "lark:a1",
        conversationKey: "lark:a1:oc_team",
        sessionId: "sess_1",
      },
    }
    const result = await runTeamLifecycle("team-1", deps)
    expect(result.status).toBe("completed")
    expect(result.runId).toBe("run_team_connector_bound")
    const row = await getDb().workflowRuns.get(result.runId)
    expect(row?.triggeredBy).toEqual({
      source: "im",
      adapterId: "lark:a1",
      conversationKey: "lark:a1:oc_team",
      sessionId: "sess_1",
    })
    // The origin is also mirrored onto the trigger binding for binding-aware nodes.
    expect(row?.triggerBinding).toMatchObject({
      adapterId: "lark:a1",
      conversationKey: "lark:a1:oc_team",
    })
  })

  it("registers the parent IM permission ceiling for teammate dispatch", async () => {
    const observed: unknown[] = []
    ;(executeAgent as jest.Mock).mockImplementation(async () => {
      observed.push(getTeamRunContext("run_team_permission_ceiling")?.parentPermissionCeiling)
      return {
        channel: "text",
        text: "result",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      }
    })
    const deps = {
      ...buildDeps(baseTeam, [task("t1")], [lead, worker("w1")]),
      runId: "run_team_permission_ceiling",
      parentPermissionCeiling: {
        allowedTools: ["Read"],
        disallowedTools: ["Bash"],
      },
    }

    await expect(runTeamLifecycle("team-1", deps)).resolves.toMatchObject({
      status: "completed",
    })
    expect(observed).toContainEqual({
      allowedTools: ["Read"],
      disallowedTools: ["Bash"],
    })
  })

  it("registers the Host pin of a delivery's run for teammate dispatch", async () => {
    const observed: unknown[] = []
    ;(executeAgent as jest.Mock).mockImplementation(async () => {
      observed.push(getTeamRunContext("run_team_colocated")?.colocateTeammates)
      return {
        channel: "text",
        text: "result",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      }
    })
    const deps = {
      ...buildDeps(baseTeam, [task("t1")], [lead, worker("w1")]),
      runId: "run_team_colocated",
      colocateTeammates: true as const,
    }

    await expect(runTeamLifecycle("team-1", deps)).resolves.toMatchObject({
      status: "completed",
    })
    expect(observed).toContain(true)
  })

  // ADR-0269 §4: a run a person named hands that to every teammate start.
  it("registers whose run it is for teammate dispatch, and nothing for derived work", async () => {
    const observed: unknown[] = []
    let currentRun = "run_team_person"
    ;(executeAgent as jest.Mock).mockImplementation(async () => {
      observed.push(getTeamRunContext(currentRun)?.executionOrigin)
      return {
        channel: "text",
        text: "result",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      }
    })
    await expect(
      runTeamLifecycle("team-1", {
        ...buildDeps(baseTeam, [task("t1")], [lead, worker("w1")]),
        runId: currentRun,
        executionOrigin: "person",
      })
    ).resolves.toMatchObject({ status: "completed" })
    expect(observed).toContain("person")

    observed.length = 0
    currentRun = "run_team_derived"
    await expect(
      runTeamLifecycle("team-1", {
        ...buildDeps(baseTeam, [task("t1")], [lead, worker("w1")]),
        runId: currentRun,
      })
    ).resolves.toMatchObject({ status: "completed" })
    expect(observed.length).toBeGreaterThan(0)
    expect(observed.every((origin) => origin === undefined)).toBe(true)
  })

  it("abandons the isolated workspace when setup fails after opening its lease", async () => {
    executeEnvironmentMock.mockRejectedValue(new Error("setup failed"))
    const deps = buildDeps(
      { ...baseTeam, config: { ...baseTeam.config, enableTaskRetry: false } },
      [task("t1")],
      [lead, worker("w1")]
    )
    const result = await runTeamLifecycle("team-1", deps)
    expect(result.status).toBe("failed")
    expect(abortWorkspaceMock).toHaveBeenCalled()
    expect(executeAgent).not.toHaveBeenCalled()
  })

  it("registers one Registry workspace controller for writable team repositories", async () => {
    const observed: unknown[] = []
    ;(executeAgent as jest.Mock).mockImplementation(async () => {
      observed.push(getTeamRunContext("run_team_registry")?.workspaceController)
      return {
        channel: "text",
        text: "result",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      }
    })
    const registryTeam = {
      ...baseTeam,
      config: {
        ...baseTeam.config,
        workingDir: "/repo",
        workspaceIsolation: { enabled: true, baseRef: "release/1", reconcile: "manual" },
      },
    } as AgentTeam

    await expect(
      runTeamLifecycle("team-1", {
        ...buildDeps(registryTeam, [task("t1")], [lead, worker("w1")]),
        runId: "run_team_registry",
      })
    ).resolves.toMatchObject({ status: "completed" })
    expect(observed).toHaveLength(1)
    expect(observed[0]).toBeDefined()
    // `select` can roll back the branches it made.
    expect((observed[0] as { options: { deleteBranch?: unknown } }).options.deleteBranch).toEqual(
      expect.any(Function)
    )
    // Stopping the run cancels a dispatch checkout still in progress.
    const runSignal = (observed[0] as { options: { signal?: AbortSignal } }).options.signal
    expect(runSignal).toBeInstanceOf(AbortSignal)
    expect(runSignal!.aborted).toBe(false)
  })

  it("propagates multi-root additionalAliases from the typed workspace lease to the actual dispatch request", async () => {
    mockDesktopRuntimeForTest = true
    resolveSendOptionsHook.mockImplementation(async (rawCtx) => {
      const ctx = rawCtx as { session: { workingDir?: string }; bundleRoots?: readonly string[] }
      return {
        cwd: ctx.session.workingDir,
        additionalDirectories: ctx.bundleRoots ? [...ctx.bundleRoots] : [],
      }
    })
    runAndCaptureHook.mockImplementation(async (_sessionId, _prompt, _options, opts) => {
      ;(opts as { onExecutorStarted?: (p: Promise<void>) => void })?.onExecutorStarted?.(
        Promise.resolve()
      )
      return { text: "multi-root done" }
    })
    try {
      const multiRootTeam = {
        ...baseTeam,
        config: {
          ...baseTeam.config,
          repositories: [
            { id: "primary", role: "primary", path: "/repo/app", writable: true },
            { id: "shared", role: "reference", path: "/repo/shared", writable: true },
          ],
          workspaceIsolation: { enabled: true, baseRef: "main", reconcile: "manual" },
        },
      } as AgentTeam
      const runId = "run_team_multi_root"
      await createSquadRunRecords({
        runId,
        teamId: multiRootTeam.id,
        objective: "Multi-root work",
        origin: "interactive",
        startedAt: Date.now(),
        localAuthorization: LOCAL_PERSON_RUN,
      })
      const result = await runTeamLifecycle("team-1", {
        ...buildDeps(multiRootTeam, [task("t1")], [lead, worker("w1")]),
        runId,
      })
      expect(result.status).toBe("completed")
      expect(resolveSendOptionsHook).toHaveBeenCalledWith(
        expect.objectContaining({
          bundleRoots: ["/alias/t1/shared"],
        })
      )
      expect(runAndCaptureHook).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.objectContaining({
          cwd: "/alias/t1/primary",
          additionalDirectories: ["/alias/t1/shared"],
        }),
        expect.any(Object)
      )
    } finally {
      mockDesktopRuntimeForTest = false
      resolveSendOptionsHook.mockReset().mockImplementation(() => null)
      runAndCaptureHook.mockReset().mockImplementation(() => null)
    }
  })

  it("omits triggeredBy for non-IM (UI/API) runs", async () => {
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "result",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
    const deps = buildDeps(baseTeam, [task("t1")], [lead, worker("w1")])
    const result = await runTeamLifecycle("team-1", deps)
    const row = await getDb().workflowRuns.get(result.runId)
    expect(row?.triggeredBy).toBeUndefined()
  })

  it("dependency chain executes in order", async () => {
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "ok",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })

    const deps = buildDeps(baseTeam, [task("a"), task("b", ["a"])], [lead, worker("w1")])
    const result = await runTeamLifecycle("team-1", deps)
    expect(result.status).toBe("completed")
  })

  it("returns cancelled when external signal aborts before start", async () => {
    const ac = new AbortController()
    ac.abort()
    const deps = buildDeps(baseTeam, [task("t1")], [lead, worker("w1")])
    const result = await runTeamLifecycle("team-1", deps, ac.signal)
    expect(result.status).toBe("cancelled")
  })

  it("runs the adaptive wave path when adaptiveReplan is enabled", async () => {
    // The single mock serves both task dispatches AND the between-wave replan
    // checkpoint: a fenced continue-JSON is non-empty (valid task output) and
    // parses to a valid ReplanDecision (continue → plan unchanged).
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: '```json\n{"action":"continue","reasoning":"steady"}\n```',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
    const adaptiveTeam = {
      ...baseTeam,
      config: { ...baseTeam.config, adaptiveReplan: { enabled: true } },
    } as AgentTeam
    const deps = buildDeps(
      adaptiveTeam,
      [task("t1"), task("t2", ["t1"])],
      [lead, worker("w1"), worker("w2")]
    )
    const result = await runTeamLifecycle("team-1", deps)
    expect(result.status).toBe("completed")
    // Both waves executed: t1 then t2 (the dependent task in a later wave).
    expect(deps._taskStatuses).toMatchObject({ t1: "completed", t2: "completed" })
  })

  describe("merge-all integration", () => {
    const mergeAll = (config: Partial<AgentTeam["config"]> = {}): AgentTeam => ({
      ...baseTeam,
      config: {
        ...baseTeam.config,
        workspaceIsolation: { enabled: true, reconcile: "merge-all" },
        ...config,
      },
    })
    const awaitingApproval = {
      integration: {
        changesets: {},
        roots: [
          {
            logicalRootId: "primary",
            targetRef: "refs/heads/agent/run/integrated",
            createdBranch: null,
            outcome: "nothingToIntegrate" as const,
            integrationId: null,
            resultSha: null,
            merged: [],
            conflicted: [],
            dropped: [],
            awaitingApproval: ["cs-1"],
            changesRequested: [],
            unchanged: [],
            abandoned: [],
            failed: [],
            holds: [],
          },
        ],
      },
    }
    const records = (runId: string) =>
      createSquadRunRecords({
        runId,
        teamId: baseTeam.id,
        objective: baseTeam.task,
        origin: "chat",
        startedAt: Date.now(),
      })

    it("integrates every wave of an adaptive run, not the first one's again (D07)", async () => {
      ;(executeAgent as jest.Mock).mockResolvedValue({
        channel: "text",
        text: '```json\n{"action":"continue","reasoning":"steady"}\n```',
      })
      const team = mergeAll({ adaptiveReplan: { enabled: true } })
      const deps = buildDeps(team, [task("t1"), task("t2", ["t1"])], [lead, worker("w1")])
      const result = await runTeamLifecycle(team.id, deps)
      expect(result.status).toBe("completed")
      expect(reconcileMock).toHaveBeenCalledTimes(2)
    })

    it("waits for a person instead of completing or starting the next wave (D08)", async () => {
      ;(executeAgent as jest.Mock).mockResolvedValue({ channel: "text", text: "done" })
      reconcileMock.mockReturnValue(awaitingApproval)
      const team = mergeAll({ adaptiveReplan: { enabled: true } })
      const deps = buildDeps(team, [task("t1"), task("t2", ["t1"])], [lead, worker("w1")])
      const beforeCompletion = jest.fn()
      await records("run-gap")
      const result = await runTeamLifecycle(team.id, {
        ...deps,
        runId: "run-gap",
        beforeCompletion,
      })
      expect(result.status).toBe("failed")
      expect(result.reason).toContain("1 awaiting approval")
      expect(await getDb().agentTeamRuns.get("run-gap")).toMatchObject({
        status: "needs_input",
        recoveryReason: "integration_awaiting_approval",
      })
      expect(deps._taskStatuses.t2).toBeUndefined()
      expect(beforeCompletion).not.toHaveBeenCalled()
    })

    it("resumes at the integration when every task is done, and then completes (D08)", async () => {
      const team = mergeAll()
      const done = { ...task("t1"), status: "completed" as const }
      const deps = buildDeps(team, [done], [lead, worker("w1")])
      const beforeCompletion = jest.fn()
      await records("run-resume")
      const lifecycle = {
        ...deps,
        runId: "run-resume",
        resume: true,
        beforeCompletion,
        origin: "scheduler" as const,
        requirePlanApprovalFloor: true,
      }
      reconcileMock.mockReturnValueOnce(awaitingApproval)
      await runTeamLifecycle(team.id, lifecycle)
      expect((await getDb().agentTeamRuns.get("run-resume"))?.status).toBe("needs_input")

      await getDb().agentTeamRuns.update("run-resume", { status: "running" })
      const result = await runTeamLifecycle(team.id, lifecycle)
      expect(result.status).toBe("completed")
      expect(recoverWorkspacesMock).toHaveBeenCalledTimes(2)
      expect(reconcileMock).toHaveBeenCalledTimes(2)
      expect(executeAgent).not.toHaveBeenCalled()
      expect(beforeCompletion).toHaveBeenCalledTimes(1)
    })
  })

  it("delivers and completes a resumed run with no task and nothing to integrate left", async () => {
    const done = { ...task("t1"), status: "completed" as const }
    const beforeCompletion = jest.fn()
    const deps = buildDeps(baseTeam, [done], [lead, worker("w1")])
    const result = await runTeamLifecycle(baseTeam.id, { ...deps, resume: true, beforeCompletion })
    expect(result.status).toBe("completed")
    expect(beforeCompletion).toHaveBeenCalledTimes(1)
    // A first launch with nothing to do is still refused.
    expect(await runTeamLifecycle(baseTeam.id, deps)).toMatchObject({
      status: "failed",
      reason: "No tasks to dispatch",
    })
  })

  it("ends cancelled at the first stop when an engine reports its end after the turn was aborted", async () => {
    const { controlSquadRun } = await import("./durable/durable-control")
    mockDesktopRuntimeForTest = true
    resolveSendOptionsHook.mockImplementation(async () => ({}))
    let entered!: () => void
    const executing = new Promise<void>((resolve) => {
      entered = resolve
    })
    let ended!: () => void
    runAndCaptureHook.mockImplementation(async (_sessionId, _prompt, _options, opts) => {
      const capture = opts as {
        onExecutorStarted?: (stopped: Promise<void>) => void
        abortSignal?: AbortSignal
        signal?: AbortSignal
      }
      capture.onExecutorStarted?.(new Promise((resolve) => (ended = resolve)))
      const signal = (capture.abortSignal ?? capture.signal)!
      entered()
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => {
          reject(signal.reason)
          setTimeout(ended, 30)
        })
      )
    })
    const runId = "stop-before-the-engine-ended"
    try {
      await createSquadRunRecords({
        runId,
        teamId: baseTeam.id,
        objective: baseTeam.task,
        origin: "interactive",
        startedAt: Date.now(),
        localAuthorization: LOCAL_PERSON_RUN,
      })
      const lifecycle = runTeamLifecycle(baseTeam.id, {
        ...buildDeps(baseTeam, [task("t1")], [lead, worker("w1")]),
        runId,
      })
      await executing
      await expect(controlSquadRun({ runId }, "stop")).resolves.toEqual({
        ok: true,
        status: "cancelled",
      })
      await lifecycle
      expect(await getDb().agentTeamRuns.get(runId)).toMatchObject({
        status: "cancelled",
        stop: { state: "confirmed" },
      })
      expect(await getDb().executionRuns.get(`execution:team:${runId}`)).toMatchObject({
        status: "cancelled",
      })
    } finally {
      mockDesktopRuntimeForTest = false
      resolveSendOptionsHook.mockReset().mockImplementation(() => null)
      runAndCaptureHook.mockReset().mockImplementation(() => null)
    }
  })

  it("ends cancelled at the first stop when the provider call of a text member is cut off", async () => {
    const { controlSquadRun } = await import("./durable/durable-control")
    const { abortableStreamModel } = await import("@/lib/ai/webview-stream-fixtures")
    const { runCompletionRail } = jest.requireActual<
      typeof import("@/lib/ai/agent/agent-executor")
    >("@/lib/ai/agent/agent-executor")
    createProviderModelHook.mockReturnValue(abortableStreamModel())
    const runId = "stop-a-text-member"
    await createSquadRunRecords({
      runId,
      teamId: baseTeam.id,
      objective: baseTeam.task,
      origin: "chat",
      startedAt: Date.now(),
    })
    let entered!: () => void
    const answering = new Promise<void>((resolve) => {
      entered = resolve
    })
    ;(executeAgent as jest.Mock).mockImplementationOnce(
      (prompt: string, config: Parameters<typeof runCompletionRail>[1]) =>
        runCompletionRail(prompt, {
          ...config,
          provider: "openai",
          model: "gpt-4o",
          providerSettings: {
            openai: { providerId: "openai", apiKey: "sk-x", enabled: true, defaultModel: "gpt-4o" },
          } as never,
          onDelta: entered,
        })
    )
    try {
      const lifecycle = runTeamLifecycle(baseTeam.id, {
        ...buildDeps(baseTeam, [task("t1")], [lead, worker("w1")]),
        runId,
      })
      await Promise.race([
        answering,
        lifecycle.then((result) => {
          throw new Error(`The member never answered: ${JSON.stringify(result)}`)
        }),
      ])
      await expect(controlSquadRun({ runId }, "stop")).resolves.toEqual({
        ok: true,
        status: "cancelled",
      })
      await expect(lifecycle).resolves.toMatchObject({ status: "cancelled" })
      expect(await getDb().agentTeamRuns.get(runId)).toMatchObject({
        status: "cancelled",
        stop: { state: "confirmed" },
      })
    } finally {
      createProviderModelHook.mockReset().mockReturnValue(null)
    }
  })

  it("does not reopen an operator-cancelled run when the aborted retry gate resumes", async () => {
    const { getDurableTeamCoordinator } = await import("./durable/durable-runtime")
    const { controlSquadRun } = await import("./durable/durable-control")
    const { findLiveSquadRun } = await import("./squad/squad-run-records")
    const { __setStopConfirmGraceMsForTesting } =
      await import("@/lib/workflow/runtime/step-executor")
    const runId = "cancel-during-retry-gate"
    const coordinator = getDurableTeamCoordinator()
    await createSquadRunRecords({
      runId,
      teamId: baseTeam.id,
      objective: baseTeam.task,
      origin: "chat",
      startedAt: Date.now(),
    })
    let entered!: () => void
    let finishExecutor!: () => void
    const executing = new Promise<void>((resolve) => {
      entered = resolve
    })
    ;(executeAgent as jest.Mock).mockImplementationOnce(async () => {
      entered()
      await new Promise<void>((resolve) => {
        finishExecutor = resolve
      })
      return { channel: "text", text: "finished while stopping" }
    })
    const lifecycle = runTeamLifecycle(baseTeam.id, {
      ...buildDeps(baseTeam, [task("cancelled-task")], [lead, worker("w1")]),
      runId,
    })
    await executing
    let gateEntered!: () => void
    let resumeGate!: () => void
    const checking = new Promise<void>((resolve) => {
      gateEntered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      resumeGate = resolve
    })
    const listChildren = coordinator.store.listChildren.bind(coordinator.store)
    // Hold the retry gate inside its recovery assessment, after it read a run
    // that nobody had stopped yet.
    const read = jest
      .spyOn(coordinator.store, "listChildren")
      .mockImplementationOnce(async (id) => {
        const children = await listChildren(id)
        gateEntered()
        await gate
        return children
      })
    // An aborted step waits this long for its executor before it enters the gate.
    __setStopConfirmGraceMsForTesting(20)
    try {
      // The run's own deadline records no stop, so the gate assesses the run. An
      // operator's stop that comes first is recorded, and the gate ends there.
      abortTeam(baseTeam.id, new Error("AgentTeam run deadline exceeded"), runId)
      await checking
      expect((await getDb().agentTeamRuns.get(runId))?.stop).toBeUndefined()
      // The stop must be free to settle the run before that assessment returns.
      const stopping = controlSquadRun({ runId }, "stop")
      finishExecutor()
      await expect(stopping).resolves.toEqual({ ok: true, status: "cancelled" })
      expect(await getDb().executionRuns.get(`execution:team:${runId}`)).toMatchObject({
        status: "cancelled",
      })
      resumeGate()
      await expect(lifecycle).resolves.toMatchObject({ status: "cancelled" })
      expect(await getDb().agentTeamRuns.get(runId)).toMatchObject({
        status: "cancelled",
        stop: { state: "confirmed" },
      })
      expect(await findLiveSquadRun(baseTeam.id)).toBeUndefined()
      await expect(
        createSquadRunRecords({
          runId: "after-cancellation",
          teamId: baseTeam.id,
          objective: "next",
          origin: "chat",
          startedAt: Date.now(),
        })
      ).resolves.toMatchObject({ created: true })
    } finally {
      __setStopConfirmGraceMsForTesting(null)
      finishExecutor()
      resumeGate()
      await lifecycle
      read.mockRestore()
    }
  })

  it.each([false, true])(
    "manually recovers a timed-out dispatch through defaultReenter (adaptive=%s)",
    async (adaptive) => {
      const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
      const { getExecutor, registerNodeExecutor } = await import("@/lib/workflow/nodes/registry")
      const { configureAgentTeamRuntime, runSquadLifecycle, __resetAgentTeamRuntimeForTesting } =
        await import("./squad/squad-lifecycle-runner")
      const { ensureTeamRecoveryInterrupt, applyTeamRecoveryDecision } =
        await import("./durable/team-recovery")
      const { getDurableTeamCoordinator } = await import("./durable/durable-runtime")
      const { evaluateSquadReadiness } = await import("@/lib/squads/squad-readiness")
      const runId = `recover-dispatch-${adaptive}`
      const team = {
        ...baseTeam,
        taskIds: ["recover-first", "recover-next"],
        config: { ...baseTeam.config, adaptiveReplan: { enabled: adaptive } },
      }
      const tasks = [task("recover-first"), task("recover-next", ["recover-first"])]
      useAgentTeamStore.setState({
        teams: { [team.id]: team },
        teammates: { [lead.id]: lead, w1: worker("w1"), w2: worker("w2") },
        tasks: Object.fromEntries(tasks.map((t) => [t.id, t])),
      })
      configureAgentTeamRuntime(buildDeps(team, tasks, [lead, worker("w1"), worker("w2")]))
      await createSquadRunRecords({
        runId,
        teamId: team.id,
        objective: team.task,
        origin: "chat",
        startedAt: Date.now(),
        executionConstraints: {
          version: 1,
          teamConfig: team.config,
          origin: "chat",
          triggeredFrom: { source: "ui" },
          requirePlanApprovalFloor: false,
        },
      })
      const original = getExecutor("action.team.task.dispatch", 1)!
      registerNodeExecutor({ ...original, timeoutMs: 500 })
      let release!: () => void
      let entered!: () => void
      const executing = new Promise<void>((resolve) => {
        entered = resolve
      })
      ;(executeAgent as jest.Mock)
        .mockImplementationOnce(async () => {
          entered()
          return await new Promise((resolve) => {
            // The timed-out wrapper stays unconfirmed until the completion
            // rail actually drains and supplies its terminal text result.
            release = () => resolve({ channel: "text", text: "late drained result" })
          })
        })
        .mockResolvedValue({
          channel: "text",
          text: '```json\n{"action":"continue","reasoning":"steady"}\n```',
        })
      const waitFor = async (check: () => Promise<boolean>) => {
        const deadline = Date.now() + 4_000
        while (!(await check())) {
          if (Date.now() > deadline)
            throw new Error(
              `Recovery did not make progress: ${JSON.stringify({ run: await getDb().agentTeamRuns.get(runId), workflow: await getDb().workflowRuns.get(runId), tasks: useAgentTeamStore.getState().tasks })}`
            )
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      }
      try {
        const first = runSquadLifecycle({ teamId: team.id, runId })
        await Promise.race([
          executing,
          first.then((result) => {
            throw new Error(`Dispatch never started: ${JSON.stringify(result)}`)
          }),
        ])
        await first
        expect(await getDb().agentTeamRuns.get(runId)).toMatchObject({
          status: "needs_input",
          recoveryReason: "stop_unconfirmed",
        })
        expect(await getDb().workflowRuns.get(runId)).toMatchObject({ status: "waiting" })
        const armed = (await ensureTeamRecoveryInterrupt(runId))!
        const interrupt = (await getDb().executionRunInterrupts.get(armed.interruptId))!
        release()
        const coordinator = getDurableTeamCoordinator()
        await waitFor(
          async () => (await coordinator.assessTaskRecovery(runId, tasks[0].id)).eligible
        )
        // Restore the real executor timeout for recovery; no proofs or checkpoints are injected.
        registerNodeExecutor(original)
        // The fixture supplies Registry/environment ports; expose that host to
        // the real readiness gate without changing the mocked provider rail.
        jest.mocked(evaluateSquadReadiness).mockImplementation((input) =>
          jest.requireActual("@/lib/squads/squad-readiness").evaluateSquadReadiness(input, {
            hostIsAuthoritative: () => true,
            workspaceControllerAvailable: () => true,
          })
        )
        expect(
          await applyTeamRecoveryDecision(runId, interrupt, "approve", {
            kind: "team_recovery",
            choice: "retry_same_host",
          })
        ).toMatchObject({ applied: true })
        await waitFor(async () => (await getDb().agentTeamRuns.get(runId))?.status === "completed")
        expect(useAgentTeamStore.getState().tasks["recover-next"].status).toBe("completed")
        expect(await getDb().workflowRuns.get(runId)).toMatchObject({ status: "succeeded" })
        expect(await getDb().executionRuns.get(`execution:team:${runId}`)).toMatchObject({
          status: "completed",
        })
      } finally {
        release?.()
        registerNodeExecutor(original)
        // Drain the old executor before the database fixture is restored.
        await waitFor(async () => {
          const children = await getDb().agentTeamChildRuns.where("runId").equals(runId).toArray()
          return children.every((child) => child.settledEpoch === child.dispatchEpoch)
        })
        __resetAgentTeamRuntimeForTesting()
        jest
          .mocked(evaluateSquadReadiness)
          .mockImplementation(
            jest.requireActual("@/lib/squads/squad-readiness").evaluateSquadReadiness
          )
        useAgentTeamStore.getState().reset()
      }
    },
    15_000
  )

  it("engages the wave path when only the progress ledger is enabled (no adaptiveReplan)", async () => {
    // Progress is made each wave, so the ledger never reaches its stall judge;
    // the continue-JSON mock serves dispatch + the ledger's wrapped re-plan.
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: '```json\n{"action":"continue","reasoning":"steady"}\n```',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
    const ledgerTeam = {
      ...baseTeam,
      config: { ...baseTeam.config, progressLedger: { enabled: true } },
    } as AgentTeam
    const deps = buildDeps(
      ledgerTeam,
      [task("t1"), task("t2", ["t1"])],
      [lead, worker("w1"), worker("w2")]
    )
    const result = await runTeamLifecycle("team-1", deps)
    expect(result.status).toBe("completed")
    expect(deps._taskStatuses).toMatchObject({ t1: "completed", t2: "completed" })
  })

  it("works only the tasks it was launched for, never one another run left failed (D02)", async () => {
    const w1 = worker("w1")
    const stale: AgentTeamTask = { ...task("stale"), status: "failed" }
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "ok",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
    const deps = {
      ...buildDeps(baseTeam, [stale, task("mine")], [lead, w1]),
      taskScope: ["mine"],
    }
    const result = await runTeamLifecycle("team-1", deps)
    expect(result.status).toBe("completed")
    expect(executeAgent).toHaveBeenCalledTimes(1)
    expect(deps._taskStatuses).toMatchObject({ mine: "completed" })
    expect(deps._taskStatuses.stale).toBeUndefined()
  })

  it.each([undefined, false])(
    "reviews parallel isolated writers even when task review is %s (D06)",
    async (enabled) => {
      ;(executeAgent as jest.Mock).mockResolvedValue({ channel: "text", text: "result" })
      const team = {
        ...baseTeam,
        config: {
          ...baseTeam.config,
          writeMode: "isolated-parallel",
          ...(enabled === undefined ? {} : { taskReview: { enabled } }),
        },
      } as AgentTeam
      const tasks = [task("a"), task("b", ["a"])].map((t) => ({
        ...t,
        metadata: { repositoryId: "primary", fileOwnership: [`${t.id}.ts`] },
      }))
      const review = jest.fn(async () => ({ verdict: "approved" as const, feedback: "ok" }))
      const deps = buildDeps(team, tasks, [lead, worker("w1")])
      const result = await runTeamLifecycle(team.id, { ...deps, runLeadReview: review })
      expect(result.status).toBe("completed")
      expect(review).toHaveBeenCalledTimes(2)
    }
  )

  it("refuses a run that needs a reviewer and has none before anything is written (D06)", async () => {
    const team = {
      ...baseTeam,
      config: { ...baseTeam.config, writeMode: "isolated-parallel" },
    } as AgentTeam
    const deps = buildDeps(team, [task("a")], [lead, worker("w1")])
    const result = await runTeamLifecycle(team.id, { ...deps, runLeadReview: undefined })
    expect(result).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("no lead to review"),
    })
    expect(executeAgent).not.toHaveBeenCalled()
  })

  it("hands downstream the approved revision, never the rejected draft (D03)", async () => {
    const team: AgentTeam = {
      ...baseTeam,
      config: { ...baseTeam.config, taskReview: { enabled: true } },
    }
    const replies = ["DRAFT-CEDAR", "APPROVED-MAPLE", "DOWNSTREAM-OAK"]
    const prompts: string[] = []
    ;(executeAgent as jest.Mock).mockImplementation(async (prompt: string) => {
      prompts.push(prompt)
      return { channel: "text", text: replies.shift() }
    })
    const deps = buildDeps(
      team,
      [task("source"), task("consumer", ["source"])],
      [lead, worker("w1")]
    )
    const result = await runTeamLifecycle(team.id, {
      ...deps,
      runLeadReview: async ({ workerOutput }) =>
        workerOutput === "DRAFT-CEDAR"
          ? { verdict: "changes_requested", feedback: "fix it" }
          : { verdict: "approved", feedback: "ok" },
    })
    expect(result.status).toBe("completed")
    expect(prompts[2]).toContain("APPROVED-MAPLE")
    expect(prompts[2]).not.toContain("DRAFT-CEDAR")
  })

  it("sets a worktree up with the version the run froze, not a later edit", async () => {
    const definition = {
      projectId: "project-1",
      name: "dev",
      actions: [],
      keyringReferences: [],
      createdAt: 1,
    }
    await getDb().projectEnvironmentVersions.put({
      ...definition,
      id: "env-1:v1",
      environmentId: "env-1",
      version: 1,
      setupScript: { default: "frozen setup" },
      variables: { MODE: "frozen" },
      policy: { requiredRuntimeCapabilities: [] },
    })
    await getDb().projectEnvironments.put({
      ...definition,
      id: "env-1",
      isEnabled: true,
      setupScript: { default: "edited setup" },
      variables: { MODE: "edited", ADDED: "later" },
      revision: 2,
      updatedAt: 2,
    })
    const team = { ...baseTeam, projectId: "project-1" } as AgentTeam
    const deps = buildDeps(team, [task("frozen")], [lead, worker("w1")])
    ;(executeAgent as jest.Mock).mockResolvedValue({ channel: "text", text: "done" })
    expect((await runTeamLifecycle(team.id, deps)).status).toBe("completed")
    const setups = executeEnvironmentMock.mock.calls.map(
      ([input]) => (input as { environment: Record<string, unknown> }).environment
    )
    expect(setups.length).toBeGreaterThan(0)
    for (const environment of setups) {
      expect(environment).toMatchObject({
        setupScript: { default: "frozen setup" },
        variables: { MODE: "frozen" },
      })
      expect(environment.variables).not.toHaveProperty("ADDED")
    }
  })

  it.each(["isolated-parallel", "single-writer"])(
    "revises %s work in the repository it was first written in (D04, D05)",
    async (writeMode) => {
      const team = {
        ...baseTeam,
        config: {
          ...baseTeam.config,
          taskReview: { enabled: true },
          writeMode,
          repositories: [
            ...baseTeam.config.repositories!,
            { id: "other", role: "dependency", path: "/other", writable: true },
          ],
        },
      } as AgentTeam
      const owned = {
        ...task("own"),
        metadata: { repositoryId: "other", fileOwnership: ["src/z.ts"] },
      }
      const deps = buildDeps(team, [owned], [lead, worker("w1")])
      openWorkspaceDispatchMock.mockClear()
      ;(executeAgent as jest.Mock)
        .mockResolvedValueOnce({ channel: "text", text: "draft" })
        .mockResolvedValueOnce({ channel: "text", text: "revised" })
      const result = await runTeamLifecycle(team.id, {
        ...deps,
        runLeadReview: async ({ workerOutput }) =>
          workerOutput === "draft"
            ? { verdict: "changes_requested", feedback: "correct" }
            : { verdict: "approved", feedback: "ok" },
      })
      expect(result.status).toBe("completed")
      expect(openWorkspaceDispatchMock.mock.calls.map(([input]) => input.repositoryId)).toEqual([
        "other",
        "other",
      ])
    }
  )

  it("taskFilter skips done tasks and treats them as satisfied dependencies", async () => {
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "ok",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
    // t1 already completed in a previous run; t2 depends on it. The filter
    // (resume semantics) drops t1 — synthesis must treat the dependency as
    // externally satisfied instead of throwing invalid_dep, and t1 must not
    // be re-dispatched.
    const done = { ...task("t1"), status: "completed" as const, result: "prior result" }
    useAgentTeamStore.setState({ sharedMemory: {} })
    const deps = buildDeps(baseTeam, [done, task("t2", ["t1"])], [lead, worker("w1")])
    const result = await runTeamLifecycle("team-1", {
      ...deps,
      taskFilter: (t) => t.status !== "completed",
    })
    expect(result.status).toBe("completed")
    expect(deps._taskStatuses).toMatchObject({ t2: "completed" })
    expect(deps._taskStatuses.t1).toBeUndefined()
  })

  it("prevents double-start of the same team", async () => {
    ;(executeAgent as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                channel: "text",
                text: "ok",
                usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
              }),
            50
          )
        )
    )
    const deps = buildDeps(baseTeam, [task("t1")], [lead, worker("w1")])
    const first = runTeamLifecycle("team-1", deps)
    await expect(runTeamLifecycle("team-1", deps)).rejects.toThrow(/already running/)
    await first
  })

  it("does not abort the current lifecycle for a different run id", async () => {
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "ok",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
    const deps = {
      ...buildDeps(baseTeam, [task("t1")], [lead, worker("w1")]),
      runId: "current-run",
    }
    const active = runTeamLifecycle("team-1", deps)
    expect(abortTeam("team-1", new Error("shutdown"), "previous-run")).toBe(false)
    expect(__getInflightControllerForTesting("team-1")?.signal.aborted).toBe(false)
    expect(getInflightTeamRunId("team-1")).toBe("current-run")
    await expect(active).resolves.toMatchObject({ status: "completed" })
  })

  it("preserves cancellation when durable environment admission fails late", async () => {
    const runId = "cancelled-admission"
    await createSquadRunRecords({
      runId,
      teamId: "team-1",
      objective: "o",
      origin: "interactive",
      startedAt: 1,
    })
    getProjectEnvironmentVersionMock.mockImplementationOnce(async () => {
      await getDb().agentTeamRuns.update(runId, { status: "cancelled" })
      throw new Error("environment lookup failed")
    })
    const result = await runTeamLifecycle("team-1", {
      ...buildDeps(baseTeam, [task("t1")], [lead, worker("w1")]),
      runId,
    })
    expect(result.status).toBe("cancelled")
    expect((await getDb().agentTeamRuns.get(runId))?.status).toBe("cancelled")
    expect((await getDb().executionRuns.get(`execution:team:${runId}`))?.status).toBe("cancelled")
  })

  it("uses the authoritative cancelled status after losing final settlement CAS", async () => {
    const runId = "cancelled-settlement"
    await createSquadRunRecords({
      runId,
      teamId: "team-1",
      objective: "o",
      origin: "interactive",
      startedAt: 1,
    })
    ;(executeAgent as jest.Mock).mockImplementation(async () => {
      updateRunIfCurrentMock.mockImplementationOnce(async () => {
        await getDb().agentTeamRuns.update(runId, { status: "cancelled" })
        return false
      })
      return {
        channel: "text",
        text: "late result",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      }
    })
    const result = await runTeamLifecycle("team-1", {
      ...buildDeps(baseTeam, [task("t1")], [lead, worker("w1")]),
      runId,
    })
    expect(result.status).toBe("cancelled")
    expect((await getDb().agentTeamRuns.get(runId))?.status).toBe("cancelled")
    expect((await getDb().executionRuns.get(`execution:team:${runId}`))?.status).toBe("cancelled")
  })

  it("waits for an aborted predecessor's workspace cleanup before starting its replacement", async () => {
    let releaseCleanup!: () => void
    let cleanupStarted!: () => void
    const cleaning = new Promise<void>((resolve) => {
      cleanupStarted = resolve
    })
    const cleanup = new Promise<void>((resolve) => {
      releaseCleanup = resolve
    })
    abortWorkspaceMock.mockImplementationOnce(async () => {
      cleanupStarted()
      await cleanup
    })
    executeEnvironmentMock.mockRejectedValueOnce(new Error("setup failed"))
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "replacement result",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
    const team = {
      ...baseTeam,
      config: { ...baseTeam.config, enableTaskRetry: false, maxRetries: 0 },
    }
    const previousDeps = {
      ...buildDeps(team, [task("old-task")], [lead, worker("w1")]),
      runId: "old-run",
    }
    const nextDeps = {
      ...buildDeps(team, [task("next-task")], [lead, worker("w1")]),
      runId: "next-run",
    }
    const readNextTeam = jest.spyOn(nextDeps.storeReader, "getTeam")
    const previous = runTeamLifecycle("team-1", previousDeps)
    await cleaning
    expect(abortTeam("team-1", new Error("shutdown"), "old-run")).toBe(true)
    const replacement = runTeamLifecycle("team-1", nextDeps)
    await Promise.resolve()
    expect(readNextTeam).not.toHaveBeenCalled()
    releaseCleanup()
    await previous
    await expect(replacement).resolves.toMatchObject({ runId: "next-run", status: "completed" })
    expect(readNextTeam).toHaveBeenCalled()
    expect(__getInflightControllerForTesting("team-1")).toBeUndefined()
  })
})

describe("runTeamLifecycle — pre-run capability audit", () => {
  /**
   * The review form lists `subject.missingCapabilities`, but the gate used to
   * send only a count, so the operator was asked to approve stale ids it never
   * named (ADR-0252 P2).
   */
  it("names the ids that no longer resolve in the review it opens", async () => {
    const stale: AgentTeam = {
      ...baseTeam,
      config: {
        ...baseTeam.config,
        capabilities: { skillIds: ["ghost-skill", "ghost-skill"], mcpServerIds: ["ghost-mcp"] },
      },
    }
    const deps = buildDeps(stale, [task("t1")], [lead, worker("w1")])
    const runPromise = runTeamLifecycle("team-1", deps)
    const deadline = Date.now() + 4_000
    let subject: Record<string, unknown> | undefined
    while (!subject && Date.now() < deadline) {
      const row = (await getDb().executionRunInterrupts.toArray()).find(
        (r) => r.reviewKind === "capability_audit" && r.status === "pending"
      )
      subject = row?.subject as Record<string, unknown> | undefined
      if (!subject) await new Promise((resolve) => setTimeout(resolve, 10))
    }
    // Settle the gate before asserting, so a failed expectation never leaves
    // the review polling past the suite's teardown.
    await answerPendingReview("capability_audit", "deny")
    await expect(runPromise).resolves.toMatchObject({ status: "cancelled" })
    // Deduplicated, in validation order (MCP servers before skills).
    expect(subject).toEqual({ staleCount: 3, missingCapabilities: ["ghost-mcp", "ghost-skill"] })
  })
})

describe("runTeamLifecycle — plan-approval gate", () => {
  const teamWithApproval = (revisions = 3): AgentTeam => ({
    ...baseTeam,
    config: { ...baseTeam.config, requirePlanApproval: true, maxPlanRevisions: revisions },
  })

  it("approves on first revision → run completes", async () => {
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "ok",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
    const deps = buildDeps(teamWithApproval(), [task("t1")], [lead, worker("w1")])
    const runPromise = runTeamLifecycle("team-1", deps)
    await answerPendingReview("plan", "approve")
    const result = await runPromise
    expect(result.status).toBe("completed")
  })

  it("rejects past max revisions → failed, feeding each rejection back as feedback", async () => {
    const deps = buildDeps(teamWithApproval(2), [task("t1")], [lead, worker("w1")])
    const runPromise = runTeamLifecycle("team-1", deps)
    await answerPendingReview("plan", "deny", { feedback: "no good" })
    await answerPendingReview("plan", "deny", { feedback: "still no" })
    const result = await runPromise
    expect(result.status).toBe("failed")
    expect(result.reason).toMatch(/rejected/)
    const planning = deps.runLeadPlanning as jest.Mock
    expect(planning).toHaveBeenCalledTimes(2)
    expect(planning.mock.calls[1]?.[0]).toMatchObject({ feedback: "no good" })
    // Two revisions, two durable interrupts, both settled, both receipted.
    const rows = await getDb().executionRunInterrupts.toArray()
    expect(rows.map((row) => row.status).sort()).toEqual(["denied", "denied"])
    expect(await getDb().actionReviewReceipts.count()).toBe(2)
  })

  it("publishes the plan to the board lead and opens the plan gate before waiting", async () => {
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "ok",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
    const deps = buildDeps(teamWithApproval(), [task("t1")], [lead, worker("w1")])
    const updateTeammate = jest.fn()
    deps.storeWriter.updateTeammate = updateTeammate

    const runPromise = runTeamLifecycle("team-1", deps)
    const deadline = Date.now() + 4_000
    while ((await pendingReviews("plan")).length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10))
    }

    // While the gate is waiting: the lead carries the proposed plan and the
    // awaiting_approval status the coordination panel renders on, and ONE
    // durable interrupt parks the execution run on the plan decision.
    expect(updateTeammate).toHaveBeenCalledWith("lead-1", {
      status: "awaiting_approval",
      proposedPlan: expect.stringContaining("summary"),
    })
    const [interrupt] = await pendingReviews("plan")
    expect(interrupt).toMatchObject({
      type: "plan_approval",
      reviewKind: "plan",
      subject: { revision: 0, maxRevisions: 3 },
    })
    const parked = await getDb().executionRuns.get(interrupt!.runId)
    expect(parked?.status).toBe("waiting")
    expect(parked?.latestSnapshot?.allowedActions).toEqual(
      expect.arrayContaining(["approve", "deny"])
    )

    await answerPendingReview("plan", "approve")
    const result = await runPromise
    expect(result.status).toBe("completed")
    // Decision received → the lead must leave awaiting_approval.
    expect(updateTeammate).toHaveBeenCalledWith("lead-1", { status: "idle" })
  })

  it("resets the lead out of awaiting_approval when the plan is rejected", async () => {
    const deps = buildDeps(teamWithApproval(1), [task("t1")], [lead, worker("w1")])
    const updateTeammate = jest.fn()
    deps.storeWriter.updateTeammate = updateTeammate

    const runPromise = runTeamLifecycle("team-1", deps)
    await answerPendingReview("plan", "deny", { feedback: "no good" })
    const result = await runPromise
    expect(result.status).toBe("failed")
    expect(updateTeammate).toHaveBeenCalledWith("lead-1", { status: "idle" })
  })

  it("fails fast when runLeadPlanning dep is missing", async () => {
    const deps = buildDeps(teamWithApproval(), [task("t1")], [lead, worker("w1")])
    delete (deps as { runLeadPlanning?: unknown }).runLeadPlanning
    const result = await runTeamLifecycle("team-1", deps)
    expect(result.status).toBe("failed")
    expect(result.reason).toMatch(/runLeadPlanning/)
  })

  it("fails the run (not the process) when lead planning throws", async () => {
    // Regression: this await was bare, so a lead that could not resolve a
    // provider — the default state before the provider fix — rejected straight
    // out of runTeamLifecycle instead of returning a failed run the operator
    // can see. Every neighbouring failure in this block returns a result.
    const deps = buildDeps(teamWithApproval(), [task("t1")], [lead, worker("w1")])
    deps.runLeadPlanning = jest.fn(async () => {
      throw new Error("The team lead has no AI provider to run on: …Settings → Providers…")
    })

    const result = await runTeamLifecycle("team-1", deps)

    expect(result.status).toBe("failed")
    expect(result.reason).toMatch(/Settings → Providers/)
  })

  it("headless origin fails fast BEFORE running lead planning (no token burn)", async () => {
    const deps = buildDeps(teamWithApproval(), [task("t1")], [lead, worker("w1")])
    const result = await runTeamLifecycle("team-1", { ...deps, origin: "scheduler" })
    expect(result.status).toBe("failed")
    expect(result.reason).toMatch(/headless \(origin=scheduler\)/)
    // The whole point: planning must never have been invoked.
    expect(deps.runLeadPlanning).not.toHaveBeenCalled()
  })

  it("an IM triggeredFrom implies the headless policy without an explicit origin", async () => {
    const deps = buildDeps(teamWithApproval(), [task("t1")], [lead, worker("w1")])
    const result = await runTeamLifecycle("team-1", {
      ...deps,
      triggeredFrom: { source: "im", adapterId: "a1", conversationKey: "c1" },
    })
    expect(result.status).toBe("failed")
    expect(result.reason).toMatch(/headless \(origin=im\)/)
    expect(deps.runLeadPlanning).not.toHaveBeenCalled()
  })
})

describe("runTeamLifecycle — risk-raised plan approval (ADR-0070)", () => {
  /** A roster that can drive the machine: computer-use → high risk. */
  const riskyWorker = () =>
    ({ ...worker("w1"), config: { tools: ["computer_use"] } }) as AgentTeammate

  it("raises the plan-approval gate for a high-risk roster even with requirePlanApproval=false", async () => {
    expect(baseTeam.config.requirePlanApproval).toBeFalsy()
    const deps = buildDeps(baseTeam, [task("t1")], [lead, riskyWorker()])
    const updateTeammate = jest.fn()
    deps.storeWriter.updateTeammate = updateTeammate

    const runPromise = runTeamLifecycle("team-1", deps)
    const deadline = Date.now() + 4_000
    while ((await pendingReviews("plan")).length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10))
    }
    // The gate is live: the lead is parked awaiting approval with a plan, and
    // the interrupt names the risk that raised it.
    expect(deps.runLeadPlanning).toHaveBeenCalled()
    expect(updateTeammate).toHaveBeenCalledWith(
      "lead-1",
      expect.objectContaining({ status: "awaiting_approval" })
    )
    expect((await pendingReviews("plan"))[0]?.subject).toMatchObject({
      riskReason: expect.any(String),
    })
    await answerPendingReview("plan", "deny", { feedback: "not today" })
    const result = await runPromise
    expect(result.status).toBe("failed")
  })

  it("names the risk surfaces when the same run is headless", async () => {
    const deps = buildDeps(baseTeam, [task("t1")], [lead, riskyWorker()])
    const result = await runTeamLifecycle("team-1", { ...deps, origin: "scheduler" })
    expect(result.status).toBe("failed")
    expect(result.reason).toMatch(/computer-use/)
    expect(result.reason).toMatch(/cannot proceed unattended \(origin=scheduler\)/)
    // Fail-fast means fail BEFORE burning planning tokens.
    expect(deps.runLeadPlanning).not.toHaveBeenCalled()
  })

  it("riskGating=false restores the old unattended behavior", async () => {
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "result",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
    const optedOut = { ...baseTeam, config: { ...baseTeam.config, riskGating: false } }
    const deps = buildDeps(optedOut, [task("t1")], [lead, riskyWorker()])
    const result = await runTeamLifecycle("team-1", { ...deps, origin: "scheduler" })
    expect(result.status).toBe("completed")
    expect(deps.runLeadPlanning).not.toHaveBeenCalled()
  })

  it("leaves a low-risk roster completely alone", async () => {
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "result",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
    const deps = buildDeps(baseTeam, [task("t1")], [lead, worker("w1")])
    const result = await runTeamLifecycle("team-1", deps)
    expect(result.status).toBe("completed")
    // No plan, no gate, no new friction — the Quick lane is untouched.
    expect(deps.runLeadPlanning).not.toHaveBeenCalled()
  })

  it("does not gate a plain IM-bound run — being connector-bound is not itself a risk", async () => {
    // Regression guard for the `startTeamRunFromIM` production flow: judging a
    // run by its origin (rather than by what its roster can reach) would make
    // every headless IM-bound team run fail-fast. See ADR-0070 §Rejected.
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "result",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
    const deps = buildDeps(baseTeam, [task("t1")], [lead, worker("w1")])
    const result = await runTeamLifecycle("team-1", {
      ...deps,
      origin: "im",
      triggeredFrom: { source: "im", adapterId: "a1", conversationKey: "c1" },
    })
    expect(result.status).toBe("completed")
  })

  it("DOES gate an IM-bound run whose roster can drive the machine", async () => {
    const deps = buildDeps(baseTeam, [task("t1")], [lead, riskyWorker()])
    const result = await runTeamLifecycle("team-1", {
      ...deps,
      origin: "im",
      triggeredFrom: { source: "im", adapterId: "a1", conversationKey: "c1" },
    })
    expect(result.status).toBe("failed")
    expect(result.reason).toMatch(/computer-use/)
  })

  it("still explains an operator-set gate by the operator's choice, not by risk", async () => {
    const operatorGated = {
      ...baseTeam,
      config: { ...baseTeam.config, requirePlanApproval: true },
    }
    const deps = buildDeps(operatorGated, [task("t1")], [lead, riskyWorker()])
    const result = await runTeamLifecycle("team-1", { ...deps, origin: "scheduler" })
    expect(result.status).toBe("failed")
    expect(result.reason).toMatch(/requirePlanApproval is enabled/)
  })
})

describe("runTeamLifecycle — an attended headless run asks instead of failing", () => {
  /** Same roster the risk suite uses: computer-use → high risk. */
  const riskyWorker = () =>
    ({ ...worker("w1"), config: { tools: ["computer_use"] } }) as AgentTeammate

  it("asks through the run's own surface when the caller supplies a channel", async () => {
    // `origin: "im"` alone put this under the headless policy, whose plan gate
    // fails fast on the premise that there is no human. A chat thread with a
    // person in it and a working approval channel makes that premise false.
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "ok",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
    const planApprovalDelegate = jest.fn(async (_request: PlanApprovalRequest) => ({
      outcome: "approve" as const,
    }))
    const deps = buildDeps(baseTeam, [task("t1")], [lead, riskyWorker()])

    const result = await runTeamLifecycle("team-1", {
      ...deps,
      origin: "im",
      triggeredFrom: { source: "im", adapterId: "a1", conversationKey: "c1" },
      planApprovalDelegate,
    })

    expect(planApprovalDelegate).toHaveBeenCalledWith(
      expect.objectContaining({ planText: expect.any(String), revision: 0 })
    )
    expect(result.status).toBe("completed")
  })

  it("names the risk to the person being asked, since risk is what raised the gate", async () => {
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "ok",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
    const planApprovalDelegate = jest.fn(async (_request: PlanApprovalRequest) => ({
      outcome: "approve" as const,
    }))
    const deps = buildDeps(baseTeam, [task("t1")], [lead, riskyWorker()])

    await runTeamLifecycle("team-1", {
      ...deps,
      origin: "im",
      triggeredFrom: { source: "im", adapterId: "a1", conversationKey: "c1" },
      planApprovalDelegate,
    })

    expect(planApprovalDelegate.mock.calls[0]?.[0]).toMatchObject({
      riskReason: expect.stringContaining("computer-use"),
    })
  })

  it("feeds a rejection back into the lead's re-planning loop", async () => {
    const planApprovalDelegate = jest.fn(async (_request: PlanApprovalRequest) => ({
      outcome: "reject" as const,
      feedback: "split it up",
    }))
    const deps = buildDeps(
      { ...baseTeam, config: { ...baseTeam.config, maxPlanRevisions: 2 } },
      [task("t1")],
      [lead, riskyWorker()]
    )
    const runLeadPlanning = jest.fn(deps.runLeadPlanning!)
    deps.runLeadPlanning = runLeadPlanning

    const result = await runTeamLifecycle("team-1", {
      ...deps,
      origin: "im",
      triggeredFrom: { source: "im", adapterId: "a1", conversationKey: "c1" },
      planApprovalDelegate,
    })

    expect(runLeadPlanning).toHaveBeenCalledTimes(2)
    expect(runLeadPlanning.mock.calls[1]?.[0]).toMatchObject({ feedback: "split it up" })
    expect(result.status).toBe("failed")
  })

  it("still fails fast when the caller has no channel to ask through", async () => {
    // The default is no channel, so every existing caller keeps today's
    // behaviour byte for byte — claiming a channel one cannot service would
    // turn a loud failure into a silent hang.
    const deps = buildDeps(baseTeam, [task("t1")], [lead, riskyWorker()])
    const result = await runTeamLifecycle("team-1", { ...deps, origin: "im" })
    expect(result.status).toBe("failed")
  })

  it("lets the operator's autonomy raise the gate on a run risk would not have gated", async () => {
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "ok",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
    const planApprovalDelegate = jest.fn(async (_request: PlanApprovalRequest) => ({
      outcome: "approve" as const,
    }))
    const deps = buildDeps(baseTeam, [task("t1")], [lead, worker("w1")])

    await runTeamLifecycle("team-1", {
      ...deps,
      origin: "im",
      triggeredFrom: { source: "im", adapterId: "a1", conversationKey: "c1" },
      requirePlanApprovalFloor: true,
      planApprovalDelegate,
    })

    expect(planApprovalDelegate).toHaveBeenCalled()
    // Not risk — so the card must not blame the roster for the operator's choice.
    expect(planApprovalDelegate.mock.calls[0]?.[0]).not.toHaveProperty("riskReason")
  })
})

describe("runTeamLifecycle — ultracode orchestration", () => {
  const fence = (json: unknown) => "```json\n" + JSON.stringify(json) + "\n```"

  // Route the (text-only, off-desktop) teammate dispatches by prompt content:
  // planner → plan, sweep finder → findings, synthesize → report.
  const wireUltracodeMock = () => {
    ;(executeAgent as jest.Mock).mockImplementation(async (prompt: string) => {
      if (prompt.includes("lead planner")) {
        return {
          channel: "text",
          text: fence({
            summary: "sweep then synthesize",
            stages: [
              { pattern: "multi-modal-sweep", instruction: "find bugs", variants: ["by-file"] },
              { pattern: "synthesize", instruction: "write report" },
            ],
          }),
        }
      }
      if (prompt.includes("Search approach")) {
        return {
          channel: "text",
          text: fence({ findings: [{ title: "Bug", detail: "d", location: "a.ts:1" }] }),
        }
      }
      if (prompt.includes("Write the final report")) {
        return { channel: "text", text: fence({ report: "Final report.", citations: ["a.ts:1"] }) }
      }
      return { channel: "text", text: "{}" }
    })
  }

  const ultracodeTeam = (): AgentTeam =>
    ({
      ...baseTeam,
      task: "Audit the payments module",
      config: {
        ...baseTeam.config,
        ultracode: { enabled: true, autoMode: "always" },
      },
    }) as AgentTeam

  it("does not publish cancellation while a pattern.synthesize remote child lacks stop proof", async () => {
    wireUltracodeMock()
    const ordinary = (executeAgent as jest.Mock).getMockImplementation()!
    const runId = "unconfirmed-synthesis"
    let release!: () => void
    let entered!: () => void
    const executing = new Promise<void>((resolve) => {
      entered = resolve
    })
    ;(executeAgent as jest.Mock).mockImplementation(async (prompt: string, ...args: unknown[]) => {
      if (!prompt.includes("Write the final report")) return ordinary(prompt, ...args)
      const { claimAgentTeamDispatchLease } = await import("@/lib/db/agent-team-runtime")
      const children = await getDb().agentTeamChildRuns.where("runId").equals(runId).toArray()
      const child = children.find((child) => child.taskId.endsWith(":synthesize"))!
      expect(child).toBeDefined()
      await claimAgentTeamDispatchLease({
        childRunId: child.id,
        leaseId: "synthesis-remote-lease",
        hostRef: "remote-host",
        now: Date.now(),
      })
      entered()
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return { channel: "text", text: fence({ report: "late remote result", citations: [] }) }
    })
    const controller = new AbortController()
    const lifecycle = runTeamLifecycle(
      "team-1",
      { ...buildDeps(ultracodeTeam(), [], [lead, worker("w1"), worker("w2")]), runId },
      controller.signal
    )
    await executing
    controller.abort(new Error("shutdown"))
    await lifecycle
    expect(await getDb().agentTeamRuns.get(runId)).toMatchObject({
      status: "needs_input",
      recoveryReason: "stop_unconfirmed",
    })
    expect((await getDb().agentTeamRuns.get(runId))?.completedAt).toBeUndefined()
    const events = await getDb()
      .executionRunEvents.where("runId")
      .equals(`execution:team:${runId}`)
      .toArray()
    expect(events.some((event) => event.type === "run.cancelled")).toBe(false)
    expect(events.some((event) => event.type === "run.waiting")).toBe(true)
    release()
    // Drain the still-live executor before this fixture's database is reset.
    const { isStoredChildStopped } = await import("@cognia/agent-orchestration/coordinator")
    const { dexieTeamRunStore } = await import("@/lib/db/agent-team-runtime")
    for (let count = 0; count < 100; count++) {
      const localProbe = {
        ...(await getDb().agentTeamChildRuns.where("runId").equals(runId).last())!,
        remoteDispatchEpoch: undefined,
        remoteSessionId: undefined,
        dispatchLeaseId: undefined,
        leaseTtlMs: undefined,
      }
      if (await isStoredChildStopped(dexieTeamRunStore, localProbe, Date.now())) break
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
  })

  it("plans, fans out patterns, and writes the synthesized report to finalResult", async () => {
    wireUltracodeMock()
    // No tasks seeded — ultracode runs off the objective string.
    const deps = buildDeps(ultracodeTeam(), [], [lead, worker("w1"), worker("w2")])
    let finalResult: string | undefined
    deps.storeWriter.setFinalResult = (_teamId, result) => {
      finalResult = result
    }

    const result = await runTeamLifecycle("team-1", deps, undefined)

    expect(result.status).toBe("completed")
    expect(finalResult).toBe("Final report.")
    // The synthesize node posted the report into the team chat.
    expect(deps._messages.some((m) => m.content === "Final report.")).toBe(true)
    // Planner + sweep finder + synthesize all dispatched through executeAgent.
    expect((executeAgent as jest.Mock).mock.calls.length).toBeGreaterThanOrEqual(3)
  })

  it("warns that a merge-all ultracode run is not integrated automatically", async () => {
    wireUltracodeMock()
    const team = ultracodeTeam()
    const isolated = {
      ...team,
      config: {
        ...team.config,
        workingDir: "/repo",
        workspaceIsolation: { enabled: true, reconcile: "merge-all" },
      },
    } as AgentTeam
    const deps = buildDeps(isolated, [], [lead, worker("w1"), worker("w2")])
    const toast = jest.fn()
    deps.notifierDeps = { ...deps.notifierDeps, toast }

    await runTeamLifecycle("team-1", deps, undefined)

    expect(toast).toHaveBeenCalledWith(
      "Workspace promotion requires review",
      expect.objectContaining({ description: expect.stringMatching(/Ultracode runs/) })
    )
  })

  it("honours ultracodeOverride='off' to force the flat task DAG", async () => {
    wireUltracodeMock()
    // With override off and no tasks, the flat path fails fast — proving the
    // ultracode branch was not taken.
    const deps = buildDeps(ultracodeTeam(), [], [lead, worker("w1")])
    const result = await runTeamLifecycle("team-1", { ...deps, ultracodeOverride: "off" })
    expect(result.status).toBe("failed")
    expect(result.reason).toMatch(/No tasks/)
  })
})

describe("runTeamLifecycle — Employee Digital Twin runtime gating", () => {
  beforeEach(() => {
    resolveTeamTwinRuntimeMock.mockClear()
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "result",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
  })

  it("builds twin deps (no recruit list) when a worker is twin-bound", async () => {
    const twinWorker = worker("w1")
    twinWorker.config = { twinId: "tw1" }
    await runTeamLifecycle("team-1", buildDeps(baseTeam, [task("t1")], [lead, twinWorker]))
    expect(resolveTeamTwinRuntimeMock).toHaveBeenCalledWith({
      buildDeps: true,
      listAvailable: false,
    })
  })

  it("builds deps + lists recruitable twins when knowledgeTwinIds + adaptiveReplan are set", async () => {
    const team = {
      ...baseTeam,
      config: {
        ...baseTeam.config,
        knowledgeTwinIds: ["tw1"],
        adaptiveReplan: { enabled: true },
      },
    } as AgentTeam
    await runTeamLifecycle("team-1", buildDeps(team, [task("t1")], [lead, worker("w1")]))
    expect(resolveTeamTwinRuntimeMock).toHaveBeenCalledWith({
      buildDeps: true,
      listAvailable: true,
    })
  })

  it("skips twin deps entirely for a plain team", async () => {
    await runTeamLifecycle("team-1", buildDeps(baseTeam, [task("t1")], [lead, worker("w1")]))
    expect(resolveTeamTwinRuntimeMock).toHaveBeenCalledWith({
      buildDeps: false,
      listAvailable: false,
    })
  })
})

describe("runTeamLifecycle — task cancellation & atomic dispatch boundary (F02, T01)", () => {
  const seedStoreForTeam = (team: AgentTeam, tasks: AgentTeamTask[], members: AgentTeammate[]) => {
    useAgentTeamStore.setState({
      teams: { [team.id]: { ...team, taskIds: tasks.map((t) => t.id) } },
      teammates: Object.fromEntries(members.map((m) => [m.id, m])),
      tasks: Object.fromEntries(tasks.map((t) => [t.id, t])),
    })
  }

  it("never synthesizes, leases workspaces, or calls models for pre-start cancelled tasks, and settles all-cancelled runs", async () => {
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "independent done",
      usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
    })
    const cancelledTask = { ...task("t-cancelled"), status: "cancelled" as const }
    const activeTask = task("t-active")
    const members = [lead, worker("w1")]
    seedStoreForTeam(baseTeam, [cancelledTask, activeTask], members)

    await createSquadRunRecords({
      runId: "run-prestart-cancel",
      teamId: baseTeam.id,
      objective: baseTeam.task,
      origin: "chat",
      startedAt: Date.now(),
      executionConstraints: {
        version: 1,
        teamConfig: baseTeam.config,
        origin: "chat",
        triggeredFrom: { source: "ui" },
        requirePlanApprovalFloor: false,
      },
    })
    const res = await runSquadLifecycle(
      { teamId: baseTeam.id, runId: "run-prestart-cancel" },
      { runtimeDeps: buildDeps(baseTeam, [cancelledTask, activeTask], members) }
    )
    expect(res.status).toBe("completed")
    expect(executeAgent).toHaveBeenCalledTimes(1)
    expect(openWorkspaceDispatchMock.mock.calls.map(([i]) => i.taskId)).toEqual(["t-active"])
    expect(useAgentTeamStore.getState().tasks["t-cancelled"].status).toBe("cancelled")
    expect(useAgentTeamStore.getState().tasks["t-active"].status).toBe("completed")

    // All-cancelled run settles cleanly as cancelled with 0 workspace leases and 0 model calls.
    ;(executeAgent as jest.Mock).mockClear()
    openWorkspaceDispatchMock.mockClear()
    const onlyCancelled = [{ ...task("t-only"), status: "cancelled" as const }]
    seedStoreForTeam(baseTeam, onlyCancelled, members)
    await createSquadRunRecords({
      runId: "run-all-cancelled",
      teamId: baseTeam.id,
      objective: baseTeam.task,
      origin: "chat",
      startedAt: Date.now(),
      executionConstraints: {
        version: 1,
        teamConfig: baseTeam.config,
        origin: "chat",
        triggeredFrom: { source: "ui" },
        requirePlanApprovalFloor: false,
      },
    })
    const allCancelledRes = await runSquadLifecycle(
      { teamId: baseTeam.id, runId: "run-all-cancelled" },
      { runtimeDeps: buildDeps(baseTeam, onlyCancelled, members) }
    )
    expect(allCancelledRes).toMatchObject({ runId: "run-all-cancelled", status: "cancelled" })
    expect(await getDb().agentTeamRuns.get("run-all-cancelled")).toMatchObject({
      status: "cancelled",
    })
    expect(executeAgent).not.toHaveBeenCalled()
    expect(openWorkspaceDispatchMock).not.toHaveBeenCalled()
  })

  it("blocks tasks depending on a cancelled upstream while still running independent tasks", async () => {
    ;(executeAgent as jest.Mock).mockResolvedValue({
      channel: "text",
      text: "independent sibling ok",
      usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
    })
    const tUpstream = { ...task("t-upstream"), status: "cancelled" as const }
    const tDependent = task("t-dependent", ["t-upstream"])
    const tIndependent = task("t-independent")
    const members = [lead, worker("w1")]
    seedStoreForTeam(baseTeam, [tUpstream, tDependent, tIndependent], members)

    await createSquadRunRecords({
      runId: "run-cancelled-dep",
      teamId: baseTeam.id,
      objective: baseTeam.task,
      origin: "chat",
      startedAt: Date.now(),
      executionConstraints: {
        version: 1,
        teamConfig: baseTeam.config,
        origin: "chat",
        triggeredFrom: { source: "ui" },
        requirePlanApprovalFloor: false,
      },
    })
    const res = await runSquadLifecycle(
      { teamId: baseTeam.id, runId: "run-cancelled-dep" },
      { runtimeDeps: buildDeps(baseTeam, [tUpstream, tDependent, tIndependent], members) }
    )
    expect(res.status).toBe("failed")
    expect(res.reason).toContain("t-dependent")
    expect(executeAgent).toHaveBeenCalledTimes(1)
    expect(openWorkspaceDispatchMock.mock.calls.map(([i]) => i.taskId)).toEqual(["t-independent"])
    expect(useAgentTeamStore.getState().tasks["t-independent"].status).toBe("completed")
    expect(useAgentTeamStore.getState().tasks["t-upstream"].status).toBe("cancelled")
    expect(useAgentTeamStore.getState().tasks["t-dependent"].status).toBe("pending")
  })

  it("handles mid-run cancel-vs-claim races deterministically in both directions", async () => {
    const serialTeam: AgentTeam = {
      ...baseTeam,
      config: { ...baseTeam.config, maxConcurrentTeammates: 1 },
    }
    const t1 = task("t1-first")
    const t2 = task("t2-cancel-wins")
    const members = [lead, worker("w1")]
    seedStoreForTeam(serialTeam, [t1, t2], members)

    let enteredFirst!: () => void
    let releaseFirst!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      enteredFirst = resolve
    })
    ;(executeAgent as jest.Mock).mockImplementation(async () => {
      enteredFirst()
      await new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      return {
        channel: "text",
        text: "t1 completed",
        usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
      }
    })

    await createSquadRunRecords({
      runId: "run-cancel-race",
      teamId: serialTeam.id,
      objective: serialTeam.task,
      origin: "chat",
      startedAt: Date.now(),
      executionConstraints: {
        version: 1,
        teamConfig: serialTeam.config,
        origin: "chat",
        triggeredFrom: { source: "ui" },
        requirePlanApprovalFloor: false,
      },
    })
    const running = runSquadLifecycle(
      { teamId: serialTeam.id, runId: "run-cancel-race" },
      { runtimeDeps: buildDeps(serialTeam, [t1, t2], members) }
    )
    await firstStarted

    // Direction 1 (claim won race on t1): t1 is in_progress, so board moveTask to cancelled is refused.
    expect(useAgentTeamStore.getState().tasks["t1-first"].status).toBe("in_progress")
    expect(useAgentTeamStore.getState().moveTask("t1-first", "cancelled")).toEqual({
      ok: false,
      reason: "runtime-owned",
    })

    // Direction 2 (cancel wins race on t2 after DAG synthesis, before t2 claims):
    expect(useAgentTeamStore.getState().moveTask("t2-cancel-wins", "cancelled")).toEqual({
      ok: true,
    })

    releaseFirst()
    const res = await running
    expect(res.status).toBe("completed")
    expect(executeAgent).toHaveBeenCalledTimes(1)
    expect(openWorkspaceDispatchMock.mock.calls.map(([i]) => i.taskId)).toEqual(["t1-first"])
    expect(useAgentTeamStore.getState().tasks["t1-first"].status).toBe("completed")
    expect(useAgentTeamStore.getState().tasks["t2-cancel-wins"].status).toBe("cancelled")
  })
})

describe("runTeamLifecycle — a Squad whose members decide (ADR-0278)", () => {
  const autonomousTeam: AgentTeam = {
    ...baseTeam,
    config: { ...baseTeam.config, executionMode: "autonomous", tokenBudget: 10_000 },
  }
  const members = [lead, worker("w1"), worker("w2")]
  const RUN_ID = "run-autonomous"
  const board = () => useAgentTeamStore.getState().tasks
  const asMember = (id: string, taskId: string) => {
    const { desk } = getTeamRunContext(RUN_ID)!
    return (tool: Parameters<typeof runSquadTaskTool>[0], args: Record<string, unknown>) =>
      runSquadTaskTool(tool, args, { id, name: id, taskId }, desk!, { tell: async () => true })
  }
  /** Which task a turn works on, from the prompt it was given. */
  const turns = (byTask: Record<string, () => Promise<void>>) => {
    const order: string[] = []
    ;(executeAgent as jest.Mock).mockImplementation(async (prompt: string) => {
      const row = Object.values(board()).find(
        (item) => item.status === "in_progress" && prompt.includes(item.description!)
      )!
      order.push(row.title)
      await byTask[row.id]?.()
      return {
        channel: "text",
        text: `${row.title} done`,
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
      }
    })
    return order
  }
  const run = async (team: AgentTeam, tasks: AgentTeamTask[]) => {
    useAgentTeamStore.setState({
      teams: { [team.id]: { ...team, taskIds: tasks.map((t) => t.id) } },
      teammates: Object.fromEntries(members.map((m) => [m.id, m])),
      tasks: Object.fromEntries(tasks.map((t) => [t.id, t])),
    })
    await createSquadRunRecords({
      runId: RUN_ID,
      teamId: team.id,
      objective: team.task,
      origin: "chat",
      startedAt: Date.now(),
      executionConstraints: {
        version: 1,
        teamConfig: team.config,
        origin: "interactive",
        triggeredFrom: { source: "ui" },
        requirePlanApprovalFloor: false,
      },
    })
    return runSquadLifecycle(
      { teamId: team.id, runId: RUN_ID },
      { runtimeDeps: buildDeps(team, tasks, members) }
    )
  }

  it("a task added in front of another runs first, and a claimed one goes to its claimant", async () => {
    const order = turns({
      t1: async () => {
        await asMember("w2", "elsewhere")("task_claim", { taskId: "t2" })
        const act = asMember("w1", "t1")
        const planVersion = /Plan (\S+)/.exec(await act("task_list", {}))![1]
        const answer = await act("task_change_plan", {
          planVersion,
          reason: "The export needs a font first",
          add: [{ title: "Fetch the font", description: "Get it", blocks: ["t2"] }],
        })
        expect(answer).toMatch(/^Done\./)
      },
    })
    const result = await run(autonomousTeam, [task("t1"), task("t2", ["t1"])])
    expect(result.status).toBe("completed")
    expect(order).toEqual(["t1", "Fetch the font", "t2"])
    expect(Object.values(board()).map((row) => row.status)).toEqual([
      "completed",
      "completed",
      "completed",
    ])
    expect(openWorkspaceDispatchMock.mock.calls.at(-1)![0]).toMatchObject({
      taskId: "t2",
      teammateId: "w2",
    })
  })

  it("a change beyond what the member may do waits for a person, and the run waits for it", async () => {
    const reads = { ...task("t1"), metadata: { access: "read" } } as AgentTeamTask
    const order = turns({
      t1: async () => {
        const act = asMember("w1", "t1")
        const planVersion = /Plan (\S+)/.exec(await act("task_list", {}))![1]
        const answer = await act("task_change_plan", {
          planVersion,
          reason: "It has to be fixed too",
          add: [{ title: "Fix it", description: "Write the fix", access: "write" }],
        })
        expect(answer).toMatch(/A person decides/)
      },
    })
    const running = run(autonomousTeam, [reads])
    await answerPendingReview("replan", "approve")
    expect((await running).status).toBe("completed")
    expect(order).toEqual(["t1", "Fix it"])
  })

  it.each([
    ["autonomous", { t1: "completed", t2: "completed" }],
    // Its other tasks are stopped, as they always were. The one that crossed
    // the limit still gets to its end.
    ["coordinated", { t1: "completed" }],
  ] as const)(
    "%s, nobody there: a limit crossed inside a turn starts nothing new and wastes no turn",
    async (executionMode, statuses) => {
      const team: AgentTeam = {
        ...autonomousTeam,
        config: {
          ...autonomousTeam.config,
          executionMode,
          maxConcurrentTeammates: 2,
          tokenBudget: 100,
          governancePolicy: {
            approval: { requirePlanApproval: false, requireDelegationApproval: false },
            budget: {
              tokenBudget: 100,
              warningThreshold: 0.5,
              criticalThreshold: 1,
              onCritical: "pause_for_review",
            },
            escalation: { allowOperatorPatternOverride: true, pauseOnHighRisk: false },
          },
        },
      }
      // Tasks that write the same repository take turns; these read it.
      const tasks = [task("t1"), task("t2"), task("t3", ["t1", "t2"])].map(
        (row) => ({ ...row, metadata: { access: "read" } }) as AgentTeamTask
      )
      useAgentTeamStore.setState({
        teams: { [team.id]: { ...team, taskIds: tasks.map((t) => t.id) } },
        teammates: Object.fromEntries(members.map((m) => [m.id, m])),
        tasks: Object.fromEntries(tasks.map((t) => [t.id, t])),
      })
      let started = 0
      let bothWork!: () => void
      const together = new Promise<void>((resolve) => (bothWork = resolve))
      ;(executeAgent as jest.Mock).mockImplementation(
        async (prompt: string, config: { accounting: TurnMeter }) => {
          if (++started === 2) bothWork()
          await together
          const crosses = prompt.includes(tasks[0].description!)
          if (crosses) {
            config.accounting.onModelCall({
              id: "crossing",
              startedAt: 1,
              endedAt: 2,
              outcome: "ok",
              usage: {
                inputTokens: 100,
                outputTokens: 10,
                cacheReadTokens: 0,
                cacheCreationTokens: 0,
              },
            })
          }
          // More work after the limit was crossed.
          await new Promise((resolve) => setTimeout(resolve, crosses ? 20 : 60))
          return {
            channel: "text",
            text: "done",
            usage: crosses
              ? { promptTokens: 100, completionTokens: 10, totalTokens: 110 }
              : { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          }
        }
      )
      const deps = buildDeps(team, tasks, members)
      const result = await runTeamLifecycle(team.id, { ...deps, origin: "scheduler" })
      expect(result).toMatchObject({
        status: "cancelled",
        reason: expect.stringMatching(/Token budget exhausted/),
      })
      expect(started).toBe(2)
      expect(deps._taskStatuses).toMatchObject(statuses)
      expect(deps._taskStatuses).not.toHaveProperty("t3")
    }
  )

  it("without a token budget it runs as the plan says, and members have no desk", async () => {
    let desk: unknown = "not read"
    const order = turns({
      t1: async () => {
        desk = getTeamRunContext(RUN_ID)!.desk
      },
    })
    const unlimited = {
      ...autonomousTeam,
      config: { ...autonomousTeam.config, tokenBudget: 0 },
    }
    expect((await run(unlimited, [task("t1"), task("t2", ["t1"])])).status).toBe("completed")
    expect(desk).toBeUndefined()
    expect(order).toEqual(["t1", "t2"])
  })
})

describe("runTeamLifecycle — budget governance, extension & restart preservation (F03, F04, T03)", () => {
  it("pauses on Governance budget critical without stalling, resumes next task on extension, and preserves spent+extended budget across re-entry", async () => {
    const governedTeam: AgentTeam = {
      ...baseTeam,
      config: {
        ...baseTeam.config,
        maxConcurrentTeammates: 1,
        tokenBudget: 0,
        governancePolicy: {
          approval: { requirePlanApproval: false, requireDelegationApproval: false },
          budget: {
            tokenBudget: 100,
            warningThreshold: 0.5,
            criticalThreshold: 0.85,
            onCritical: "pause_for_review",
          },
          escalation: { allowOperatorPatternOverride: true, pauseOnHighRisk: false },
        },
      },
    }
    const tasks = [task("b1"), task("b2", ["b1"]), task("b3", ["b2"])]
    const members = [lead, worker("w1")]
    useAgentTeamStore.setState({
      teams: { [governedTeam.id]: { ...governedTeam, taskIds: tasks.map((t) => t.id) } },
      teammates: Object.fromEntries(members.map((m) => [m.id, m])),
      // b3 joins the board while the run is paused.
      tasks: Object.fromEntries(tasks.slice(0, 2).map((t) => [t.id, t])),
    })

    let calls = 0
    const runId = "run-budget-resume-t03"
    ;(executeAgent as jest.Mock).mockImplementation(async () => {
      calls += 1
      if (calls === 1) {
        // 90 / 100 crosses 0.85 critical -> opens crossing-1 while inflight drains to 0!
        return {
          channel: "text",
          text: "b1 done",
          usage: { promptTokens: 45, completionTokens: 45, totalTokens: 90 },
        }
      }
      if (calls === 2) {
        // After +150 extension (limit = 250, used = 90 + 60 = 150 < 212.5): b2 finishes!
        return {
          channel: "text",
          text: "b2 done",
          usage: { promptTokens: 30, completionTokens: 30, totalTokens: 60 },
        }
      }
      // Leg 2 (re-entry on same runId): used starts at 150 against limit 250 (NOT 100 and NOT 400!).
      // Spending +70 brings total to 220 / 250 (0.88 >= 0.85) -> opens crossing-2!
      return {
        channel: "text",
        text: "b3 done",
        usage: { promptTokens: 35, completionTokens: 35, totalTokens: 70 },
      }
    })

    await createSquadRunRecords({
      runId,
      teamId: governedTeam.id,
      objective: governedTeam.task,
      origin: "chat",
      startedAt: Date.now(),
      executionConstraints: {
        version: 1,
        teamConfig: governedTeam.config,
        origin: "chat",
        triggeredFrom: { source: "ui" },
        requirePlanApprovalFloor: false,
      },
    })

    let pauseDone: Promise<unknown> | undefined
    const makeLiveDeps = (
      taskFilter?: (t: AgentTeamTask) => boolean,
      pauseBeforeCompletion = false
    ): RunTeamLifecycleDeps => ({
      ...buildDeps(governedTeam, Object.values(useAgentTeamStore.getState().tasks), members),
      runId,
      ...(taskFilter ? { taskFilter } : {}),
      ...(pauseBeforeCompletion
        ? {
            beforeCompletion: async () => {
              await pauseDone
            },
          }
        : {}),
      storeReader: {
        getTeam: () => governedTeam,
        getTeammates: () => members,
        getTeamTasks: () => Object.values(useAgentTeamStore.getState().tasks),
      },
      storeWriter: {
        addMessage: () => {},
        setTaskStatus: (id, status, res, err) => {
          useAgentTeamStore.getState().setTaskStatus(id, status, res, err)
          if (id === "b2" && status === "completed" && !pauseDone) {
            // Operator pause via canonical control plane after b2 completes!
            pauseDone = controlSquadRun({ runId }, "pause")
          }
        },
        updateTeammate: (id, u) => useAgentTeamStore.getState().updateTeammate(id, u),
        updateTask: (id, u) => useAgentTeamStore.getState().updateTask(id, u),
        getTaskStatus: (tid, id) => {
          const row = useAgentTeamStore.getState().tasks[id]
          return row && row.teamId === tid ? row.status : undefined
        },
        claimTaskForDispatch: (tid, id, opts) =>
          useAgentTeamStore.getState().claimTaskForDispatch(tid, id, opts),
      },
    })

    // Leg 1: execute b1 (90 tokens -> crossing-1), approve +150 tokens, verify b2 ACTUALLY executes, then pause!
    const firstLeg = runTeamLifecycle(governedTeam.id, makeLiveDeps(undefined, true))

    await answerPendingReview("budget_extension", "approve", { extraTokens: 150 })
    await firstLeg
    await pauseDone
    expect(await getDb().agentTeamRuns.get(runId)).toMatchObject({ status: "paused" })
    expect(useAgentTeamStore.getState().tasks.b1.status).toBe("completed")
    expect(useAgentTeamStore.getState().tasks.b2.status).toBe("completed")
    useAgentTeamStore.setState((state) => ({ tasks: { ...state.tasks, b3: tasks[2]! } }))

    // Unpause via canonical control plane and re-enter on the SAME runId for remaining work (b3):
    const resumeCtrl = await controlSquadRun({ runId }, "resume", {
      isLive: () => false,
      readiness: async () => ({ blocked: false }),
      reenter: async () => undefined,
    })
    expect(resumeCtrl).toMatchObject({ ok: true, status: "running" })
    const { getDurableTeamCoordinator } = await import("./durable/durable-runtime")
    getDurableTeamCoordinator().setRunPaused(runId, false)
    const { prepareSquadResume, resumeTaskFilter } = await import("./squad/squad-lifecycle-runner")
    await prepareSquadResume(governedTeam.id, { runId })
    const secondLeg = runTeamLifecycle(governedTeam.id, makeLiveDeps(resumeTaskFilter))

    // b3 spends 70 -> 150 + 70 = 220 / 250 (0.88 >= 0.85) -> opens crossing-2!
    const deadline = Date.now() + 4_000
    let secondInterruptId: string | undefined
    let secondSubject: { used?: number; limit?: number } | undefined
    while (!secondInterruptId && Date.now() < deadline) {
      const pending = await pendingReviews("budget_extension")
      if (pending[0]) {
        secondInterruptId = pending[0].id
        secondSubject = pending[0].subject as { used?: number; limit?: number }
      } else {
        await new Promise((r) => setTimeout(r, 10))
      }
    }
    expect(secondInterruptId).toMatch(/:crossing-2$/)
    // Proves initialUsed=150 (+70 = 220) AND +150 extension was applied ONCE (limit=250, not 100 or 400)!
    expect(secondSubject).toEqual({ used: 220, limit: 250 })

    await answerPendingReview("budget_extension", "approve", { extraTokens: 100 })
    const secondResult = await secondLeg
    expect(secondResult.status).toBe("completed")
    expect(calls).toBe(3)
    expect(useAgentTeamStore.getState().tasks.b3.status).toBe("completed")
  })

  it("resumes pending tasks after deadlock gate approval instead of stalling at concurrency 0 (F04)", async () => {
    const deadlockTeam: AgentTeam = {
      ...baseTeam,
      config: {
        ...baseTeam.config,
        maxConcurrentTeammates: 1,
        enableDeadlockRecovery: true,
        nudges: { enabled: false },
        // Allow enough step attempts so runStep retries d1 once w1 is unquarantined.
        enableTaskRetry: true,
        maxRetries: 4,
      },
    }
    const tasks = [task("d1"), task("d2", ["d1"])]
    const members = [lead, worker("w1")]
    let attempts = 0
    ;(executeAgent as jest.Mock).mockImplementation(async () => {
      attempts += 1
      if (attempts <= 2) {
        // Empty text returns normally from executeAgent (recording local stop-proof)
        // and throws EMPTY_OUTPUT in dispatchTeammate; 2 failures trip w1's breaker
        // (`minEvents: 2, failureThresholdPct: 50`) -> pool.onAllUnavailable fires!
        return {
          channel: "text",
          text: "",
          usage: { promptTokens: 1, completionTokens: 0, totalTokens: 1 },
        }
      }
      return {
        channel: "text",
        text: `recovered-${attempts}`,
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      }
    })

    const runId = "run-deadlock-resume-f04"
    await createSquadRunRecords({
      runId,
      teamId: deadlockTeam.id,
      objective: deadlockTeam.task,
      origin: "chat",
      startedAt: Date.now(),
    })
    const deps = { ...buildDeps(deadlockTeam, tasks, members), runId }
    const running = runTeamLifecycle(deadlockTeam.id, deps)

    await answerPendingReview("deadlock", "approve", { resetAll: true })
    const res = await running
    expect(res.status).toBe("completed")
    expect(deps._taskStatuses).toMatchObject({ d1: "completed", d2: "completed" })
  })

  it("preserves outputs from all executed waves in readSquadRunReport on adaptive multi-wave runs (F05)", async () => {
    const adaptiveTeam: AgentTeam = {
      ...baseTeam,
      config: {
        ...baseTeam.config,
        progressLedger: { enabled: true },
      },
    }
    const tasks = [task("w1-step"), task("w2-step", ["w1-step"])]
    const members = [lead, worker("w1")]
    let stepCall = 0
    ;(executeAgent as jest.Mock).mockImplementation(async () => {
      stepCall += 1
      if (stepCall === 1) {
        return {
          channel: "text",
          text: "wave-1 distinct artifact",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        }
      }
      if (stepCall === 2) {
        return {
          channel: "text",
          text: '```json\n{"action":"continue","reasoning":"proceed to wave 2"}\n```',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        }
      }
      if (stepCall === 3) {
        return {
          channel: "text",
          text: "wave-2 distinct summary",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        }
      }
      return {
        channel: "text",
        text: '```json\n{"action":"continue","reasoning":"done"}\n```',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      }
    })
    const runId = "run-multi-wave-report-f05"
    const res = await runTeamLifecycle(adaptiveTeam.id, {
      ...buildDeps(adaptiveTeam, tasks, members),
      runId,
    })
    expect(res.status).toBe("completed")
    const { readSquadRunReport } = await import("./squad/squad-run-report")
    const report = await readSquadRunReport(runId)
    expect(report.text).toContain("wave-1 distinct artifact")
    expect(report.text).toContain("wave-2 distinct summary")
  })
})
