/**
 * @jest-environment jsdom
 *
 * Wave 4.1 desktop-write bridge handlers — Workflow CRUD, Twin source/job
 * control, conversation overrides, and app-data backup. Kept in a separate
 * file from `desktop-write-source.test.ts` (which uses real Dexie) so these
 * can mock the underlying Dexie/store ops and assert the dispatch contract in
 * isolation.
 */

import "fake-indexeddb/auto"

jest.mock("@/lib/companion/agent-team-write-handlers", () => ({
  handleTeamRunStart: jest.fn(),
  handleTeamTaskMove: jest.fn(),
  handleTeamTaskCreate: jest.fn(),
  handleTeamTaskComment: jest.fn(),
}))

jest.mock("@/lib/gateway/runtime-bridge", () => ({
  dispatchGatewayRuntimeCommand: jest.fn(async () => ({ body: { input: "masked" } })),
}))

jest.mock("@/lib/db/workflows", () => ({
  createWorkflow: jest.fn(async (draft: Record<string, unknown>) => ({ id: "wf1", ...draft })),
  listWorkflowRuns: jest.fn(async () => [{ id: "run1", workflowId: "wf1" }]),
  clearTerminalRunsForWorkflow: jest.fn(async () => ({ deletedCount: 3, skippedActiveCount: 1 })),
  deleteTerminalWorkflowRuns: jest.fn(async (_workflowId: string, runIds: string[]) => ({
    deletedIds: runIds.slice(1),
    skippedActiveIds: runIds.slice(0, 1),
  })),
}))
jest.mock("@/lib/db/workflow-folders", () => ({
  saveFolder: jest.fn(async (folder: Record<string, unknown>) => folder),
  deleteFolder: jest.fn(async () => undefined),
}))
jest.mock("@/lib/workflow/remote/host-commands", () => ({
  publishWorkflowDraft: jest.fn(async () => ({ published: { at: 1 }, interface: {} })),
  updateWorkflowForClient: jest.fn(
    async ({ id, changes }: { id: string; changes: Record<string, unknown> }) =>
      id === "wf1" ? { id, ...changes } : undefined
  ),
  deleteWorkflowForClient: jest.fn(async () => null),
}))
jest.mock("@/lib/credentials/http-credential-store", () => ({
  saveHttpCredential: jest.fn(async () => undefined),
  deleteHttpCredential: jest.fn(async () => undefined),
  listHttpCredentials: jest.fn(async () => []),
}))
jest.mock("@/lib/scheduler/sources/workflow-source", () => {
  const pause = jest.fn(async () => undefined)
  const resume = jest.fn(async () => undefined)
  return {
    pause,
    resume,
    createWorkflowSource: jest.fn(() => ({ pause, resume })),
    listWorkflowSchedules: jest.fn(async () => [
      { workflowId: "wf1", triggerId: "t1", cron: "0 9 * * *", published: true, paused: false },
      { workflowId: "wf2", triggerId: "t2", cron: "0 9 * * *", published: true, paused: false },
      { workflowId: "wf3", triggerId: "t2", cron: "0 9 * * *", published: true, paused: false },
      { workflowId: "wf4", triggerId: "draft", cron: "0 9 * * *", published: false, paused: false },
    ]),
  }
})
jest.mock("@/lib/db/twins", () => ({
  deleteTwin: jest.fn(async () => ({ sources: 2, chunks: 5 })),
}))
jest.mock("@/lib/db/twin-sources", () => ({
  listTwinSourcesByTwin: jest.fn(async () => [{ id: "src1" }]),
  updateTwinSource: jest.fn(async (id: string, patch: Record<string, unknown>) => ({
    id,
    ...patch,
  })),
  deleteTwinSource: jest.fn(async () => undefined),
}))
jest.mock("@/lib/db/twin-jobs", () => ({
  getTwinJob: jest.fn(async () => ({ id: "job1", status: "running" })),
  listActiveJobsByTwin: jest.fn(async () => [{ id: "job1" }]),
  cancelJob: jest.fn(async () => undefined),
  pauseJob: jest.fn(async () => undefined),
  resumeJob: jest.fn(async () => undefined),
  retryDeadLetterJob: jest.fn(async () => undefined),
}))
jest.mock("@/lib/twin/lifecycle", () => ({
  removeTwin: jest.fn(async () => ({
    ok: true,
    removed: true,
    value: { sources: 2, chunks: 5 },
  })),
  removeTwinSource: jest.fn(async () => ({ ok: true, removed: true })),
}))
jest.mock("@/lib/db/conversation-overrides", () => ({
  upsertByConversationKey: jest.fn(async (input: Record<string, unknown>) => ({
    id: "co1",
    ...input,
  })),
}))
jest.mock("@/lib/data/build-package", () => ({
  buildBackupPackage: jest.fn(async () => ({ schemaVersion: 3, tables: {} })),
}))
jest.mock("@/lib/data/apply-package", () => ({
  applyBackupPackage: jest.fn(async () => ({ applied: true })),
}))
jest.mock("@/lib/chat/mentions/host-reference-rpc", () => ({
  sessionReferenceSearch: jest.fn(async () => ({ candidates: [] })),
  sessionReferenceSnapshot: jest.fn(async () => ({ records: [] })),
}))
jest.mock("@/lib/chat/search/host-history-search", () => ({
  handleHostChatHistorySearch: jest.fn(async () => ({
    results: [],
    moreOlderHistory: false,
    indexIncomplete: false,
  })),
}))
jest.mock("@/lib/companion/desktop-message-source", () => ({
  locateTranscriptMessage: jest.fn(async () => ({ found: true, revision: 1, itemKey: "t1" })),
  searchSessionHistory: jest.fn(async () => ({
    results: [],
    moreOlderHistory: false,
    indexIncomplete: false,
  })),
}))

jest.mock("@/lib/ai/agent/external/config/host-config-service", () => ({
  defaultReadinessAssessor: jest.fn(async () => async () => ({ status: "ready" })),
  duplicateHostExternalAgentConfig: jest.fn(async (input: { configId: string }) => ({
    configId: "eac_copy",
    revision: "eacr_1",
    lifecycleGeneration: 1,
    seq: 2,
    enabled: false,
    lifecycleStatus: "ready",
    createdAt: 1,
    updatedAt: 1,
    config: { name: "Pi (copy)", duplicatedFromAgentId: input.configId },
  })),
}))

jest.mock("@/lib/work-submission/paired-turn-adapter", () => ({
  isPairedTurnCommand: (command: string) =>
    command === "paired_turn_admit" || command === "paired_turn_abandon",
  dispatchPairedTurnCommand: jest.fn(async () => ({ admitted: true, submissionId: "work:r" })),
}))

jest.mock("@/lib/files-library/remote/host-dispatch", () => ({
  dispatchFilesHostCommand: jest.fn(async () => ({ folders: [] })),
}))
jest.mock("@/lib/pet/remote/host-dispatch", () => ({
  dispatchPetHostCommand: jest.fn(async () => ({ ok: true, dndUntil: 1_700_000_000_000 })),
}))

jest.mock("@/lib/ai/local-engine/host-rpc", () => ({
  handleLocalEngineRead: jest.fn(async () => ({ ok: true, value: { connected: true } })),
  handleLocalEngineMutate: jest.fn(async () => ({ ok: true, value: { supported: true } })),
}))

import { dispatchCommand } from "./desktop-write-source"
import { registerRun, unregisterRun } from "@/lib/workflow/runtime/run-cancel-registry"

const workflows = jest.requireMock("@/lib/db/workflows") as Record<string, jest.Mock>
const workflowFolders = jest.requireMock("@/lib/db/workflow-folders") as Record<string, jest.Mock>
const hostCommands = jest.requireMock("@/lib/workflow/remote/host-commands") as Record<
  string,
  jest.Mock
>
const httpCredentials = jest.requireMock("@/lib/credentials/http-credential-store") as Record<
  string,
  jest.Mock
>
const workflowSource = jest.requireMock("@/lib/scheduler/sources/workflow-source") as Record<
  string,
  jest.Mock
>
const twinJobs = jest.requireMock("@/lib/db/twin-jobs") as Record<string, jest.Mock>
const buildPkg = jest.requireMock("@/lib/data/build-package") as Record<string, jest.Mock>
const applyPkg = jest.requireMock("@/lib/data/apply-package") as Record<string, jest.Mock>
const references = jest.requireMock("@/lib/chat/mentions/host-reference-rpc") as Record<
  string,
  jest.Mock
>

beforeEach(() => jest.clearAllMocks())

describe("dispatchCommand: internal gateway runtime", () => {
  it.each([
    "gateway_privacy_prepare",
    "gateway_middleware_request",
    "gateway_middleware_provider",
    "gateway_middleware_event",
    "gateway_middleware_response",
    "gateway_middleware_usage",
    "gateway_bridge_search",
    "gateway_bridge_vision",
  ])("delegates %s through the shared desktop/headless handler", async (command) => {
    const { dispatchGatewayRuntimeCommand } = jest.requireMock("@/lib/gateway/runtime-bridge")
    const payload = {
      requestId: "native-request",
      accountGeneration: 2,
      body: { input: "original" },
    }
    await expect(dispatchCommand(command, payload)).resolves.toEqual({
      ok: true,
      value: { body: { input: "masked" } },
    })
    expect(dispatchGatewayRuntimeCommand).toHaveBeenCalledWith(command, payload)
  })
})

describe("dispatchCommand: team_run_start", () => {
  it("passes the authenticated host payload and returns canonical admission unchanged", async () => {
    const { handleTeamRunStart } = jest.requireMock("@/lib/companion/agent-team-write-handlers")
    const payload = {
      teamId: "squad-1",
      launchId: "e04469bc-e100-43f8-9e15-a96c0d7f1847",
      callerDeviceId: "phone",
    }
    const outcome = {
      started: false,
      reason: "not_ready",
      blockers: [{ code: "missing_environment_ref" }],
    }
    handleTeamRunStart.mockResolvedValueOnce(outcome)
    expect(await dispatchCommand("team_run_start", payload)).toBe(outcome)
    expect(handleTeamRunStart).toHaveBeenCalledWith(payload)
  })
})

describe("dispatchCommand: paired_turn_*", () => {
  it("hands a paired direct turn's admission to the work-submission adapter", async () => {
    const adapter = jest.requireMock("@/lib/work-submission/paired-turn-adapter") as Record<
      string,
      jest.Mock
    >
    const payload = { sessionId: "s1", runId: "paired:r", prompt: "hi", callerAccountId: "a" }
    await expect(dispatchCommand("paired_turn_admit", payload)).resolves.toEqual({
      admitted: true,
      submissionId: "work:r",
    })
    expect(adapter.dispatchPairedTurnCommand).toHaveBeenCalledWith("paired_turn_admit", payload)
    await dispatchCommand("paired_turn_abandon", { submissionId: "work:r" })
    expect(adapter.dispatchPairedTurnCommand).toHaveBeenLastCalledWith("paired_turn_abandon", {
      submissionId: "work:r",
    })
  })
})

describe("dispatchCommand: external_agent_config_duplicate", () => {
  const hostConfigs = jest.requireMock(
    "@/lib/ai/agent/external/config/host-config-service"
  ) as Record<string, jest.Mock>

  it("hands the source and the choices to the host service and returns the wire row", async () => {
    const res = (await dispatchCommand("external_agent_config_duplicate", {
      configId: "eac_1",
      name: "Pi (copy)",
      stateIsolation: "isolated",
      enabled: false,
    })) as { config: { configId: string; config: Record<string, unknown> } }
    expect(hostConfigs.duplicateHostExternalAgentConfig).toHaveBeenCalledWith(
      { configId: "eac_1", name: "Pi (copy)", stateIsolation: "isolated", enabled: false },
      expect.objectContaining({ assessReadiness: expect.any(Function) })
    )
    expect(res.config.configId).toBe("eac_copy")
    expect(res.config.config.duplicatedFromAgentId).toBe("eac_1")
  })

  it("leaves the optional choices to the host's defaults", async () => {
    await dispatchCommand("external_agent_config_duplicate", { configId: "eac_1" })
    expect(hostConfigs.duplicateHostExternalAgentConfig).toHaveBeenCalledWith(
      { configId: "eac_1", name: undefined, stateIsolation: undefined, enabled: undefined },
      expect.anything()
    )
  })

  it("refuses a malformed request before touching the store", async () => {
    await expect(dispatchCommand("external_agent_config_duplicate", {})).rejects.toThrow(
      /configId is required/
    )
    await expect(
      dispatchCommand("external_agent_config_duplicate", { configId: "eac_1", name: 3 })
    ).rejects.toThrow(/name must be a string/)
    await expect(
      dispatchCommand("external_agent_config_duplicate", {
        configId: "eac_1",
        stateIsolation: "private",
      })
    ).rejects.toThrow(/stateIsolation must be/)
    await expect(
      dispatchCommand("external_agent_config_duplicate", { configId: "eac_1", enabled: "yes" })
    ).rejects.toThrow(/enabled must be a boolean/)
    expect(hostConfigs.duplicateHostExternalAgentConfig).not.toHaveBeenCalled()
  })
})

describe("dispatchCommand: workflow CRUD", () => {
  it("workflow_create returns the created row", async () => {
    const res = (await dispatchCommand("workflow_create", { draft: { name: "Demo" } })) as {
      workflow: { id: string; name: string }
    }
    expect(workflows.createWorkflow).toHaveBeenCalledWith({ name: "Demo" }, {})
    expect(res.workflow.id).toBe("wf1")
    expect(res.workflow.name).toBe("Demo")
  })

  it("workflow_create keeps the id a paired client minted, and reads null as cleared", async () => {
    await dispatchCommand("workflow_create", {
      id: "wf_phone_1",
      draft: { name: "From phone", description: null },
    })
    expect(workflows.createWorkflow).toHaveBeenCalledWith(
      { name: "From phone", description: undefined },
      { id: "wf_phone_1" }
    )
  })

  it("workflow_create rejects a missing draft", async () => {
    await expect(dispatchCommand("workflow_create", {})).rejects.toThrow(/draft is required/)
  })

  it("workflow_update hands over the change and what it was made from", async () => {
    const res = await dispatchCommand("workflow_update", {
      id: "wf1",
      patch: { name: "New", pinData: null },
      baseDigests: ["wfv1:seen"],
    })
    // A field the editor cleared arrives as null and clears the Host's value.
    const changes = { name: "New", pinData: undefined }
    expect(hostCommands.updateWorkflowForClient).toHaveBeenCalledWith({
      id: "wf1",
      changes,
      baseDigests: ["wfv1:seen"],
    })
    // An object, as the closed `LegacyRecord` output contract requires.
    expect(res).toEqual({ workflow: { id: "wf1", ...changes } })
  })

  it("workflow_update from a client that does not say what it saw names nothing", async () => {
    await dispatchCommand("workflow_update", { id: "wf1", patch: { name: "New" } })
    expect(hostCommands.updateWorkflowForClient).toHaveBeenCalledWith({
      id: "wf1",
      changes: { name: "New" },
      baseDigests: undefined,
    })
  })

  it("workflow_publish passes on what names the draft and labels the version", async () => {
    const definitionDigest = `wfv1:${"0".repeat(32)}`
    await expect(
      dispatchCommand("workflow_publish", {
        id: "wf1",
        definitionDigest,
        versionName: "Baseline",
        adminLease: "l",
      })
    ).resolves.toEqual({ published: { at: 1 }, interface: {} })
    expect(hostCommands.publishWorkflowDraft).toHaveBeenCalledWith({
      id: "wf1",
      definitionDigest,
      versionName: "Baseline",
    })
    await expect(dispatchCommand("workflow_publish", { id: "wf1" })).rejects.toThrow(
      "requires id and definitionDigest"
    )
  })

  it("workflow_folder_upsert and workflow_folder_delete change a folder and answer nothing", async () => {
    const folder = { id: "wff_a", name: "Reports", parentFolderId: "root", color: "blue" }
    await expect(dispatchCommand("workflow_folder_upsert", folder)).resolves.toBeNull()
    expect(workflowFolders.saveFolder).toHaveBeenCalledWith(folder)
    await expect(dispatchCommand("workflow_folder_upsert", { id: "wff_a" })).rejects.toThrow(
      "requires id, name and parentFolderId"
    )
    await expect(dispatchCommand("workflow_folder_delete", { id: "wff_a" })).resolves.toBeNull()
    expect(workflowFolders.deleteFolder).toHaveBeenCalledWith("wff_a")
    await expect(dispatchCommand("workflow_folder_delete", {})).rejects.toThrow("id is required")
  })

  it("workflow_update refuses a workflow this Host does not have", async () => {
    await expect(
      dispatchCommand("workflow_update", { id: "wf_gone", patch: { name: "x" } })
    ).rejects.toThrow(/workflow wf_gone not found/)
  })

  it("workflow_update requires id and patch", async () => {
    await expect(dispatchCommand("workflow_update", { id: "wf1" })).rejects.toThrow(
      /patch is required/
    )
    await expect(dispatchCommand("workflow_update", { patch: {} })).rejects.toThrow(
      /id is required/
    )
  })

  it("workflow_delete says what the client saw, and passes on what was left behind", async () => {
    const seen = { id: "wf1", baseDigests: ["wfv1:seen"], environments: ["staging"] }
    await expect(dispatchCommand("workflow_delete", seen)).resolves.toBeNull()
    expect(hostCommands.deleteWorkflowForClient).toHaveBeenCalledWith(seen)
    hostCommands.deleteWorkflowForClient.mockResolvedValueOnce({ uncleared: "daemon" })
    await expect(dispatchCommand("workflow_delete", { id: "wf1" })).resolves.toEqual({
      uncleared: "daemon",
    })
    await expect(dispatchCommand("workflow_delete", {})).rejects.toThrow("id is required")
  })

  it("workflow_run_delete deletes the history, or the runs it names, and says how many", async () => {
    await expect(dispatchCommand("workflow_run_delete", { workflowId: "wf1" })).resolves.toEqual({
      deletedCount: 3,
      skippedActiveCount: 1,
    })
    await expect(
      dispatchCommand("workflow_run_delete", { workflowId: "wf1", runIds: ["r1", "r2"] })
    ).resolves.toEqual({ deletedCount: 1, skippedActiveCount: 1 })
    expect(workflows.deleteTerminalWorkflowRuns).toHaveBeenCalledWith("wf1", ["r1", "r2"])
    // An unreadable list must not read as "every run".
    await expect(
      dispatchCommand("workflow_run_delete", { workflowId: "wf1", runIds: "r1" })
    ).rejects.toThrow("runIds must be an array of strings")
    await expect(dispatchCommand("workflow_run_delete", {})).rejects.toThrow(
      "workflowId is required"
    )
    expect(workflows.clearTerminalRunsForWorkflow).toHaveBeenCalledTimes(1)
  })

  it("workflow_credential_set seals the key with its site and answers nothing", async () => {
    const id = "wfcred_0123456789abcdefghijk"
    const origin = "https://api.example.com"
    await expect(
      dispatchCommand("workflow_credential_set", { id, value: "sk-1", origin, adminLease: "l" })
    ).resolves.toBeNull()
    expect(httpCredentials.saveHttpCredential).toHaveBeenCalledWith(id, { value: "sk-1", origin })
    await expect(dispatchCommand("workflow_credential_set", { id, origin })).rejects.toThrow(
      "requires id, value and origin"
    )
  })

  it("workflow_credential_status names keys and sites, workflow_credential_delete removes one", async () => {
    const id = "wfcred_0123456789abcdefghijk"
    const credentials = [{ id, origin: "https://api.example.com" }]
    httpCredentials.listHttpCredentials.mockResolvedValueOnce(credentials)
    await expect(dispatchCommand("workflow_credential_status", { ids: [id, 7] })).resolves.toEqual({
      credentials,
    })
    expect(httpCredentials.listHttpCredentials).toHaveBeenCalledWith([id])
    await expect(dispatchCommand("workflow_credential_delete", { id })).resolves.toBeNull()
    expect(httpCredentials.deleteHttpCredential).toHaveBeenCalledWith(id)
    await expect(dispatchCommand("workflow_credential_delete", {})).rejects.toThrow(
      /id is required/
    )
  })

  it("workflow_run_list returns runs", async () => {
    const res = (await dispatchCommand("workflow_run_list", { workflowId: "wf1", limit: 10 })) as {
      runs: unknown[]
    }
    expect(workflows.listWorkflowRuns).toHaveBeenCalledWith({
      workflowId: "wf1",
      limit: 10,
      offset: undefined,
    })
    expect(res.runs).toHaveLength(1)
  })

  it("workflow_cancel_run reports a live abort", async () => {
    const { getDb } = await import("@/lib/db/schema")
    await getDb().workflowRuns.put({
      id: "run1",
      workflowId: "wf1",
      status: "running",
      startedAt: Date.now(),
    } as never)
    const controller = new AbortController()
    registerRun("run1", controller)
    try {
      const res = await dispatchCommand("workflow_cancel_run", { runId: "run1" })
      expect(res).toEqual({ cancelled: true, live: true, mode: "aborted" })
      expect(controller.signal.aborted).toBe(true)
      expect(controller.signal.reason).toMatchObject({ message: "cancelled via Companion API" })
      // Its driver commits `cancelled` once the steps in flight have stopped.
      expect(await getDb().workflowRuns.get("run1")).toMatchObject({
        status: "running",
        cancelRequestedAt: expect.any(Number),
      })
    } finally {
      unregisterRun("run1")
    }
  })

  it.each(["unknown", "terminal"])(
    "workflow_cancel_run leaves the controller untouched when the run is %s",
    async (state) => {
      const { getDb } = await import("@/lib/db/schema")
      const runId = `run-${state}`
      if (state === "terminal") {
        await getDb().workflowRuns.put({
          id: runId,
          workflowId: "wf1",
          status: "succeeded",
          startedAt: Date.now(),
        } as never)
      }
      const controller = new AbortController()
      registerRun(runId, controller)
      try {
        await expect(dispatchCommand("workflow_cancel_run", { runId })).resolves.toEqual({
          cancelled: false,
          live: false,
          mode: "noop",
        })
        expect(controller.signal.aborted).toBe(false)
        expect((await getDb().workflowRuns.get(runId))?.cancelRequestedAt).toBeUndefined()
      } finally {
        unregisterRun(runId)
      }
    }
  )

  it("workflow_cancel_run soft-cancels a non-live run", async () => {
    const { getDb } = await import("@/lib/db/schema")
    await getDb().workflowRuns.put({
      id: "runStale",
      workflowId: "wf1",
      status: "running",
      startedAt: Date.now(),
    } as never)
    const res = (await dispatchCommand("workflow_cancel_run", { runId: "runStale" })) as {
      cancelled: boolean
      live: boolean
    }
    expect(res.live).toBe(false)
    expect(res.cancelled).toBe(true)
    const row = await getDb().workflowRuns.get("runStale")
    expect(row?.status).toBe("cancelled")
  })

  it("workflow_schedule_pause / resume override the published schedule (WF-07)", async () => {
    await dispatchCommand("workflow_schedule_pause", { triggerId: "t1" })
    await dispatchCommand("workflow_schedule_resume", { workflowId: "wf2", triggerId: "t2" })
    expect(workflowSource.pause).toHaveBeenCalledWith("wf1:t1")
    expect(workflowSource.resume).toHaveBeenCalledWith("wf2:t2")
  })

  it("workflow_schedule_pause refuses a draft-only, unknown or ambiguous trigger", async () => {
    workflowSource.pause.mockClear()
    await expect(
      dispatchCommand("workflow_schedule_pause", { triggerId: "draft" })
    ).rejects.toThrow(/no published schedule draft/)
    await expect(dispatchCommand("workflow_schedule_pause", { triggerId: "nope" })).rejects.toThrow(
      /no published schedule nope/
    )
    await expect(dispatchCommand("workflow_schedule_pause", { triggerId: "t2" })).rejects.toThrow(
      /ambiguous; send its workflowId/
    )
    expect(workflowSource.pause).not.toHaveBeenCalled()
  })
})

describe("dispatchCommand: twin source/job control", () => {
  it("twin_delete returns the cascade result", async () => {
    const res = (await dispatchCommand("twin_delete", { id: "twin1" })) as { result: unknown }
    expect(res.result).toEqual({ sources: 2, chunks: 5 })
  })

  it("twin_source_list returns sources", async () => {
    const res = (await dispatchCommand("twin_source_list", { twinId: "twin1" })) as {
      sources: unknown[]
    }
    expect(res.sources).toHaveLength(1)
  })

  it("twin_source_update patches and returns the row", async () => {
    const res = (await dispatchCommand("twin_source_update", {
      id: "src1",
      patch: { label: "x" },
    })) as { source: { id: string; label: string } }
    expect(res.source).toEqual({ id: "src1", label: "x" })
  })

  it("twin_source_delete deletes by id", async () => {
    const res = await dispatchCommand("twin_source_delete", { id: "src1" })
    expect(res).toBeNull()
  })

  it("twin_job_status returns one job by id", async () => {
    const res = (await dispatchCommand("twin_job_status", { jobId: "job1" })) as { job: unknown }
    expect(res.job).toEqual({ id: "job1", status: "running" })
  })

  it("twin_job_status lists active jobs by twin", async () => {
    const res = (await dispatchCommand("twin_job_status", { twinId: "twin1" })) as {
      jobs: unknown[]
    }
    expect(res.jobs).toHaveLength(1)
  })

  it("twin_job_status requires jobId or twinId", async () => {
    await expect(dispatchCommand("twin_job_status", {})).rejects.toThrow(/jobId or twinId/)
  })

  it("twin_job_* actions route to the right op", async () => {
    await dispatchCommand("twin_job_cancel", { jobId: "j", reason: "r" })
    await dispatchCommand("twin_job_pause", { jobId: "j" })
    await dispatchCommand("twin_job_resume", { jobId: "j" })
    await dispatchCommand("twin_job_retry", { jobId: "j" })
    expect(twinJobs.cancelJob).toHaveBeenCalledWith("j", "r")
    expect(twinJobs.pauseJob).toHaveBeenCalledWith("j")
    expect(twinJobs.resumeJob).toHaveBeenCalledWith("j")
    expect(twinJobs.retryDeadLetterJob).toHaveBeenCalledWith("j")
  })
})

describe("dispatchCommand: settings + backup", () => {
  it("conversation_overrides_update upserts the input", async () => {
    const res = (await dispatchCommand("conversation_overrides_update", {
      input: { conversationKey: "c1", pinned: true },
    })) as { override: { id: string } }
    expect(res.override.id).toBe("co1")
  })

  it("conversation_overrides_update refuses a payload carrying neither envelope", async () => {
    // ADR-0131 added the `{ mutation }` envelope beside the legacy `{ input }`
    // one and reworded the refusal to name both. The assertion still pinned the
    // old wording, so the suite was red on a message that had been improved.
    await expect(dispatchCommand("conversation_overrides_update", {})).rejects.toThrow(
      /requires `mutation` or legacy `input`/
    )
  })

  it("backup_export requires owner authority and builds a package with secrets excluded (A1)", async () => {
    await expect(
      dispatchCommand("backup_export", { plaintextConfirmed: true, pairedReader: "member" })
    ).rejects.toThrow(/paired_reader_not_owner/)
    await expect(dispatchCommand("backup_export", { plaintextConfirmed: true })).rejects.toThrow(
      /paired_reader_not_owner/
    )
    expect(buildPkg.buildBackupPackage).not.toHaveBeenCalled()

    const res = (await dispatchCommand("backup_export", {
      pairedReader: "owner",
      plaintextConfirmed: true,
      options: { includeSessions: true },
    })) as {
      package: { schemaVersion: number }
    }
    expect(buildPkg.buildBackupPackage).toHaveBeenCalledWith(
      expect.objectContaining({ includeApiKey: false, includeSessions: true })
    )
    expect(res.package.schemaVersion).toBe(3)
    await expect(dispatchCommand("backup_export", { pairedReader: "owner" })).rejects.toThrow(
      /explicit plaintext confirmation/
    )
  })

  it("backup_import requires owner authority and a package (A1)", async () => {
    await expect(
      dispatchCommand("backup_import", {
        pairedReader: "member",
        package: { schemaVersion: 3 },
      })
    ).rejects.toThrow(/paired_reader_not_owner/)
    await expect(
      dispatchCommand("backup_import", { package: { schemaVersion: 3 } })
    ).rejects.toThrow(/paired_reader_not_owner/)
    expect(applyPkg.applyBackupPackage).not.toHaveBeenCalled()

    const res = (await dispatchCommand("backup_import", {
      pairedReader: "owner",
      package: { schemaVersion: 3 },
      options: { mergeStrategy: "overwrite", retrievalDekPassphrase: "backup-passphrase" },
    })) as { summary: unknown }
    expect(applyPkg.applyBackupPackage).toHaveBeenCalledWith(
      { schemaVersion: 3 },
      expect.objectContaining({
        mergeStrategy: "overwrite",
        includeApiKey: false,
        retrievalDekPassphrase: "backup-passphrase",
      })
    )
    expect(res.summary).toEqual({ applied: true })
    await expect(dispatchCommand("backup_import", { pairedReader: "owner" })).rejects.toThrow(
      /package is required/
    )
  })
})

describe("dispatchCommand: history references", () => {
  it("hands both reference commands their payload untouched", async () => {
    const search = { kind: "message", query: "deploy", projectId: "p1" }
    await expect(dispatchCommand("session_reference_search", search)).resolves.toEqual({
      candidates: [],
    })
    expect(references.sessionReferenceSearch).toHaveBeenCalledWith(search)

    const snapshot = { kind: "result", ids: ["m1:0"], withBody: true }
    await expect(dispatchCommand("session_reference_snapshot", snapshot)).resolves.toEqual({
      records: [],
    })
    expect(references.sessionReferenceSnapshot).toHaveBeenCalledWith(snapshot)

    const historySearch = { query: "invoice", maxResults: 10, pairedReader: "owner" }
    await expect(dispatchCommand("session_history_search", historySearch)).resolves.toEqual({
      results: [],
      moreOlderHistory: false,
      indexIncomplete: false,
    })

    const locate = { sessionId: "s1", messageId: "m1", pairedReader: "owner" }
    await expect(dispatchCommand("session_message_find", locate)).resolves.toEqual({
      found: true,
      revision: 1,
      itemKey: "t1",
    })
  })
})

describe("dispatchCommand: the two Router + Fusion gateway families", () => {
  // The gateway serves the HTTP and round-trips every request here, where
  // Dexie is authoritative. With the surfaces off — the default — neither
  // family loads anything past its gate module.
  it("refuses a Run API command while its surface is off", async () => {
    const outcome = await dispatchCommand("router_fusion_run_create", {
      actor: { keyId: "key-a", keyName: "CI robot", scopes: ["runs:create"] },
      body: {},
    })
    expect(outcome).toMatchObject({
      ok: false,
      error: { status: 403, code: "ROUTER_FUSION_DISABLED" },
    })
  })

  it("bypasses a passthrough command while its surface is off, rather than refusing", async () => {
    // Opposite answer on purpose (D38): a proxy caller never asked for Router +
    // Fusion, so a switched-off ledger must not cost them their request.
    const outcome = await dispatchCommand("router_fusion_passthrough_reserve", {
      requestId: "req-1",
      attempt: 0,
      providerId: "openai",
      modelId: "gpt-5-mini",
    })
    // In the `{ ok, value }` envelope the gateway's brain bridge requires: a
    // bare outcome would be rejected there as an unrecognised shape.
    expect(outcome).toEqual({ ok: true, value: { status: "bypassed", code: "surface_off" } })
  })

  it("still refuses a command in neither family", async () => {
    await expect(dispatchCommand("router_fusion_run_teleport", {})).rejects.toThrow(
      /unknown desktop-write command/i
    )
  })
})

describe("dispatchCommand: files_library_*", () => {
  it("delegates a paired device's Files family wholesale, payload untouched", async () => {
    const files = jest.requireMock("@/lib/files-library/remote/host-dispatch") as Record<
      string,
      jest.Mock
    >
    const { FILES_REMOTE_COMMAND_NAMES } = jest.requireActual(
      "@/lib/files-library/remote/commands"
    ) as typeof import("@/lib/files-library/remote/commands")
    const payload = { callerDeviceId: "dev-1" }
    await expect(dispatchCommand("files_library_folder_list", payload)).resolves.toEqual({
      folders: [],
    })
    expect(files.dispatchFilesHostCommand).toHaveBeenCalledWith(
      "files_library_folder_list",
      payload
    )
    for (const command of FILES_REMOTE_COMMAND_NAMES) {
      await dispatchCommand(command, { callerDeviceId: "dev-1" })
      expect(files.dispatchFilesHostCommand).toHaveBeenLastCalledWith(command, {
        callerDeviceId: "dev-1",
      })
    }
  })
})

describe("dispatchCommand: pet_*", () => {
  it("delegates the remote pet page's family wholesale, payload untouched", async () => {
    const pet = jest.requireMock("@/lib/pet/remote/host-dispatch") as Record<string, jest.Mock>
    const payload = {
      action: "start",
      durationMs: 3_600_000,
      idempotencyKey: "k",
      callerDeviceId: "phone",
    }
    await expect(dispatchCommand("pet_dnd_set", payload)).resolves.toEqual({
      ok: true,
      dndUntil: 1_700_000_000_000,
    })
    expect(pet.dispatchPetHostCommand).toHaveBeenCalledWith("pet_dnd_set", payload)
    await dispatchCommand("pet_get", { callerDeviceId: "phone" })
    expect(pet.dispatchPetHostCommand).toHaveBeenLastCalledWith("pet_get", {
      callerDeviceId: "phone",
    })
  })

  it("no longer routes the retired nurture commands to the pet", async () => {
    const pet = jest.requireMock("@/lib/pet/remote/host-dispatch") as Record<string, jest.Mock>
    for (const command of ["pet_act", "pet_chat_send", "pet_item_purchase"]) {
      await expect(dispatchCommand(command, { callerDeviceId: "phone" })).rejects.toThrow()
    }
    expect(pet.dispatchPetHostCommand).not.toHaveBeenCalled()
  })

  it("leaves the overlay window's pet_window_* commands to their own arms", async () => {
    const pet = jest.requireMock("@/lib/pet/remote/host-dispatch") as Record<string, jest.Mock>
    await expect(dispatchCommand("pet_window_get_position", {})).rejects.toThrow()
    expect(pet.dispatchPetHostCommand).not.toHaveBeenCalled()
  })
})

describe("local inference engines on this Host", () => {
  it("hands a client's engine reads and changes to the Host's own engine service", async () => {
    const engine = jest.requireMock("@/lib/ai/local-engine/host-rpc") as Record<string, jest.Mock>
    const read = { op: "status", providerId: "ollama", baseUrl: "http://localhost:11434" }
    await expect(dispatchCommand("provider_local_engine_read", read)).resolves.toEqual({
      ok: true,
      value: { connected: true },
    })
    expect(engine.handleLocalEngineRead).toHaveBeenCalledWith(read)
    const change = { op: "pull", providerId: "ollama", model: "llama3" }
    await expect(dispatchCommand("provider_local_engine_mutate", change)).resolves.toEqual({
      ok: true,
      value: { supported: true },
    })
    expect(engine.handleLocalEngineMutate).toHaveBeenCalledWith(change)
  })
})
