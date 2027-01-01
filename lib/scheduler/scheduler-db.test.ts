/** @jest-environment jsdom */
/**
 * Scheduler Database Tests
 */

// Mock IndexedDB for tests
import "fake-indexeddb/auto"
import Dexie, { RangeSet } from "dexie"
import { DEFAULT_WORKFLOW_SETTINGS } from "@cognia/plugin-contract/types/workflow/visual"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import {
  createWorkflowVersion,
  workflowDeploymentId,
} from "@/lib/workflow/versioning/version-snapshot"
import { taskImportIssues } from "./task-import"
import {
  AccountContentCipher,
  activateAccountContentCipher,
  __resetAccountContentCipherForTesting,
} from "@/lib/accounts/content-cipher"
import { createEncryptedContentMiddleware } from "@/lib/db/encrypted-content-middleware"
import {
  CURRENT_SCHEMA,
  CURRENT_SCHEMA_VERSION,
  activateAccountDatabase,
  activeDatabaseName,
  clearAccountDatabaseSelection,
  getDb,
} from "@/lib/db/schema"
import {
  SCHEDULER_SNAPSHOT_EXCLUDED_TABLES,
  beginSchedulerAdmission,
  finishSchedulerAdmission,
  SchedulerDatabaseMovedError,
  schedulerDb,
} from "./scheduler-db"
import type { DBScheduledTask, DBTaskExecution } from "@/lib/db/scheduled-task-types"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"

describe("SchedulerDatabase", () => {
  beforeEach(async () => {
    await schedulerDb.clearAll()
  })

  const createMockTask = (overrides: Partial<ScheduledTask> = {}): ScheduledTask => ({
    id: `task-${Date.now()}`,
    name: "Test Task",
    description: "A test task",
    type: "workflow",
    trigger: {
      type: "cron",
      cronExpression: "0 9 * * *",
      timezone: "UTC",
    },
    payload: { workflowId: "test-workflow" },
    config: {
      timeout: 300000,
      maxRetries: 3,
      retryDelay: 5000,
      runMissedOnStartup: false,
      maxMissedRuns: 1,
      allowConcurrent: false,
    },
    notification: {
      onStart: false,
      onComplete: true,
      onError: true,
      onProgress: false,
      channels: ["toast"],
    },
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  })

  const createMockExecution = (
    taskId: string,
    overrides: Partial<TaskExecution> = {}
  ): TaskExecution => ({
    id: `exec-${Date.now()}`,
    taskId,
    taskName: "Test Task",
    taskType: "workflow",
    status: "completed",
    retryAttempt: 0,
    duration: 1000,
    startedAt: new Date(),
    completedAt: new Date(),
    logs: [],
    ...overrides,
  })

  it("gives the last place a source has to one of two creates at once", async () => {
    const mine = (id: string) =>
      createMockTask({ id, createdBy: { kind: "agent", sessionId: "s" } })
    const quota = { source: "agent" as const, limit: 1 }
    const create = (id: string) => schedulerDb.createTask(mine(id), undefined, "generated", quota)
    const outcomes = await Promise.allSettled([create("q1"), create("q2")])
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"])
    expect(outcomes.find((outcome) => outcome.status === "rejected")).toMatchObject({
      reason: { code: "TASK_QUOTA_REACHED", details: { source: "agent", owned: 1, limit: 1 } },
    })
    // The person's own tasks take none of the agent's places.
    await schedulerDb.createTask(createMockTask({ id: "q3" }))
    await expect(create("q4")).rejects.toMatchObject({ code: "TASK_QUOTA_REACHED" })
  })

  it("T100 refuses late attempts even after same-millisecond manual ID reuse", async () => {
    const at = new Date("2030-01-02T00:00:00.000Z")
    const task = createMockTask({ id: "reused-1" })
    const run: TaskExecution = {
      id: "manual-1",
      taskId: task.id,
      taskType: task.type,
      taskName: "task",
      startedAt: at,
      status: "completed",
      retryAttempt: 0,
      runRevision: "one",
      logs: [],
    }
    await schedulerDb.createTask(task)
    await schedulerDb.createExecution(run)
    expect(
      await schedulerDb.updateExecution({ ...run, runRevision: "another", status: "failed" })
    ).toBe(false)
    expect(await schedulerDb.getExecution(run.id)).toMatchObject({
      runRevision: "one",
      status: "completed",
    })
  })

  it("T005 reads the task and its history in one read-only snapshot", async () => {
    const task = createMockTask({ id: "read-owner" })
    await schedulerDb.createTask(task)
    await schedulerDb.createExecution(createMockExecution(task.id))
    const home = schedulerDb.pinned()
    const [owner, history] = await home.readTaskHistory(async () => {
      expect(Dexie.currentTransaction?.mode).toBe("readonly")
      expect(Dexie.currentTransaction?.storeNames.sort()).toEqual([
        "scheduledTaskRuns",
        "scheduledTasks",
      ])
      return Promise.all([home.getTask(task.id), home.getTaskExecutions(task.id)])
    })
    expect(owner?.id).toBe(task.id)
    expect(history).toHaveLength(1)
  })

  it("T005 reuses the caller's read snapshot for nested lookups", async () => {
    const home = schedulerDb.pinned()
    const db = getDb()
    await db.transaction(
      "r",
      [db.scheduledTasks, db.scheduledTaskRuns, db.outboundQueue],
      async () => {
        const snapshot = Dexie.currentTransaction
        expect(snapshot).not.toBeNull()
        await home.readTaskHistory(async () => {
          expect(Dexie.currentTransaction === snapshot).toBe(true)
        })
      }
    )
  })

  it("T005 keeps an ownership lookup and a nested history read on the same transaction", async () => {
    const task = createMockTask({ id: "nested-history" })
    await schedulerDb.createTask(task)
    await schedulerDb.createExecution(createMockExecution(task.id))
    const home = schedulerDb.pinned()
    const owned = async () => {
      const owner = await home.getTask(task.id)
      return owner?.id
    }
    const latest = async () => {
      if (!(await owned())) return null
      return (await home.getTaskExecutions(task.id, 1))[0]
    }
    await expect(home.readTaskHistory(() => latest())).resolves.toMatchObject({ taskId: task.id })
  })

  it.each(["queued", "recovery", "skipped"] as const)(
    "T045 T108 a stale start cannot consume the newer retry during %s",
    async (phase) => {
      const task = createMockTask({ id: "retry-current" })
      const retry = {
        kind: "retry" as const,
        executionId: "same",
        failedExecutionId: "failed",
        runRevision: "new",
        attempt: 1,
        availableAt: new Date(),
      }
      await schedulerDb.createTask(task)
      await schedulerDb.addPendingStart(task.id, retry)
      const current = await schedulerDb.getExecution(retry.executionId)
      expect(current).toMatchObject({ status: "pending", runRevision: "new" })
      if (phase === "recovery") await getDb().scheduledTaskRuns.delete(retry.executionId)
      const stale = { ...current!, runRevision: "previous" }
      const write =
        phase === "skipped"
          ? schedulerDb.createExecution({ ...stale, status: "skipped" })
          : schedulerDb.createExecution(
              { ...stale, status: "running" },
              {
                preDispatch: true,
                admission: { id: "old-worker", task, limit: 1, requiresPending: true },
              }
            )
      await expect(write).rejects.toMatchObject({ name: "SchedulerStartWithdrawn" })
      const [{ pending }] = await schedulerDb.listTasksWithPendingStarts(task.id)
      expect(pending).toMatchObject([
        { executionId: retry.executionId, runRevision: retry.runRevision },
      ])
      if (phase === "recovery") expect(await schedulerDb.getExecution(retry.executionId)).toBeNull()
      else expect(await schedulerDb.getExecution(retry.executionId)).toEqual(current)
    }
  )

  it("T045 T108 keeps a queued start when a previous incarnation buffers the same ID", async () => {
    const task = createMockTask({ id: "same-queued" })
    await schedulerDb.createTask(task)
    const run = createMockExecution(task.id, {
      status: "pending",
      runRevision: "current",
      triggerSource: "run-now",
      completedAt: undefined,
    })
    const queued = {
      kind: "queued" as const,
      triggerSource: "run-now" as const,
      executionId: run.id,
      runRevision: "current",
      queuedAt: new Date(),
      expiresAt: new Date(Date.now() + 60000),
    }
    await expect(schedulerDb.recordBufferedStart(run, queued, task)).resolves.toEqual([])
    await expect(
      schedulerDb.recordBufferedStart(
        { ...run, runRevision: "old" },
        { ...queued, runRevision: "old" },
        task
      )
    ).resolves.toBeNull()
    await getDb().scheduledTaskRuns.delete(run.id)
    await expect(
      schedulerDb.recordBufferedStart(
        { ...run, runRevision: "old" },
        { ...queued, runRevision: "old" },
        task
      )
    ).resolves.toBeNull()
    const [{ pending }] = await schedulerDb.listTasksWithPendingStarts(task.id)
    expect(pending).toMatchObject([{ executionId: run.id, runRevision: "current" }])
  })

  it("T045 T108 a stale cancellation cannot withdraw a replacement retry with the same id", async () => {
    const task = createMockTask({ id: "retry-target" })
    const retry = {
      kind: "retry" as const,
      executionId: "same",
      failedExecutionId: "first",
      runRevision: "replacement",
      attempt: 1,
      availableAt: new Date(Date.now() + 60_000),
    }
    await schedulerDb.createTask(task)
    await schedulerDb.addPendingStart(task.id, retry)
    for (const revision of ["old", null]) {
      await expect(
        schedulerDb.cancelPendingRetry(task.id, retry.executionId, "user-cancelled", revision)
      ).resolves.toBeNull()
    }
    expect(await schedulerDb.getExecution(retry.executionId)).toMatchObject({
      status: "pending",
      runRevision: retry.runRevision,
    })
    await getDb().scheduledTaskRuns.delete(retry.executionId)
    await expect(
      schedulerDb.cancelPendingRetry(task.id, retry.executionId, "user-cancelled", "old")
    ).resolves.toBeNull()
    await expect(
      schedulerDb.cancelPendingRetry(
        task.id,
        retry.executionId,
        "user-cancelled",
        retry.runRevision
      )
    ).resolves.toMatchObject({ status: "cancelled", runRevision: retry.runRevision })
  })

  it("T034 rejects replace when a reserved task has no execution row yet", async () => {
    const now = new Date()
    const task = createMockTask({ id: "reserved-without-row", nextRunAt: now })
    await schedulerDb.createTask(task)
    const claim = await schedulerDb.claimTaskSlot(task.id, now, undefined, {
      executionId: "reserved",
      runRevision: "current",
      triggerSource: "schedule",
    })
    expect(claim).not.toBeNull()
    const versions = [
      {
        id: task.id,
        updatedAt: claim!.updatedAt.toISOString(),
        createdAt: claim!.createdAt.toISOString(),
      },
    ]
    await expect(
      schedulerDb.commitTaskImport(
        { tasks: [createMockTask({ id: "another" })], needsAlarm: new Set() },
        "replace",
        versions
      )
    ).rejects.toThrow("Wait for active and queued tasks")
    const [{ pending }] = await schedulerDb.listTasksWithPendingStarts(task.id)
    expect(pending).toMatchObject([{ executionId: "reserved", runRevision: "current" }])
    expect(await schedulerDb.getTask("another")).toBeNull()
  })

  it("T034 rechecks the set reviewed for a workflow merge before taking an id that was skipped", async () => {
    const task = createMockTask({ id: "skip-at-review" })
    const expected = [{ id: task.id, updatedAt: task.updatedAt.toISOString() }]
    await expect(
      schedulerDb.commitTaskImport({ tasks: [task], needsAlarm: new Set() }, "merge", expected)
    ).rejects.toThrow("Tasks changed since preview")
    expect(await schedulerDb.getTask(task.id)).toBeNull()
  })

  describe("T001 local import references", () => {
    const row = (type: ScheduledTask["type"], payload: Record<string, unknown>, id = "incoming") =>
      createMockTask({ type, payload, id, name: id })
    const replace = (...tasks: ScheduledTask[]) =>
      schedulerDb.commitTaskImport({ tasks, needsAlarm: new Set() }, "replace")

    beforeEach(async () => {
      await schedulerDb.createTask(createMockTask({ id: "kept" }))
    })

    afterEach(async () => {
      for (const name of [
        "sessions",
        "characters",
        "teams",
        "agentTeams",
        "agentPlans",
        "issues",
        "twins",
        "twinSources",
        "botInstallations",
        "botDefinitions",
        "skills",
        "projects",
        "adapterInstances",
      ]) {
        await getDb().table(name).clear()
      }
    })

    it.each<[ScheduledTask["type"], Record<string, unknown>]>([
      ["agent", { characterId: "absent" }],
      ["chat", { sessionId: "absent" }],
      ["agent", { sessionId: "absent", characterId: "available" }],
      ["goal", { sessionId: "absent" }],
      ["goal", { characterId: "absent" }],
      ["skill", { sessionId: "absent", skillId: "available" }],
      ["skill", { skillId: "absent" }],
      ["chat", { teamId: "absent" }],
      ["agent-team", { teamId: "absent" }],
      ["plan", { planId: "absent" }],
      ["issue-wakeup", { issueId: "absent" }],
      ["twin", { twinId: "absent" }],
      ["bot", { installationId: "absent", triggerId: "daily" }],
      ["connection:scheduled:digest", { adapterId: "available", characterId: "absent" }],
    ])("refuses a dangling %s target %j before deletion", async (type, payload) => {
      await getDb().table("characters").put({ id: "available" })
      await getDb().table("skills").put({ id: "available" })
      await getDb().table("adapterInstances").put({ id: "available" })
      await expect(replace(row(type, payload))).rejects.toThrow("Invalid task reference")
      expect((await schedulerDb.getAllTasks()).map((task) => task.id)).toEqual(["kept"])
    })

    it("applies the session agent to an appended turn unless the agent is explicit", async () => {
      await getDb().table("sessions").put({ id: "thread", characterId: "removed" })
      await getDb().table("characters").put({ id: "selected" })
      const payload = { sessionId: "thread", characterId: "selected", teamId: "unused" }
      await expect(replace(row("chat", payload))).rejects.toThrow("Invalid task reference")
      await expect(replace(row("agent", payload))).resolves.toMatchObject({ removed: ["kept"] })
    })

    it("checks the stored SSH binding even when the imported session payload omits it", async () => {
      await getDb()
        .table("sessions")
        .put({
          id: "ssh",
          executionContext: {
            workspaceBinding: { kind: "ssh", profileId: "host", remoteRoot: "/work" },
          },
        })
      await expect(replace(row("chat", { sessionId: "ssh" }))).rejects.toMatchObject({
        code: "SSH_WORKSPACE_UNSCHEDULABLE",
      })
      expect(await schedulerDb.getTask("kept")).not.toBeNull()
    })

    it("never resolves a session's character in a newly selected account", async () => {
      await getDb().table("sessions").put({ id: "home", characterId: "member" })
      await getDb().table("characters").put({ id: "member" })
      const sessions = getDb().sessions
      const read = sessions.bulkGet.bind(sessions)
      const switchAccounts = jest.spyOn(sessions, "bulkGet").mockImplementationOnce((ids) =>
        read(ids).then((rows) => {
          activateAccountDatabase("scheduler-import-character")
          return rows
        })
      )
      try {
        const [outcome] = await Promise.allSettled([replace(row("chat", { sessionId: "home" }))])
        expect(switchAccounts).toHaveBeenCalledTimes(1)
        expect(await Dexie.exists(activeDatabaseName())).toBe(false)
        expect(outcome).toMatchObject({
          status: "rejected",
          reason: expect.any(SchedulerDatabaseMovedError),
        })
      } finally {
        switchAccounts.mockRestore()
        clearAccountDatabaseSelection()
      }
      expect(await schedulerDb.getTask("kept")).not.toBeNull()
    })

    it("does not require an unavailable session for a skipped merge row", async () => {
      const tasks = [
        row("chat", { sessionId: "absent" }, "kept"),
        row("chat", { prompt: "Create a new conversation" }, "new"),
      ]
      const result = await schedulerDb.commitTaskImport({ tasks, needsAlarm: new Set() }, "merge")
      expect(result.inserted.map((task) => task.id)).toEqual(["new"])
      expect(await schedulerDb.getTask("kept")).toMatchObject({ type: "workflow" })
    })

    it("accepts a declared participant for an existing session but refuses a stale cached row", async () => {
      const registry = await import("@/lib/plugin/vscode-shim/chat-participant-registry")
      const characterId = "vscode-chat:ext:helper"
      const declarations = jest.fn(async () => [{ pluginId: "ext", id: "helper", name: "Helper" }])
      registry.configureChatRegistry({ declarations })
      try {
        await getDb().table("sessions").put({ id: "participant", characterId })
        await getDb().table("characters").put({ id: characterId })
        const task = row("chat", { sessionId: "participant" })
        await expect(replace(task)).resolves.toMatchObject({ removed: ["kept"] })
        declarations.mockResolvedValue([])
        await expect(replace(task)).rejects.toThrow("Invalid task reference")
        expect(declarations).toHaveBeenCalledTimes(2)
      } finally {
        registry.__resetChatRegistryForTesting()
      }
    })

    it("accepts plugin character packs, skills and bot definitions without local copies", async () => {
      const packs = await import("@/lib/plugin/registries/character-pack-registry")
      const skills = await import("@/lib/plugin/registries/skill-registry")
      const bots = await import("@/lib/plugin/registries/bot-registry")
      const pluginId = "scheduler-test"
      const id = "scheduler-test:digest"
      try {
        packs.registerCharacterPack(
          "work",
          {
            id: "work",
            name: "Work",
            version: "1.0.0",
            characters: [
              { localId: "lead", name: "Lead", systemPrompt: "Act as lead", avatarColor: "blue" },
            ],
          },
          { pluginId }
        )
        skills.registerSkill(
          "write",
          {
            id: "write",
            name: "Write",
            description: "Write a summary",
            source: { kind: "inline", markdown: "Summarize" },
          },
          { pluginId }
        )
        bots.registerBot(
          "digest",
          {
            id,
            definition: {
              id: "digest",
              name: "Digest",
              version: "1.0.0",
              executor: "agent-turn",
              prompt: "Digest",
              triggers: [{ id: "daily", kind: "schedule", cron: "0 9 * * *" }],
            },
          },
          { pluginId }
        )
        await getDb()
          .table("botInstallations")
          .put({ id: "installed", definitionSource: "plugin", definitionId: id })
        const result = await replace(
          row("agent", { characterId: "cognia-pack:scheduler-test:work:lead" }, "agent"),
          row("skill", { skillId: "write" }, "skill"),
          row("bot", { installationId: "installed", triggerId: "daily" }, "bot")
        )
        expect(result.inserted.map((task) => task.id)).toEqual(["agent", "skill", "bot"])
      } finally {
        packs.unregisterCharacterPacksByPlugin(pluginId)
        skills.unregisterSkillsByPlugin(pluginId)
        bots.unregisterBotsByPlugin(pluginId)
      }
    })

    it("uses the explicit or session workspace for skill availability", async () => {
      await getDb()
        .table("projects")
        .put({ id: "allowed", capabilityOverlay: { skill: { custom: true } } })
      await getDb().table("sessions").put({ id: "thread", projectId: "allowed" })
      await getDb().table("skills").put({ id: "custom", status: "disabled" })
      const payload = { skillId: "custom", sessionId: "thread" }
      await expect(
        replace(row("skill", { ...payload, executionContext: { projectId: "missing" } }))
      ).rejects.toThrow("A referenced workspace no longer exists")
      await expect(replace(row("skill", { skillId: "custom" }))).rejects.toThrow(
        "Invalid task reference"
      )
      await expect(replace(row("skill", payload))).resolves.toMatchObject({ removed: ["kept"] })
    })

    it("requires an ingest source to belong to the named twin", async () => {
      await getDb().table("twins").put({ id: "owner" })
      await getDb().table("twinSources").put({ id: "source", twinId: "other" })
      const payload = { kind: "ingest", twinId: "owner", sourceIds: ["source"] }
      await expect(replace(row("twin", payload))).rejects.toThrow("Invalid task reference")
      await getDb().twinSources.update("source", { twinId: "owner" })
      await expect(replace(row("twin", payload))).resolves.toMatchObject({ removed: ["kept"] })
    })

    it("requires a bot's installed definition to own a timed trigger", async () => {
      await getDb()
        .table("botInstallations")
        .put({ id: "bot", definitionSource: "local", definitionId: "def" })
      await getDb()
        .table("botDefinitions")
        .put({
          id: "def",
          triggers: [
            { id: "manual", kind: "manual" },
            { id: "daily", kind: "schedule", cron: "0 9 * * *" },
          ],
        })
      const task = (triggerId: string) => row("bot", { installationId: "bot", triggerId })
      await expect(replace(task("manual"))).rejects.toThrow("Invalid task reference")
      await expect(replace(task("daily"))).resolves.toMatchObject({ removed: ["kept"] })
    })

    it("checks adapter existence only on the host that owns adapter rows", async () => {
      const previous = Object.getOwnPropertyDescriptor(window, "Capacitor")
      try {
        const outbound = row("connection:outbound:send", { adapterId: "remote" })
        await expect(replace(outbound)).rejects.toThrow("Invalid task reference")
        Object.defineProperty(window, "Capacitor", {
          configurable: true,
          value: { isNativePlatform: () => true },
        })
        await expect(replace(outbound)).resolves.toMatchObject({ removed: ["kept"] })
      } finally {
        if (previous) Object.defineProperty(window, "Capacitor", previous)
        else Reflect.deleteProperty(window, "Capacitor")
      }
    })

    it("batches shared sessions and characters and distinguishes team collections", async () => {
      const db = getDb()
      await db.table("sessions").put({ id: "thread", characterId: "member" })
      await db.table("characters").put({ id: "member" })
      await db.table("teams").put({ id: "chat-team" })
      await db.table("agentTeams").put({ id: "squad" })
      await db.table("agentPlans").put({ id: "plan" })
      await db.table("issues").put({ id: "issue" })
      await expect(replace(row("agent-team", { teamId: "chat-team" }))).rejects.toThrow(
        "Invalid task reference"
      )
      const sessions = jest.spyOn(db.sessions, "bulkGet")
      const characters = jest.spyOn(db.characters, "bulkGet")
      try {
        const tasks = [
          ...Array.from({ length: 20 }, (_, i) =>
            row("chat", { sessionId: "thread" }, `chat-${i}`)
          ),
          row("agent", { characterId: "member" }, "agent"),
          row("chat", { teamId: "chat-team" }, "team"),
          row("agent-team", { teamId: "squad" }, "squad"),
          row("plan", { planId: "plan" }, "plan"),
          row("issue-wakeup", { issueId: "issue" }, "issue"),
        ]
        await expect(replace(...tasks)).resolves.toMatchObject({ removed: ["kept"] })
        expect(sessions).toHaveBeenCalledTimes(1)
        expect(sessions).toHaveBeenCalledWith(["thread"])
        expect(characters).toHaveBeenCalledTimes(1)
        expect(characters).toHaveBeenCalledWith(["member"])
      } finally {
        sessions.mockRestore()
        characters.mockRestore()
      }
    })
  })

  describe("T001 workflow import", () => {
    const workflowId = "imported-workflow"
    const accountId = getActiveAccountId()
    const publish = async (
      environment = "production",
      {
        id: targetId = workflowId,
        calls = [],
        inputSchema,
      }: {
        id?: string
        calls?: string[]
        inputSchema?: Record<string, unknown>
      } = {}
    ) => {
      const version = createWorkflowVersion({
        accountId,
        workflow: {
          id: targetId,
          name: "Published",
          schemaVersion: 2,
          settings: DEFAULT_WORKFLOW_SETTINGS,
          createdAt: 1,
          updatedAt: 1,
          nodes: [
            {
              id: "daily",
              type: "trigger.cron",
              typeVersion: 1,
              position: { x: 0, y: 0 },
              data: { label: "Daily", params: { cron: "0 9 * * *" } },
            },
            ...calls.map((child, index) => ({
              id: `call-${index}`,
              type: "flow.subworkflow" as const,
              typeVersion: 1,
              position: { x: 1, y: index },
              data: { label: child, params: { workflowId: child } },
            })),
          ],
          edges: [],
        },
        workflowInterface: { inputSchema },
        sequence: 1,
        createdAt: 1,
      })
      const id = workflowDeploymentId(accountId, targetId, environment)
      await getDb().workflowVersions.add(version)
      await getDb().workflowDeployments.add({
        id,
        accountId,
        workflowId: targetId,
        environment,
        versionId: version.id,
        revision: 1,
        status: "active",
        createdAt: 1,
        updatedAt: 1,
      })
      return { id, version }
    }

    afterEach(async () => {
      clearAccountDatabaseSelection()
      await getDb().workflowDeployments.clear()
      await getDb().workflowVersions.clear()
    })

    const topicSchema = {
      type: "object",
      properties: { topic: { type: "string" } },
      required: ["topic"],
    }

    it.each(["missing input", "missing child", "indirect cycle"])(
      "refuses a deployed workflow with %s before replacing history",
      async (reason) => {
        await schedulerDb.createTask(createMockTask({ id: "kept" }))
        await schedulerDb.createExecution(createMockExecution("kept"))
        const before = await getDb().scheduledTasks.toArray()
        const history = await getDb().scheduledTaskRuns.toArray()
        await publish("staging", {
          inputSchema: topicSchema,
          calls: reason === "missing input" ? [] : ["child"],
        })
        if (reason === "missing child") await publish("production", { id: "child" })
        if (reason === "indirect cycle")
          await publish("staging", { id: "child", calls: [workflowId] })
        const payload = { workflowId, environment: "staging", inputs: { topic: "OK" } }
        const tasks = [
          createMockTask({ id: "first", payload }),
          createMockTask({
            id: "second",
            payload: reason === "missing input" ? { ...payload, inputs: {} } : payload,
          }),
        ]
        const [outcome] = await Promise.allSettled([
          schedulerDb.commitTaskImport({ tasks, needsAlarm: new Set() }, "replace"),
        ])
        expect(await getDb().scheduledTasks.toArray()).toEqual(before)
        expect(await getDb().scheduledTaskRuns.toArray()).toEqual(history)
        expect(outcome.status).toBe("rejected")
        if (outcome.status === "rejected")
          expect(taskImportIssues(outcome.reason)).toEqual([
            expect.objectContaining({ code: "reference" }),
          ])
      }
    )

    it("resolves a shared published child once for multiple scheduled roots and input shapes", async () => {
      await publish("staging", { calls: ["child", "child"], inputSchema: topicSchema })
      await publish("staging", { id: "other", calls: ["child"] })
      await publish("staging", { id: "child" })
      const payload = { workflowId, environment: "staging", inputs: { topic: "OK" } }
      const tasks = [
        createMockTask({ id: "first", payload }),
        createMockTask({
          id: "second",
          payload: { ...payload, inputs: { input: payload.inputs } },
        }),
        createMockTask({ id: "third", payload: { ...payload, workflowId: "other" } }),
      ]
      const read = jest.spyOn(getDb().workflowVersions, "get")
      try {
        const result = await schedulerDb.commitTaskImport(
          { tasks, needsAlarm: new Set() },
          "replace"
        )
        expect(result.inserted).toHaveLength(3)
        expect(read).toHaveBeenCalledTimes(3)
        expect(await getDb().workflowRuns.count()).toBe(0)
      } finally {
        read.mockRestore()
      }
    })

    it.each(["replace", "merge"] as const)(
      "rejects %s with a missing deployment without changing schedules or history",
      async (mode) => {
        const kept = createMockTask({ id: "kept" })
        await schedulerDb.createTask(kept)
        await schedulerDb.createExecution(createMockExecution(kept.id))
        const before = await getDb().scheduledTasks.toArray()
        const history = await getDb().scheduledTaskRuns.toArray()
        const tasks = [
          createMockTask({ id: "other", type: "backup", payload: {} }),
          createMockTask({ id: "absent", name: "Unavailable", payload: { workflowId } }),
        ]
        const [outcome] = await Promise.allSettled([
          schedulerDb.commitTaskImport({ tasks, needsAlarm: new Set() }, mode),
        ])
        expect(await getDb().scheduledTasks.toArray()).toEqual(before)
        expect(await getDb().scheduledTaskRuns.toArray()).toEqual(history)
        expect(outcome.status).toBe("rejected")
        if (outcome.status === "rejected") {
          expect(taskImportIssues(outcome.reason)).toEqual([
            { code: "reference", name: "Unavailable" },
          ])
        }
      }
    )

    it.each(["disabled", "environment", "trigger", "version", "account"])(
      "rejects an invalid deployment (%s)",
      async (mismatch) => {
        const { id, version } = await publish()
        const payload = {
          workflowId,
          environment: mismatch === "environment" ? "staging" : undefined,
          triggerId: mismatch === "trigger" ? "deleted" : undefined,
        }
        if (mismatch === "disabled")
          await getDb().workflowDeployments.update(id, { status: "disabled" })
        if (mismatch === "version") await getDb().workflowVersions.delete(version.id)
        if (mismatch === "account")
          await getDb().workflowDeployments.update(id, { accountId: "another" })
        const task = createMockTask({ id: "invalid", payload })
        await expect(
          schedulerDb.commitTaskImport({ tasks: [task], needsAlarm: new Set() }, "replace")
        ).rejects.toThrow("Invalid task reference")
        expect(await schedulerDb.getTask(task.id)).toBeNull()
      }
    )

    it("aborts a replacement if the account changes while resolving the published version", async () => {
      const { version } = await publish()
      await schedulerDb.createTask(createMockTask({ id: "kept" }))
      const versions = getDb().workflowVersions
      const read = versions.get.bind(versions)
      const switched = jest.spyOn(versions, "get").mockImplementationOnce(() =>
        read(version.id, (row) => {
          activateAccountDatabase("scheduler-import-switch")
          return row
        })
      )
      try {
        const tasks = [createMockTask({ id: "new", payload: { workflowId } })]
        await expect(
          schedulerDb.pinned().commitTaskImport({ tasks, needsAlarm: new Set() }, "replace")
        ).rejects.toBeInstanceOf(SchedulerDatabaseMovedError)
        expect(switched).toHaveBeenCalledTimes(1)
        expect(await Dexie.exists(activeDatabaseName())).toBe(false)
      } finally {
        switched.mockRestore()
        clearAccountDatabaseSelection()
      }
      expect((await schedulerDb.getAllTasks()).map((task) => task.id)).toEqual(["kept"])
    })

    it("checks each trigger against the same published version", async () => {
      await publish()
      const tasks = [
        createMockTask({ id: "valid", payload: { workflowId, triggerId: "daily" } }),
        createMockTask({ id: "invalid", payload: { workflowId, triggerId: "missing" } }),
      ]
      await expect(
        schedulerDb.commitTaskImport({ tasks, needsAlarm: new Set() }, "merge")
      ).rejects.toThrow("Invalid task reference")
      expect(await schedulerDb.getAllTasks()).toEqual([])
    })

    it("checks each inserted binding but reads a shared deployment once and skips retained IDs", async () => {
      const { version } = await publish("staging")
      const kept = createMockTask({ id: "kept", payload: { workflowId: "missing" } })
      await schedulerDb.createTask(kept)
      const payload = { workflowId: ` ${workflowId} `, environment: " staging " }
      const a = createMockTask({ id: "first", payload })
      const b = createMockTask({
        id: "second",
        payload: { ...payload, triggerId: " daily " },
        onSuccessTaskIds: [a.id],
      })
      const read = jest.spyOn(getDb().workflowVersions, "get")
      try {
        const result = await schedulerDb.commitTaskImport(
          { tasks: [kept, a, b], needsAlarm: new Set() },
          "merge"
        )
        expect(result.inserted.map((task) => task.id)).toEqual([a.id, b.id])
        expect(read).toHaveBeenCalledTimes(1)
        expect(read).toHaveBeenCalledWith(version.id)
      } finally {
        read.mockRestore()
      }
    })
  })

  it("T108 selects replacement targets from the same definition as the overlap decision", async () => {
    const task = createMockTask({ id: "replace", definitionRevision: "old" })
    await schedulerDb.createTask(task)
    const execution = createMockExecution(task.id, { status: "running" })
    await schedulerDb.createExecution(execution)
    await getDb().scheduledTaskRuns.update(execution.id, { admissionId: "accepted" })
    expect(await schedulerDb.getReplacementTargets(task, 60000)).toEqual({
      status: task.status,
      runCount: task.runCount,
      pendingCharges: 0,
      otherOccupied: 0,
      targets: new Map([[execution.id, "accepted"]]),
    })
    await schedulerDb.mutateTask(task.id, () => ({ payload: { changed: true } }))
    expect(await schedulerDb.getReplacementTargets(task, 60000)).toBeNull()
  })

  it("T005 T129 counts pending charges exactly once and retains a slot while its allowance is in use", async () => {
    const slot = new Date()
    const task = createMockTask({
      trigger: { type: "once", runAt: slot },
      nextRunAt: slot,
      config: { ...createMockTask().config, maxRuns: 1, overlapPolicy: "cancel-previous" },
    })
    await schedulerDb.createTask(task)
    const start = createMockExecution(task.id, {
      id: "first",
      status: "running",
      triggerSource: "remote",
      completedAt: undefined,
    })
    const admission = { task, id: "first-admission", limit: 2 }
    await schedulerDb.createExecution(start, { preDispatch: true, admission })
    expect(await schedulerDb.getReplacementTargets(task, 60000)).toMatchObject({
      runCount: 0,
      pendingCharges: 1,
    })
    expect(await schedulerDb.markExecutionDispatched(start, admission)).toBe("reserved")
    expect(await schedulerDb.getReplacementTargets(task, 60000)).toMatchObject({
      runCount: 1,
      pendingCharges: 0,
    })
    const receipt = createMockExecution(task.id, { id: "old-sweep", status: "skipped" })
    expect(
      await schedulerDb.advanceTaskSchedule(
        task.id,
        slot,
        undefined,
        "once-expired",
        "expired",
        task,
        {
          receipt,
          isCurrent: () => true,
        }
      )
    ).toBeNull()
    expect(await schedulerDb.getExecution(receipt.id)).toBeNull()
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ status: "active", nextRunAt: slot })
  })

  it("T079/T080 compares the selected slot and OS token before dispatching a removal", async () => {
    const at = new Date("2030-02-03T00:00:00.000Z")
    const promotion = { token: "bound", systemTaskId: "timer", promotedAt: new Date() }
    const task = createMockTask({ id: "mounted", nextRunAt: at, promotion })
    await schedulerDb.createTask(task)
    const check = (expectedTask: ScheduledTask) => schedulerDb.canRemoveTaskMirror(expectedTask)
    expect(await check(task)).toBe(true)
    expect(await check({ ...task, nextRunAt: new Date(at.getTime() + 1) })).toBe(false)
    expect(await check({ ...task, promotion: { ...promotion, token: "stale" } })).toBe(false)
    expect(await check({ ...task, promotion: { ...promotion, systemTaskId: "old" } })).toBe(false)
    expect(
      await check({ ...task, promotion: { ...promotion, registrationIdentity: "another" } })
    ).toBe(false)
  })

  it("T010 reads surviving definitions in one batch without confusing old rows with deleted ones", async () => {
    const tasks = getDb().scheduledTasks
    await schedulerDb.createTask(createMockTask({ id: "legacy" }))
    await schedulerDb.createTask(createMockTask({ id: "fresh", definitionRevision: "new" }))
    const read = jest.spyOn(tasks, "bulkGet")
    try {
      const current = await schedulerDb.getTaskRevisions(["gone", "legacy", "fresh"])
      expect(read).toHaveBeenCalledTimes(1)
      expect(current).toEqual(
        new Map([
          ["legacy", null],
          ["fresh", "new"],
        ])
      )
    } finally {
      read.mockRestore()
    }
  })

  it.each(["create", "merge", "loop"])(
    "T016 %s cannot complete a cycle declared by an older row with a missing endpoint",
    async (route) => {
      const source = createMockTask({ id: "source" })
      await schedulerDb.createTask(source)
      await schedulerDb.updateTask({
        ...source,
        trigger: { ...source.trigger, dependsOn: ["later"] },
        onSuccessTaskIds: ["later"],
      })
      const now = Date.now()
      const endpoint = createMockTask({
        id: "later",
        type: "chat",
        payload: { sessionId: "cycle" },
        trigger: { type: "interval", intervalMs: 60_000 },
        nextRunAt: new Date(now + 60_000),
        endAt: new Date(now + 600_000),
      })
      const write =
        route === "merge"
          ? schedulerDb.commitTaskImport({ tasks: [endpoint], needsAlarm: new Set() }, "merge")
          : schedulerDb.createTask(
              endpoint,
              route === "loop"
                ? {
                    id: "interval-cycle",
                    mode: "interval",
                    sessionId: "cycle",
                    rawPrompt: "test",
                    safePrompt: "test",
                    redactionMapEnc: "",
                    isSlashCommand: false,
                    status: "active",
                    iterations: 0,
                    tokensUsed: 0,
                    generationId: "cycle-1",
                    config: {
                      maxIterations: 10,
                      maxTokens: 1000,
                      minDelayMs: 60_000,
                      maxDelayMs: 600_000,
                      maxParseFailures: 3,
                    },
                    createdAt: now,
                    updatedAt: now,
                    parseFailureCount: 0,
                    intervalMs: 60_000,
                  }
                : undefined
            )
      await expect(write).rejects.toThrow(/cycle/)
      expect(await schedulerDb.getTask(endpoint.id)).toBeNull()
      expect(await getDb().loops.get("interval-cycle")).toBeUndefined()
      expect(await getDb().loopEvents.where("loopId").equals("interval-cycle").count()).toBe(0)
      await schedulerDb.mutateTask(source.id, () => ({ onSuccessTaskIds: [] }))
      await schedulerDb.createTask(endpoint)
      expect(await schedulerDb.getTask(endpoint.id)).toMatchObject({ id: endpoint.id })
    }
  )

  describe("T009 T012 T013 cross-page execution owners", () => {
    const held = new Set<string>()
    const query = jest.fn(async () => ({ held: Array.from(held, (name) => ({ name })) }))
    const original = Object.getOwnPropertyDescriptor(navigator, "locks")
    beforeEach(() => {
      held.clear()
      query.mockClear()
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: {
          async request(name: string, work: () => Promise<void>) {
            held.add(name)
            try {
              await work()
            } finally {
              held.delete(name)
            }
          },
          query,
        },
      })
    })
    afterEach(() => {
      if (original) Object.defineProperty(navigator, "locks", original)
      else Reflect.deleteProperty(navigator, "locks")
    })

    it("holds an independent Web Lock for each admitted run until release", async () => {
      const a = await beginSchedulerAdmission()
      const b = await beginSchedulerAdmission()
      try {
        expect(held).toEqual(new Set(["cognia:scheduler:run:" + a, "cognia:scheduler:run:" + b]))
        finishSchedulerAdmission(a)
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(held).toEqual(new Set(["cognia:scheduler:run:" + b]))
      } finally {
        finishSchedulerAdmission(a)
        finishSchedulerAdmission(b)
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(held.size).toBe(0)
    })

    it.each(["running", "draining"])(
      "keeps an expired %s lease while its owner is still present",
      async (status) => {
        const first = createMockTask({ id: "held" })
        const other = createMockTask({ id: "other" })
        await schedulerDb.createTask(first)
        await schedulerDb.createTask(other)
        const run = createMockExecution(first.id, { id: "held-run", status: "running" })
        await schedulerDb.createExecution(run)
        const table = getDb().scheduledTaskRuns
        const id = "peer:admission"
        held.add("cognia:scheduler:run:" + id)
        await table.update(run.id, {
          admissionId: id,
          status,
          leaseUntil: Date.now() + 60_000,
          ...(status === "draining" ? { drainingStatus: "cancelled" } : {}),
        })
        expect(await schedulerDb.listLiveTaskExecutionIds(first.id)).toEqual([run.id])
        expect(query).not.toHaveBeenCalled()
        await table.update(run.id, { leaseUntil: Date.now() - 1 })
        expect(await schedulerDb.hasAbandonedExecutions()).toBe(false)
        expect(await schedulerDb.listLiveTaskExecutionIds(first.id)).toEqual([run.id])
        expect(await schedulerDb.interruptStaleExecutions()).toBe(0)
        expect((await table.get(run.id))?.status).toBe(status)
        await expect(
          schedulerDb.createExecution(
            createMockExecution(other.id, { id: "next", status: "running" }),
            { admission: { id: "other:admission", task: other, limit: 1 } }
          )
        ).rejects.toMatchObject({ conflict: "capacity" })
        held.clear()
        expect(await schedulerDb.hasAbandonedExecutions()).toBe(true)
        await schedulerDb.interruptStaleExecutions()
        expect((await table.get(run.id))?.status).toBe("cancelled")
        expect(await schedulerDb.listLiveTaskExecutionIds(first.id)).toEqual([])
        await schedulerDb.createExecution(
          createMockExecution(other.id, { id: "next", status: "running" }),
          { admission: { id: "other:admission", task: other, limit: 1 } }
        )
      }
    )
  })

  it("T080 resolves local owners by OS identity without choosing between conflicting claims", async () => {
    const promoted = (id: string, systemTaskId: string, status: ScheduledTask["status"]) =>
      schedulerDb.createTask(
        createMockTask({
          id,
          status,
          promotion: { systemTaskId, token: "test", promotedAt: new Date() },
        })
      )
    await schedulerDb.createTask(createMockTask({ id: "app-only" }))
    await promoted("a", "\\Cognia_A", "active")
    await promoted("b", "com.cognia.B", "paused")
    const batch = jest.spyOn(getDb().scheduledTasks, "bulkGet")
    try {
      const snapshots = await schedulerDb.getTasksByIds(["missing", "a", "b"])
      expect([...snapshots.keys()]).toEqual(["a", "b"])
      expect(snapshots.get("b")).toMatchObject({
        status: "paused",
        promotion: { systemTaskId: "com.cognia.B", promotedAt: expect.any(Date) },
      })
      expect(batch).toHaveBeenCalledTimes(1)
    } finally {
      batch.mockRestore()
    }
    const owners = await schedulerDb.getSystemTaskOwners()
    expect(owners).toEqual(
      new Map([
        ["cognia_a", "a"],
        ["com.cognia.B", "b"],
      ])
    )
    const scan = jest.spyOn(getDb().scheduledTasks, "toArray")
    try {
      for (let i = 0; i < 20; i++) {
        expect(await schedulerDb.getSystemTaskOwners({ cached: true })).toEqual(owners)
      }
      expect(scan).not.toHaveBeenCalled()
      expect(await schedulerDb.getSystemTaskOwners()).toEqual(owners)
      expect(scan).toHaveBeenCalledTimes(1)
      await promoted("c", "COGNIA_A", "paused")
      expect((await schedulerDb.getSystemTaskOwners({ cached: true })).get("cognia_a")).toBeNull()
      await schedulerDb.deleteTask("c")
      expect((await schedulerDb.getSystemTaskOwners({ cached: true })).get("cognia_a")).toBe("a")
    } finally {
      scan.mockRestore()
    }
  })

  it("pages equal timestamps across full runs and compact receipts using descending id", async () => {
    const task = createMockTask()
    await schedulerDb.createTask(task)
    const startedAt = new Date()
    for (let n = 0; n < 51; n += 1)
      await schedulerDb.createExecution(
        createMockExecution(task.id, { id: String(n).padStart(2, "0"), startedAt })
      )
    await getDb().scheduledTaskRuns.delete("49")
    const first = await schedulerDb.getTaskExecutions(task.id, 50)
    expect(first).toHaveLength(50)
    expect(first.at(-1)?.id).toBe("01")
    expect(
      await schedulerDb.getTaskExecutions(task.id, 50, startedAt.toISOString(), "01")
    ).toMatchObject([{ id: "00" }])
    expect(await schedulerDb.getRecentExecutions(4, startedAt.toISOString(), "50")).toMatchObject([
      { id: "49" },
      { id: "48" },
      { id: "47" },
      { id: "46" },
    ])
    expect(await schedulerDb.getTaskExecutions(task.id, 1, startedAt.toISOString())).toEqual([])
  })

  it.each([298, 299, CURRENT_SCHEMA_VERSION, CURRENT_SCHEMA_VERSION + 1])(
    "T031 T047 T125 finds completed slots and older history in upgraded encrypted v%i accounts",
    async (version) => {
      const account = `scheduler-slot-index-${version}`
      activateAccountDatabase(account)
      const name = activeDatabaseName()
      activateAccountContentCipher(await AccountContentCipher.createForTesting(account, name))
      const previous = new Dexie(name)
      const scheduledFor = "2025-07-01T00:00:00.000Z"
      const completed = {
        id: "prior",
        taskId: "task",
        taskName: "Private schedule",
        taskType: "plugin",
        status: "completed",
        scheduledFor,
        startedAt: "2025-07-01T01:00:00.000Z",
        retryAttempt: 0,
        logs: "[]",
      }
      try {
        previous.use(createEncryptedContentMiddleware(name))
        previous.version(version === 299 ? 298 : version).stores({
          ...CURRENT_SCHEMA,
          scheduledTaskRuns: "id, taskId, status, startedAt, [taskId+startedAt]",
        })
        await previous.table("scheduledTasks").add({ id: "task" })
        await previous.table("scheduledTaskRuns").bulkAdd([
          completed,
          {
            ...completed,
            id: "broken",
            scheduledFor: undefined,
            startedAt: "2025-07-01T02:00:00.000Z",
            logs: "{",
          },
          ...Array.from({ length: 40 }, (_, i) => ({
            ...completed,
            id: "unrelated-" + i,
            taskId: "elsewhere",
            startedAt: "2025-06-01T00:00:00.000Z",
          })),
        ])
        previous.close()
        if (version === 299) {
          const indexed = new Dexie(name)
          indexed.version(299).stores(CURRENT_SCHEMA)
          await indexed.open()
          indexed.close()
        }
        expect(await getDb().scheduledTaskRuns.get(completed.id)).toEqual(completed)
        const selected = () => schedulerDb.backfillCandidates("task", [new Date(scheduledFor)])
        const table = getDb().scheduledTaskRuns
        let reads = 0
        const count = (row: unknown) => {
          reads++
          return row
        }
        table.hook("reading", count)
        const slots = await selected()
        table.hook("reading").unsubscribe(count)
        expect(reads).toBeLessThanOrEqual(3)
        expect(slots).toMatchObject([{ status: "completed", latestExecutionId: "prior" }])
        expect(await schedulerDb.getRunSnapshot(1)).toMatchObject([
          { id: "prior", taskType: "plugin" },
        ])
        await table.update("prior", { status: "failed" })
        expect(await selected()).toMatchObject([{ status: "failed", latestExecutionId: "prior" }])
        expect(await schedulerDb.getRunSnapshot(1)).toMatchObject([
          { id: "prior", status: "failed" },
        ])
        await table.delete("prior")
        expect(await selected()).toMatchObject([{ status: "missing" }])
        expect(await schedulerDb.getRunSnapshot(1)).toMatchObject([{ taskId: "elsewhere" }])
      } finally {
        previous.close()
        clearAccountDatabaseSelection()
        __resetAccountContentCipherForTesting()
        await Dexie.delete(name)
      }
    }
  )

  it("keeps paged history stable during edits and issues a delta only for changed runs", async () => {
    const table = getDb().scheduledTaskRuns
    await table.bulkAdd(
      Array.from({ length: 401 }, (_, index) => ({
        id: String(index).padStart(4, "0"),
        taskId: "task",
        taskName: "daily",
        taskType: "test",
        startedAt: new Date(1000 + index).toISOString(),
        status: "completed",
        retryAttempt: 0,
        logs: "[]",
      }))
    )
    const first = await schedulerDb.runSnapshotPage(200, 0)
    expect(first.rows).toHaveLength(200)
    expect(first.nextOffset).toBe(200)
    await table.update("0000", { status: "failed" })
    const delta = await schedulerDb.runSnapshotPage(200, 0, first.revision)
    expect(delta).toMatchObject({
      baseRevision: first.revision,
      rows: [{ id: "0000", status: "failed" }],
    })
    const next = await schedulerDb.runSnapshotPage(200, 0, first.revision, first.nextOffset)
    const last = await schedulerDb.runSnapshotPage(200, 0, first.revision, next.nextOffset)
    expect(last.rows).toMatchObject([{ id: "0000", status: "completed" }])
    expect(new Set([...first.rows, ...next.rows, ...last.rows].map((row) => row.id)).size).toBe(401)
    expect(await schedulerDb.runSnapshotPage(200, 0, delta.revision)).toMatchObject({
      revision: delta.revision,
      rows: [],
    })
    activateAccountDatabase("scheduler-page-away")
    clearAccountDatabaseSelection()
    await expect(
      schedulerDb.runSnapshotPage(200, 0, first.revision, first.nextOffset)
    ).rejects.toThrow("snapshot expired")
    const returned = await schedulerDb.runSnapshotPage(200, 0, delta.revision)
    expect(returned.baseRevision).toBeUndefined()
    expect(returned.rows).toHaveLength(200)
  })

  it("fills the requested history window past a deleted task whose worker is still draining", async () => {
    const table = getDb().scheduledTaskRuns
    const run = {
      taskId: "current",
      taskName: "daily",
      taskType: "test",
      startedAt: new Date(1000).toISOString(),
      status: "completed",
      retryAttempt: 0,
      logs: "[]",
    }
    await table.bulkAdd([
      { ...run, id: "b", taskId: "deleted", status: "draining", drainingStatus: "deleted" },
      { ...run, id: "a" },
    ])
    expect(await schedulerDb.getRunSnapshot(1)).toMatchObject([{ id: "a" }])
    expect(await schedulerDb.getRecentExecutions(1)).toMatchObject([{ id: "a" }])
  })

  it("bounds history reads when only one source has runs", async () => {
    const task = createMockTask({ id: "one-type" })
    await schedulerDb.createTask(task)
    const table = getDb().scheduledTaskRuns
    await table.bulkAdd(
      Array.from({ length: 300 }, (_, index) => ({
        id: String(index).padStart(4, "0"),
        taskId: task.id,
        taskName: task.name,
        taskType: task.type,
        startedAt: new Date(1000 + index).toISOString(),
        status: "completed",
        retryAttempt: 0,
        logs: "[]",
      }))
    )
    let reads = 0
    const count = (row: unknown) => {
      reads += 1
      return row
    }
    table.hook("reading", count)
    try {
      const latest = await schedulerDb.getRunSnapshot(5, Date.now())
      expect(latest.map((run) => run.id)).toEqual(["0299", "0298", "0297", "0296", "0295"])
      expect(reads).toBeLessThan(20)
    } finally {
      table.hook("reading").unsubscribe(count)
    }
  })

  it("merges the whole window with the newest runs per source without duplicating receipts", async () => {
    const now = Date.now()
    const types = ["chat", "plugin", "connection:scheduled:digest"] as const
    for (const [k, type] of types.entries()) {
      const task = createMockTask({ id: String(k), type })
      await schedulerDb.createTask(task)
      for (let n = 0; n < 6; n += 1) {
        const startedAt = new Date(now - 1000 * (10 * k + n))
        await schedulerDb.createExecution(
          createMockExecution(task.id, { taskType: type, id: k + "-" + n, startedAt })
        )
      }
    }
    await getDb().scheduledTaskRuns.delete("2-1")
    const ids = (await schedulerDb.getRunSnapshot(2, now - 3000)).map((row) => row.id)
    expect(ids).toEqual(["0-0", "0-1", "0-2", "0-3", "1-0", "1-1", "2-0", "2-1"])
    expect((await schedulerDb.getRunSnapshot(1)).map((row) => row.id)).toEqual([
      "0-0",
      "1-0",
      "2-0",
    ])
  })

  it("T125 reloads after a page missed database changes in the back-forward cache", async () => {
    const task = createMockTask({ id: "page-cache" })
    await schedulerDb.createTask(task)
    await schedulerDb.createExecution(
      createMockExecution(task.id, { id: "remote-run", status: "running" })
    )
    const page = await schedulerDb.runSnapshotPage(5)
    expect(page.rows[0].status).toBe("running")
    const native = getDb().backendDB()
    await new Promise<void>((resolve, reject) => {
      const tx = native.transaction("scheduledTaskRuns", "readwrite")
      const store = tx.objectStore("scheduledTaskRuns")
      const read = store.get("remote-run")
      read.onsuccess = () => store.put({ ...read.result, status: "failed" })
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
    })
    Dexie.on.storagemutated.fire({ all: new RangeSet(Dexie.minKey, Dexie.maxKey) })
    const result = await schedulerDb.runSnapshotPage(5, undefined, page.revision)
    expect(result.rows).toMatchObject([{ id: "remote-run", status: "failed" }])
    expect(result.revision).not.toBe(page.revision)
  })

  it("T125 reads only changed rows from a live window and refills deletes", async () => {
    const task = createMockTask({ id: "window" })
    const db = getDb()
    await schedulerDb.createTask(task)
    const now = Date.now()
    await db.scheduledTaskRuns.bulkAdd(
      Array.from({ length: 1000 }, (_, i) => ({
        id: "run-" + i,
        taskId: task.id,
        taskName: task.name,
        taskType: task.type,
        status: "completed",
        startedAt: new Date(now - i * 100).toISOString(),
        retryAttempt: 0,
        logs: "[]",
      }))
    )
    const before = await schedulerDb.getRunSnapshot(20, now - 200000)
    expect(before).toHaveLength(1000)
    let reads = 0
    const count = (row: unknown) => {
      reads++
      return row
    }
    db.scheduledTaskRuns.hook("reading", count)
    try {
      const same = await schedulerDb.getRunSnapshot(20, now - 199999)
      expect(same).toBe(before)
      expect(reads).toBe(0)
      await db.scheduledTaskRuns.update("run-175", { status: "failed" })
      reads = 0
      const after = await schedulerDb.getRunSnapshot(20, now - 199998)
      expect(after[175].status).toBe("failed")
      expect(after[176]).toBe(before[176])
      expect(reads).toBeLessThan(6)
      reads = 0
      await schedulerDb.createExecution(
        createMockExecution(task.id, {
          id: "new",
          startedAt: new Date(now + 1),
          taskType: task.type,
        })
      )
      const added = await schedulerDb.getRunSnapshot(20, now - 199998)
      expect(added).toHaveLength(1001)
      expect(added[0].id).toBe("new")
      expect(reads).toBeLessThan(8)
      expect(await schedulerDb.getRunSnapshot(20, now - 400)).toHaveLength(20)
      await db.scheduledTaskRuns.delete("run-7")
      const deleted = await schedulerDb.getRunSnapshot(20, now - 400)
      expect(deleted).toHaveLength(20)
      expect(deleted.at(-1)?.id).toBe("run-19")
    } finally {
      db.scheduledTaskRuns.hook("reading").unsubscribe(count)
    }
  })
  it("T007 limits deadline delivery to the same expiration at admission and dispatch", async () => {
    const at = new Date()
    const task = createMockTask({
      status: "expired",
      endAt: new Date(at.getTime() - 1),
      lastTerminalReason: "ended",
      lastTerminalAt: at,
    })
    const run = createMockExecution(task.id, { status: "running", triggerSource: "schedule" })
    const admission = { id: "deadline", task, limit: 1, deadlineAt: at }
    await schedulerDb.createTask(task)
    for (const deadlineAt of [undefined, new Date(at.getTime() - 1)]) {
      await expect(
        schedulerDb.createExecution(run, {
          preDispatch: true,
          admission: { ...admission, deadlineAt },
        })
      ).rejects.toHaveProperty("name", "SchedulerStartWithdrawn")
    }
    await schedulerDb.createExecution(run, { preDispatch: true, admission })
    await schedulerDb.mutateTask(task.id, () => ({ lastTerminalAt: new Date(at.getTime() + 1) }))
    expect(await schedulerDb.markExecutionDispatched(run, admission)).toBe("withdrawn")
  })

  it("releases an undispatched retry without spending it or admitting two owners", async () => {
    const task = createMockTask({ id: "retry-hold", type: "plugin" })
    const run = createMockExecution(task.id, {
      id: "held-retry",
      taskType: task.type,
      status: "running",
      runRevision: "held-revision",
      retryAttempt: 1,
      triggerSource: "retry",
    })
    await schedulerDb.createTask(task)
    await schedulerDb.addPendingStart(task.id, {
      kind: "retry",
      executionId: run.id,
      runRevision: run.runRevision,
      failedExecutionId: "origin",
      attempt: 1,
      availableAt: new Date(),
    })
    const claim = { id: "first", task, limit: 1, requiresPending: true, shouldDefer: () => true }
    await schedulerDb.createExecution(run, { preDispatch: true, admission: claim })
    expect(await schedulerDb.claimStartNotification(run.id, claim)).toBe(false)
    expect(await schedulerDb.markExecutionDispatched(run, claim)).toBe("deferred")
    expect(await schedulerDb.hasDispatchedExecution(run.id, task.id)).toBe(false)
    expect(await schedulerDb.getExecution(run.id)).toMatchObject({ status: "pending" })
    expect(await schedulerDb.listLiveTaskExecutionIds(task.id)).toEqual([])
    const next = { ...claim, id: "second", shouldDefer: () => false }
    await schedulerDb.createExecution(run, { preDispatch: true, admission: next })
    expect(await schedulerDb.markExecutionDispatched(run, claim)).toBe("superseded")
    expect(await schedulerDb.claimStartNotification(run.id, next)).toBe(true)
    expect(await schedulerDb.markExecutionDispatched(run, next)).toBe("dispatched")
    expect(await schedulerDb.listTasksWithPendingStarts(task.id)).toEqual([])
    expect(await schedulerDb.hasDispatchedExecution(run.id, task.id)).toBe(true)
  })

  it("T062 keeps tentative compact receipts private during paired confirmation", async () => {
    const task = createMockTask()
    await schedulerDb.createTask(task)
    const run = createMockExecution(task.id, {
      id: "manual-read",
      status: "pending",
      triggerSource: "remote",
    })
    await schedulerDb.createExecution(run, { preDispatch: true })
    const confirmed = { receiptOnly: true, includePendingStarts: true }
    expect(await schedulerDb.getExecution(run.id, confirmed)).toBeNull()
    await getDb().scheduledTaskRuns.delete(run.id)
    expect(await schedulerDb.getExecution(run.id)).toMatchObject({ status: "pending" })
    expect(await schedulerDb.getExecution(run.id, confirmed)).toBeNull()
  })

  it("checkpoints only the still-running execution of the owning task after dispatch", async () => {
    const db = schedulerDb.pinned()
    const task = createMockTask({ type: "external-agent" })
    const run = createMockExecution(task.id, { status: "running", taskType: task.type })
    await db.createTask(task)
    const output = { agentDispatched: true, workspaceCapture: "pending", finalResponse: "done" }
    await db.createExecution(run, { preDispatch: true })
    expect(await db.checkpointExecution(run, output)).toBe(false)
    await db.markExecutionDispatched(run)
    expect(await db.checkpointExecution({ ...run, taskId: "other" }, output)).toBe(false)
    expect(await db.checkpointExecution({ ...run, startedAt: new Date(1) }, output)).toBe(false)
    expect(await db.checkpointExecution(run, output)).toBe(true)
    expect(await db.getExecution(run.id)).toMatchObject({ status: "running", output })
    await db.updateExecution({ ...run, status: "cancelled" })
    expect(await db.checkpointExecution(run, output)).toBe(false)
    await db.deleteTask(task.id)
    expect(await db.checkpointExecution(run, output)).toBe(false)
    expect(await db.getExecution(run.id)).toBeNull()
  })

  it.each([
    ["external-agent", { agentDispatched: true, workspaceCapture: "pending" }],
    ["backup", { local: { status: "success" }, webdav: { status: "receipt-unknown" } }],
  ] as const)("persists only effect flags on the compact %s receipt", async (type, flags) => {
    const task = createMockTask({ type })
    const run = createMockExecution(task.id, { taskType: type, status: "running" })
    await schedulerDb.createTask(task)
    await schedulerDb.createExecution(run)
    const output = {
      ...flags,
      finalResponse: "private",
      ...(type === "backup"
        ? {
            local: { status: "success", target: "private" },
          }
        : {}),
    }
    expect(await schedulerDb.checkpointExecution(run, output)).toBe(true)
    expect((await schedulerDb.getExecution(run.id))?.output).toEqual(output)
    await getDb().scheduledTaskRuns.clear()
    expect((await schedulerDb.getExecution(run.id))?.output).toEqual(flags)
  })

  it("T024 retains retry origins in both full history and compact receipts", async () => {
    const task = createMockTask()
    const origin = { originExecutionId: "root", originRunRevision: "physical-root" }
    const run = createMockExecution(task.id, { ...origin, retryAttempt: 1, triggerSource: "retry" })
    await schedulerDb.createTask(task)
    await schedulerDb.createExecution(run)
    expect(await schedulerDb.getExecution(run.id)).toMatchObject(origin)
    await getDb().scheduledTaskRuns.delete(run.id)
    expect(await schedulerDb.getExecution(run.id)).toMatchObject(origin)
  })

  it("T041 reads a task restored after upgrade without changing its environment or accepted work", async () => {
    const task = createMockTask({ id: "restored", type: "chat" })
    await schedulerDb.createTask(task)
    const payload = JSON.stringify({
      prompt: "old",
      executionContext: { projectId: "p", environmentId: "__none__" },
    })
    const pendingStarts = JSON.stringify([{ id: "queued" }])
    await getDb().scheduledTasks.update(task.id, { payload, pendingStarts })
    expect((await schedulerDb.getTask(task.id))?.payload).toEqual({
      prompt: "old",
      executionContext: { projectId: "p", environment: { kind: "none" } },
    })
    expect(await getDb().scheduledTasks.get(task.id)).toMatchObject({ payload, pendingStarts })
  })

  it("retains the original event identity and safe briefing reference after history is compacted", async () => {
    const task = createMockTask({ type: "radar-report", name: "first name" })
    const run = createMockExecution(task.id, {
      taskName: task.name,
      taskType: task.type,
      output: { reportId: "r1", body: "private text" },
    })
    await schedulerDb.createTask(task)
    await schedulerDb.createExecution(run)
    await getDb().scheduledTaskRuns.clear()
    await getDb().scheduledTasks.update(task.id, { name: "different task", type: "agent" })
    expect(await schedulerDb.getExecution(run.id)).toMatchObject({
      taskName: task.name,
      taskType: task.type,
    })
    expect((await schedulerDb.getExecution(run.id))?.output).toEqual({ reportId: "r1" })
  })

  it("refuses a live move to a missing or already evacuated workspace", async () => {
    const db = getDb()
    await schedulerDb.createTask(createMockTask({ id: "moving", projectId: "original" }))
    const move = () => schedulerDb.mutateTask("moving", () => ({ projectId: "destination" }))
    await expect(move()).rejects.toThrow("destination")
    await db.projects.put({
      id: "destination",
      metadata: {
        "cognia:removal": { mode: "detach", startedAt: 1, done: ["contents"], schedules: [] },
      },
    } as never)
    await expect(move()).rejects.toThrow("destination")
    expect((await schedulerDb.getTask("moving"))?.projectId).toBe("original")
    await db.projects.put({ id: "destination" } as never)
    await expect(move()).resolves.toMatchObject({ projectId: "destination" })
  })

  describe("backfillTaskWorkspaces", () => {
    const fromSession = { kind: "agent" as const, sessionId: "source" }
    const legacyRow = async () => {
      await schedulerDb.createTask(createMockTask({ id: "legacy", createdBy: fromSession }))
      await getDb().scheduledTasks.update("legacy", { workspaceResolved: undefined })
    }

    it("keeps new and explicitly unbound schedules global across boots", async () => {
      await schedulerDb.createTask(createMockTask({ id: "global", createdBy: fromSession }))
      const task = createMockTask({ id: "unbound", createdBy: fromSession, projectId: "a" })
      await schedulerDb.createTask(task)
      await schedulerDb.updateTask({ ...task, projectId: undefined })
      await legacyRow()
      await schedulerDb.mutateTask("legacy", () => ({ projectId: undefined }))
      const resolve = jest.fn(async () => "a")
      for (let boot = 0; boot < 2; boot++) {
        expect(await schedulerDb.backfillTaskWorkspaces(resolve)).toBe(0)
        for (const id of ["global", "legacy", "unbound"]) {
          expect((await schedulerDb.getTask(id))?.projectId).toBeUndefined()
        }
      }
      expect(resolve).not.toHaveBeenCalled()
    })

    it.each(["a", null])(
      "resolves an older session-owned schedule once even for %s",
      async (projectId) => {
        await legacyRow()
        const resolve = jest.fn(async () => projectId)
        expect(await schedulerDb.backfillTaskWorkspaces(resolve)).toBe(projectId ? 1 : 0)
        expect(await schedulerDb.backfillTaskWorkspaces(resolve)).toBe(0)
        expect(resolve).toHaveBeenCalledTimes(1)
        expect(resolve).toHaveBeenCalledWith("source")
        expect((await schedulerDb.getTask("legacy"))?.projectId).toBe(projectId ?? undefined)
      }
    )

    it("does not restore the original workspace over a concurrent move", async () => {
      await getDb().projects.put({ id: "b" } as never)
      await legacyRow()
      const count = await schedulerDb.backfillTaskWorkspaces(async () => {
        await schedulerDb.mutateTask("legacy", () => ({ projectId: "b" }))
        return "a"
      })
      expect(count).toBe(0)
      expect((await schedulerDb.getTask("legacy"))?.projectId).toBe("b")
    })

    it("retries an unavailable session read on the next boot", async () => {
      await legacyRow()
      expect(
        await schedulerDb.backfillTaskWorkspaces(async () => {
          throw new Error("unavailable")
        })
      ).toBe(0)
      expect(await schedulerDb.backfillTaskWorkspaces(async () => "a")).toBe(1)
    })
  })

  describe("mutateTask", () => {
    it("keeps take-back counters private and commits them with the live task patch", async () => {
      await schedulerDb.createTask(createMockTask({ id: "moved" }))
      const takeBackLedger = {
        operationId: "take-1",
        runCount: 3,
        successCount: 2,
        failureCount: 1,
      }
      const result = await schedulerDb.mutateTask("moved", () => ({ runCount: 4, takeBackLedger }))
      expect(result).not.toHaveProperty("takeBackLedger")
      expect(await schedulerDb.getTask("moved")).not.toHaveProperty("takeBackLedger")
      expect(await getDb().scheduledTasks.get("moved")).toMatchObject({
        runCount: 4,
        takeBackLedger,
      })
      await schedulerDb.mutateTask("moved", (current, ledger) => {
        expect(ledger).toEqual(takeBackLedger)
        return { runCount: current.runCount + 1 }
      })
      expect(await getDb().scheduledTasks.get("moved")).toMatchObject({
        runCount: 5,
        takeBackLedger,
      })
    })

    it("T120 adopts a plugin schedule without changing its definition or exposing a claim", async () => {
      const task = createMockTask({
        id: "adopt",
        type: "plugin",
        definitionRevision: "version-1",
        createdBy: { kind: "plugin", pluginId: "p" },
        payload: { pluginId: "p", handler: "run" },
      })
      await schedulerDb.createTask(task)
      const stored = () => getDb().scheduledTasks.get(task.id)
      const original = await stored()
      await schedulerDb.setPluginScheduleRegistration("first", [task])
      const selection = jest.spyOn(getDb().scheduledTasks, "where")
      try {
        await schedulerDb.setPluginScheduleRegistration("first", { commit: [task.id] })
        expect(selection).not.toHaveBeenCalledWith("type")
      } finally {
        selection.mockRestore()
      }
      await schedulerDb.setPluginScheduleRegistration("second", [task])
      await schedulerDb.setPluginScheduleRegistration("second", [task])
      await schedulerDb.setPluginScheduleRegistration("first", { rollback: [task.id] })
      expect(await stored()).toEqual({
        ...original,
        pluginRegistration: {
          id: "second",
          previous: "first",
          pending: [
            {
              id: "second",
              before: {
                expectedUpdatedAt: task.updatedAt.toISOString(),
                expectedDefinitionRevision: task.definitionRevision,
              },
            },
          ],
        },
      })
      expect(JSON.stringify(await schedulerDb.getTasksByType("plugin"))).not.toContain("second")
      await getDb().scheduledTasks.update(task.id, { pluginSuspension: task.definitionRevision })
      expect(
        await schedulerDb.getTasksByType("plugin", {
          includePluginSuspension: true,
          includePluginRegistration: true,
        })
      ).toMatchObject([
        { pluginSuspension: task.definitionRevision, pluginRegistration: { id: "second" } },
      ])
      await getDb().scheduledTasks.update(task.id, { pluginSuspension: undefined })
      await schedulerDb.setPluginScheduleRegistration("second", { rollback: [task.id] })
      expect(await stored()).toEqual({ ...original, pluginRegistration: { id: "first" } })
      await schedulerDb.setPluginScheduleRegistration("first", { rollback: [task.id] })
      expect(await stored()).toEqual({ ...original, pluginRegistration: { id: "first" } })
    })

    it("T120 rejects a whole registration when a user task reuses a plugin task ID", async () => {
      const candidate = createMockTask({
        id: "plugin-row",
        type: "plugin",
        definitionRevision: "same-revision",
        createdBy: { kind: "plugin", pluginId: "p" },
        payload: { pluginId: "p", handler: "run" },
      })
      const stale = { ...candidate, id: "reused-row" }
      await schedulerDb.createTask(candidate)
      await schedulerDb.createTask({ ...stale, createdBy: { kind: "user" } })
      const before = await getDb().scheduledTasks.toArray()
      await expect(
        schedulerDb.setPluginScheduleRegistration("stale", [candidate, stale])
      ).rejects.toThrow(/changed/)
      expect(await getDb().scheduledTasks.toArray()).toEqual(before)
    })

    it("records a plugin suspension with its revision and clears it on a later pause", async () => {
      await schedulerDb.createTask(
        createMockTask({ id: "suspend", type: "plugin", status: "active" })
      )
      const paused = await schedulerDb.mutateTask("suspend", () => ({ status: "paused" }), {
        suspendForPlugin: true,
      })
      expect(paused?.definitionRevision).toBeTruthy()
      const suspended = () =>
        schedulerDb.getTasksByType("plugin", { includePluginSuspension: true })
      expect((await suspended())[0]).toMatchObject({ pluginSuspension: paused!.definitionRevision })
      expect((await schedulerDb.getTasksByType("plugin"))[0]).not.toHaveProperty("pluginSuspension")
      await schedulerDb.mutateTask("suspend", () => ({ lastRunAt: new Date() }))
      expect((await suspended())[0]).toMatchObject({ pluginSuspension: paused!.definitionRevision })
      const edited = await schedulerDb.mutateTask("suspend", (task) => ({
        notification: { ...task.notification, dueReminder: false },
      }))
      expect(edited!.definitionRevision).not.toBe(paused!.definitionRevision)
      expect((await suspended())[0]).toMatchObject({ pluginSuspension: edited!.definitionRevision })
      await schedulerDb.mutateTask("suspend", () => ({ status: "paused" }))
      expect((await suspended())[0]).not.toHaveProperty("pluginSuspension")
    })

    it("writes only the fields it returns, decided against the row as it is now", async () => {
      await schedulerDb.createTask(createMockTask({ id: "live", runCount: 4, successCount: 4 }))
      // A writer that read the row earlier changes the status; the counters a
      // run settled meanwhile are not part of what it writes.
      await getDb().scheduledTasks.update("live", { runCount: 5, successCount: 5 })
      const written = await schedulerDb.mutateTask("live", () => ({ status: "paused" }))
      expect(written).toMatchObject({ status: "paused", runCount: 5, successCount: 5 })
      expect(await schedulerDb.getTask("live")).toMatchObject({
        status: "paused",
        runCount: 5,
        successCount: 5,
      })
    })

    it("counts every concurrent increment", async () => {
      await schedulerDb.createTask(createMockTask({ id: "count", successCount: 0 }))
      await Promise.all(
        Array.from({ length: 5 }, () =>
          schedulerDb.mutateTask("count", (current) => ({
            successCount: current.successCount + 1,
          }))
        )
      )
      expect((await schedulerDb.getTask("count"))?.successCount).toBe(5)
    })

    it("writes nothing when it declines, and never creates a missing task", async () => {
      const updatedAt = new Date("2026-01-01T00:00:00Z")
      await schedulerDb.createTask(createMockTask({ id: "kept", updatedAt }))
      expect(await schedulerDb.mutateTask("kept", () => null)).toBeNull()
      expect((await schedulerDb.getTask("kept"))?.updatedAt).toEqual(updatedAt)
      expect(await schedulerDb.mutateTask("gone", () => ({ status: "paused" }))).toBeNull()
      expect(await getDb().scheduledTasks.get("gone")).toBeUndefined()
    })

    it("removes a field set to undefined and keeps a mirrored index column in step", async () => {
      await schedulerDb.createTask(
        createMockTask({ id: "cols", nextRunAt: new Date(Date.now() + 60_000) })
      )
      await schedulerDb.mutateTask("cols", () => ({
        nextRunAt: undefined,
        trigger: { type: "event", eventType: "plugin-sync" },
      }))
      const raw = await getDb().scheduledTasks.get("cols")
      expect(raw).not.toHaveProperty("nextRunAt")
      expect(raw?.eventType).toBe("plugin-sync")
    })
  })

  describe("pinned to an account database", () => {
    afterEach(() => {
      clearAccountDatabaseSelection()
    })

    it("serves its database while it is active and refuses every access after", async () => {
      await schedulerDb.createTask(createMockTask({ id: "home" }))
      const pinned = schedulerDb.pinned()
      expect(pinned.isActive()).toBe(true)
      expect(await pinned.getTask("home")).toMatchObject({ id: "home" })

      activateAccountDatabase("scheduler-pin-probe")
      const away = activeDatabaseName()
      expect(pinned.isActive()).toBe(false)
      expect(schedulerDb.isActive()).toBe(true)
      await expect(
        pinned.updateExecution(createMockExecution("home", { id: "late" }))
      ).rejects.toBeInstanceOf(SchedulerDatabaseMovedError)
      await expect(pinned.mutateTask("home", () => ({ status: "paused" }))).rejects.toThrow(
        SchedulerDatabaseMovedError
      )
      // Refused before the next account's database was even opened.
      expect(await Dexie.exists(away)).toBe(false)

      clearAccountDatabaseSelection()
      // Returning to the original database name after a switch or lock enters a
      // new activation epoch, so work pinned before the switch stays inactive.
      expect(pinned.isActive()).toBe(false)
      await expect(
        pinned.updateExecution(createMockExecution("home", { id: "late-after-return" }))
      ).rejects.toBeInstanceOf(SchedulerDatabaseMovedError)
      expect(await schedulerDb.getTask("home")).toMatchObject({ status: "active" })
      expect(await schedulerDb.getExecution("late")).toBeNull()
      expect(await schedulerDb.getExecution("late-after-return")).toBeNull()
    })

    it("stays inactive after locking and re-unlocking the same account database", async () => {
      const { AccountContentCipher, activateAccountContentCipher, lockAccountContentCipher } =
        await import("@/lib/accounts/content-cipher")
      try {
        activateAccountDatabase("scheduler-pin-reunlock")
        const dbName = activeDatabaseName()
        const key = crypto.getRandomValues(new Uint8Array(32))
        activateAccountContentCipher(
          await AccountContentCipher.fromRawKey("scheduler-pin-reunlock", dbName, key)
        )
        await schedulerDb.createTask(createMockTask({ id: "acct-a-task" }))
        const pinned = schedulerDb.pinned()
        expect(pinned.isActive()).toBe(true)

        clearAccountDatabaseSelection()
        lockAccountContentCipher()
        expect(pinned.isActive()).toBe(false)

        activateAccountDatabase("scheduler-pin-reunlock")
        activateAccountContentCipher(
          await AccountContentCipher.fromRawKey("scheduler-pin-reunlock", dbName, key)
        )
        expect(pinned.isActive()).toBe(false)
        await expect(
          pinned.createExecution(createMockExecution("acct-a-task", { id: "stale-epoch" }))
        ).rejects.toBeInstanceOf(SchedulerDatabaseMovedError)
        expect(await schedulerDb.getTask("acct-a-task")).toMatchObject({ id: "acct-a-task" })
        expect(await schedulerDb.getExecution("stale-epoch")).toBeNull()
      } finally {
        clearAccountDatabaseSelection()
        lockAccountContentCipher()
      }
    })

    it("T005 aborts retention when selection changes after reading the expired run IDs", async () => {
      const task = createMockTask({ id: "same-task" })
      const live = createMockExecution(task.id, {
        id: "same-run",
        status: "running",
        completedAt: undefined,
      })
      await schedulerDb.createTask(task)
      await schedulerDb.createExecution(live)
      const before = await getDb().scheduledTasks.get(task.id)
      expect(before?.recentRunReceipts).toContain(live.id)

      const account = "scheduler-history-cleanup"
      activateAccountDatabase(account)
      const name = activeDatabaseName()
      const prototype = getDb().Collection.prototype
      const primaryKeys = prototype.primaryKeys
      try {
        activateAccountContentCipher(await AccountContentCipher.createForTesting(account, name))
        await schedulerDb.createTask(task)
        await schedulerDb.createExecution(
          createMockExecution(task.id, { id: live.id, startedAt: new Date(1) })
        )
        const selected = jest.spyOn(prototype, "primaryKeys").mockImplementationOnce(function (
          this: typeof prototype
        ) {
          return primaryKeys.call(this, (ids) => {
            expect(ids).toEqual([live.id])
            clearAccountDatabaseSelection()
            return ids
          })
        })
        try {
          const [outcome] = await Promise.allSettled([schedulerDb.cleanupOldExecutions(30)])
          expect(selected).toHaveBeenCalledTimes(1)
          expect(await getDb().scheduledTaskRuns.get(live.id)).toMatchObject({ status: "running" })
          expect(await getDb().scheduledTasks.get(task.id)).toEqual(before)
          expect(outcome).toMatchObject({
            status: "rejected",
            reason: expect.any(SchedulerDatabaseMovedError),
          })
        } finally {
          selected.mockRestore()
        }
      } finally {
        clearAccountDatabaseSelection()
        __resetAccountContentCipherForTesting()
        await Dexie.delete(name)
      }
    })

    it("T005 aborts an unpinned contact lease write on account switch", async () => {
      await schedulerDb.createTask(createMockTask({ id: "lease" }))
      const before = await getDb().scheduledTasks.get("lease")
      await expect(
        schedulerDb.mutateTask("lease", () => {
          activateAccountDatabase("scheduler-lease-midway")
          return { contactLease: { windowMs: 1000, renewedAt: Date.now() } }
        })
      ).rejects.toBeInstanceOf(SchedulerDatabaseMovedError)
      expect(await Dexie.exists(activeDatabaseName())).toBe(false)
      clearAccountDatabaseSelection()
      expect(await getDb().scheduledTasks.get("lease")).toEqual(before)
    })

    it.each(["receipt", "statistics"])(
      "T005 keeps a %s lookup on the database where it began",
      async (lookup) => {
        const task = createMockTask({ id: "other-account" })
        const run = createMockExecution(task.id)
        await schedulerDb.createTask(task)
        await schedulerDb.createExecution(run)
        const account = "scheduler-read-switch"
        activateAccountDatabase(account)
        const name = activeDatabaseName()
        const { scheduledTaskRuns: runs, scheduledTasks: tasks } = getDb()
        const read = runs.get.bind(runs)
        const count = tasks.count.bind(tasks)
        const switchAfterRead = <T>(value: T) => {
          clearAccountDatabaseSelection()
          return value
        }
        const spy =
          lookup === "receipt"
            ? jest.spyOn(runs, "get").mockImplementationOnce(() => read(run.id, switchAfterRead))
            : jest.spyOn(tasks, "count").mockImplementationOnce(() => count(switchAfterRead))
        try {
          activateAccountContentCipher(await AccountContentCipher.createForTesting(account, name))
          const result =
            lookup === "receipt" ? schedulerDb.getExecution(run.id) : schedulerDb.getStatistics()
          await expect(result).rejects.toBeInstanceOf(SchedulerDatabaseMovedError)
          expect(spy).toHaveBeenCalledTimes(1)
        } finally {
          spy.mockRestore()
          clearAccountDatabaseSelection()
          __resetAccountContentCipherForTesting()
          await Dexie.delete(name)
        }
      }
    )

    it("aborts a transaction the switch lands in, instead of finishing it in the next database", async () => {
      await schedulerDb.createTask(createMockTask({ id: "mid", status: "active" }))
      const pinned = schedulerDb.pinned()
      let away = ""
      await expect(
        pinned.mutateTask("mid", () => {
          activateAccountDatabase("scheduler-pin-midway")
          away = activeDatabaseName()
          return { status: "paused" }
        })
      ).rejects.toThrow()
      expect(await Dexie.exists(away)).toBe(false)
      clearAccountDatabaseSelection()
      expect(await schedulerDb.getTask("mid")).toMatchObject({ status: "active" })
    })
  })

  describe("Task Operations", () => {
    it.each(["im-push", "connection:outbound:send"])(
      "strips callback authority before storing %s payloads and updates",
      async (type) => {
        const payload = {
          conversationKey: "lark:ad:chat",
          segments: [
            {
              type: "a2ui",
              surfaceId: "forged",
              plainTextMirror: "View report",
              content: {
                rootId: "button",
                dataModel: {},
                components: {
                  button: {
                    component: "Button",
                    text: "View report",
                    bindingKind: "wf_fanout_approve",
                    bindingPayload: { target: "other" },
                    value: "wffanoutapp:forged",
                  },
                },
              },
            },
          ],
        }
        const task = createMockTask({
          id: "untrusted",
          type: type as ScheduledTask["type"],
          payload,
        })
        await schedulerDb.createTask(task)
        const stored = await schedulerDb.getTask(task.id)
        expect(JSON.stringify(stored!.payload)).not.toMatch(
          /bindingKind|bindingPayload|wffanoutapp:/
        )
        await schedulerDb.updateTask(task)
        expect(JSON.stringify((await schedulerDb.getTask(task.id))!.payload)).not.toMatch(
          /bindingKind|bindingPayload|wffanoutapp:/
        )
        expect(JSON.stringify(payload)).toContain("bindingKind")
      }
    )

    it("should create and retrieve a task", async () => {
      const task = createMockTask({ id: "test-task-1" })
      await schedulerDb.createTask(task)

      const retrieved = await schedulerDb.getTask("test-task-1")
      expect(retrieved).not.toBeNull()
      expect(retrieved!.name).toBe("Test Task")
      expect(retrieved!.type).toBe("workflow")
    })

    it("round-trips excludedDates, nextRunOverride, and monitorState, and clears override when claimed", async () => {
      const overrideRunAt = new Date("2026-10-05T14:00:00.000Z")
      const replacesSlot = new Date("2026-10-05T09:00:00.000Z")
      const task = createMockTask({
        id: "override-and-monitor",
        trigger: {
          type: "cron",
          cronExpression: "0 9 * * *",
          timezone: "UTC",
          excludedDates: ["2026-10-01"],
          nextRunOverride: { runAt: overrideRunAt, replacesSlot },
        },
        nextRunAt: overrideRunAt,
        monitorState: {
          lastOutputDigest: "0123456789abcdef",
          lastOutputPreview: "Healthy",
          lastChanged: true,
          lastChangedAt: 1000,
          lastCheckedAt: 2000,
          stopConditionMatches: 1,
        },
      })
      await schedulerDb.createTask(task)

      const stored = await schedulerDb.getTask(task.id)
      expect(stored?.trigger.excludedDates).toEqual(["2026-10-01"])
      expect(stored?.trigger.nextRunOverride?.runAt).toEqual(overrideRunAt)
      expect(stored?.trigger.nextRunOverride?.replacesSlot).toEqual(replacesSlot)
      expect(stored?.monitorState).toEqual(task.monitorState)

      const following = new Date("2026-10-06T09:00:00.000Z")
      const claimed = await schedulerDb.claimTaskSlot(task.id, overrideRunAt, following)
      expect(claimed?.nextRunAt).toEqual(following)
      expect(claimed?.trigger.nextRunOverride).toBeUndefined()
    })

    it("does not upsert a deleted task from an in-flight update", async () => {
      const task = createMockTask({ id: "deleted-update" })
      await schedulerDb.createTask(task)
      await schedulerDb.deleteTask(task.id)
      await schedulerDb.updateTask({ ...task, runCount: 1 })
      expect(await schedulerDb.getTask(task.id)).toBeNull()
    })

    it("patches promotion atomically without replacing live task fields", async () => {
      const task = createMockTask({
        id: "promotion-patch",
        status: "paused",
        runCount: 3,
        nextRunAt: new Date(Date.now() + 60_000),
      })
      await schedulerDb.createTask(task)
      const promotion = { systemTaskId: "os-1", token: "token", promotedAt: new Date() }
      expect(await schedulerDb.setTaskPromotion(task.id, promotion, () => true)).toMatchObject({
        status: "paused",
        runCount: 3,
        nextRunAt: task.nextRunAt,
        promotion,
      })
      expect(await schedulerDb.setTaskPromotion(task.id, undefined, () => false)).toBeNull()
      expect((await schedulerDb.getTask(task.id))?.promotion).toEqual(promotion)
      await schedulerDb.deleteTask(task.id)
      expect(await schedulerDb.setTaskPromotion(task.id, promotion, () => true)).toBeNull()
      expect(await schedulerDb.getTask(task.id)).toBeNull()
    })

    it("admits only one competing promotion and preserves a replacement during cleanup", async () => {
      const task = createMockTask({ id: "promotion-compete" })
      await schedulerDb.createTask(task)
      const a = { systemTaskId: "os-a", token: "a", promotedAt: new Date() }
      const b = { systemTaskId: "os-b", token: "b", promotedAt: new Date() }
      const results = await Promise.all([
        schedulerDb.setTaskPromotion(task.id, a, (t) => !t.promotion),
        schedulerDb.setTaskPromotion(task.id, b, (t) => !t.promotion),
      ])
      expect(results.filter(Boolean)).toHaveLength(1)
      const winner = (await schedulerDb.getTask(task.id))!.promotion!
      expect(
        await schedulerDb.setTaskPromotion(
          task.id,
          undefined,
          (t) => t.promotion?.systemTaskId !== winner.systemTaskId
        )
      ).toBeNull()
      expect((await schedulerDb.getTask(task.id))?.promotion).toEqual(winner)
    })

    it("should update a task", async () => {
      const task = createMockTask({ id: "test-task-2" })
      await schedulerDb.createTask(task)

      const updated = { ...task, name: "Updated Task", updatedAt: new Date() }
      await schedulerDb.updateTask(updated)

      const retrieved = await schedulerDb.getTask("test-task-2")
      expect(retrieved!.name).toBe("Updated Task")
    })

    it("does not turn task or nested config keys into Dexie paths", async () => {
      const task = createMockTask({
        id: "key-path-task",
        createdBy: { kind: "plugin", pluginId: "scheduler-plugin" },
      })
      await schedulerDb.createTask(task)
      const config = { ...task.config, "permissions.mode": "allow" }
      await schedulerDb.updateTask({
        ...task,
        name: "Renamed",
        config,
        "createdBy.kind": "user",
        "owner.hostId": "attacker",
        "config.maxRetries": 999,
      } as ScheduledTask)

      const stored = await schedulerDb.getTask(task.id)
      expect(stored?.name).toBe("Renamed")
      expect(stored?.createdBy).toEqual(task.createdBy)
      expect(stored?.owner).toBeUndefined()
      expect(stored?.config).toEqual({ ...config, overlapPolicy: "skip" })
      expect(stored?.config).not.toHaveProperty("permissions")
      expect(Object.keys((await getDb().scheduledTasks.get(task.id)) ?? {})).toEqual(
        expect.not.arrayContaining(["createdBy.kind", "owner.hostId", "config.maxRetries"])
      )
    })

    it("does not claim or mutate a corrupt task, or expose corrupt history", async () => {
      const when = new Date()
      const task = createMockTask({ nextRunAt: when })
      await schedulerDb.createTask(task)
      await getDb().scheduledTasks.update(task.id, { config: "{" })
      expect(await schedulerDb.getTask(task.id)).toBeNull()
      expect(await schedulerDb.claimTaskSlot(task.id, when)).toBeNull()
      expect(await schedulerDb.advanceTaskSchedule(task.id, when, undefined)).toBeNull()
      expect((await getDb().scheduledTasks.get(task.id))?.runCount).toBe(0)
      const execution = createMockExecution(task.id)
      await schedulerDb.createExecution(execution)
      await getDb().scheduledTaskRuns.update(execution.id, { logs: "{" })
      expect(await schedulerDb.getExecution(execution.id)).toBeNull()
    })
    it("atomically claims a schedule slot only once, reserves runCount, and advances nextRunAt", async () => {
      const expectedRunAt = new Date("2026-07-25T09:00:00.000Z")
      const nextRunAt = new Date("2026-07-25T10:00:00.000Z")
      const task = createMockTask({
        id: "claim-once",
        nextRunAt: expectedRunAt,
      })
      await schedulerDb.createTask(task)

      const [first, second] = await Promise.all([
        schedulerDb.claimTaskSlot(task.id, expectedRunAt, nextRunAt),
        schedulerDb.claimTaskSlot(task.id, expectedRunAt, nextRunAt),
      ])

      expect([first, second].filter(Boolean)).toHaveLength(1)
      expect(await schedulerDb.getTask(task.id)).toEqual(
        expect.objectContaining({ nextRunAt, runCount: 1 })
      )
    })

    it.each(["schedule", "catch-up"] as const)(
      "T010/T028 cannot buffer or admit a replaced %s claim",
      async (triggerSource) => {
        const scheduledFor = new Date()
        const task = createMockTask({ id: "same-slot", nextRunAt: scheduledFor })
        await schedulerDb.createTask(task)
        const execution = createMockExecution(task.id, {
          id: "occurrence",
          runRevision: "old",
          triggerSource,
          scheduledFor,
          status: "pending",
          completedAt: undefined,
        })
        const claimed = await schedulerDb.claimTaskSlot(task.id, scheduledFor, undefined, {
          executionId: execution.id,
          triggerSource,
          runRevision: "current",
        })
        expect(claimed).not.toBeNull()
        await expect(
          schedulerDb.recordBufferedStart(execution, undefined, claimed!)
        ).resolves.toBeNull()
        await expect(
          schedulerDb.createExecution(execution, {
            preDispatch: true,
            admission: { id: "late", task: claimed!, limit: 1, reserved: true },
          })
        ).rejects.toMatchObject({ name: "SchedulerStartWithdrawn" })
        const [{ pending }] = await schedulerDb.listTasksWithPendingStarts(task.id)
        expect(pending).toMatchObject([{ executionId: execution.id, runRevision: "current" }])
        expect(await schedulerDb.getTaskExecutions(task.id)).toEqual([])
      }
    )

    it("does not expose another slot after atomically reserving the final maxRuns budget", async () => {
      const expectedRunAt = new Date("2026-07-25T09:00:00.000Z")
      const nextRunAt = new Date("2026-07-25T09:00:00.100Z")
      const task = createMockTask({
        id: "claim-final-budget",
        nextRunAt: expectedRunAt,
        config: { ...createMockTask().config, maxRuns: 1, overlapPolicy: "allow" },
      })
      await schedulerDb.createTask(task)

      const claimed = await schedulerDb.claimTaskSlot(task.id, expectedRunAt, nextRunAt)

      expect(claimed).toEqual(expect.objectContaining({ runCount: 1, nextRunAt: undefined }))
      expect(await schedulerDb.getTask(task.id)).toEqual(
        expect.objectContaining({ runCount: 1, nextRunAt: undefined })
      )
    })

    it("does not claim a stale or paused schedule slot", async () => {
      const expectedRunAt = new Date("2026-07-25T09:00:00.000Z")
      await schedulerDb.createTask(
        createMockTask({
          id: "paused-claim",
          status: "paused",
          nextRunAt: expectedRunAt,
        })
      )

      await expect(schedulerDb.claimTaskSlot("paused-claim", expectedRunAt)).resolves.toBeNull()
      await expect(
        schedulerDb.claimTaskSlot("paused-claim", new Date("2026-07-25T08:00:00.000Z"))
      ).resolves.toBeNull()
    })

    it("advances a skipped backlog atomically while preserving current task state", async () => {
      const slot = new Date("2026-10-22T09:00:00Z")
      const future = new Date("2026-10-22T10:00:00Z")
      const task = createMockTask({
        id: "advance-current",
        nextRunAt: slot,
        runCount: 7,
        name: "User edit",
      })
      await schedulerDb.createTask(task)
      await expect(
        schedulerDb.advanceTaskSchedule(task.id, slot, future, "missed-run-skipped")
      ).resolves.toMatchObject({
        name: "User edit",
        runCount: 7,
        nextRunAt: future,
        lastTerminalReason: "missed-run-skipped",
      })
      await expect(schedulerDb.advanceTaskSchedule(task.id, slot, future)).resolves.toBeNull()
    })

    it("never recreates a deleted task or advances a paused task", async () => {
      const slot = new Date("2026-10-22T09:00:00Z")
      const future = new Date("2026-10-22T10:00:00Z")
      await expect(schedulerDb.advanceTaskSchedule("gone", slot, future)).resolves.toBeNull()
      const task = createMockTask({
        id: "paused-advance",
        status: "paused",
        nextRunAt: slot,
        runCount: 3,
      })
      await schedulerDb.createTask(task)
      await expect(schedulerDb.advanceTaskSchedule(task.id, slot, future)).resolves.toBeNull()
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: "paused",
        nextRunAt: slot,
        runCount: 3,
      })
    })

    it("expires only the current active slot and retains current task metadata", async () => {
      const slot = new Date("2026-10-22T09:00:00Z")
      const replacement = new Date("2026-10-22T10:00:00Z")
      const task = createMockTask({
        id: "expire-current",
        nextRunAt: slot,
        runCount: 4,
        name: "Latest title",
      })
      await schedulerDb.createTask(task)
      await expect(
        schedulerDb.advanceTaskSchedule(task.id, slot, undefined, "once-expired", "expired")
      ).resolves.toMatchObject({
        name: "Latest title",
        runCount: 4,
        status: "expired",
        nextRunAt: undefined,
        lastTerminalReason: "once-expired",
      })
      await schedulerDb.updateTask({ ...task, status: "active", nextRunAt: replacement })
      await expect(
        schedulerDb.advanceTaskSchedule(task.id, slot, undefined, "once-expired", "expired")
      ).resolves.toBeNull()
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: "active",
        nextRunAt: replacement,
      })
    })

    it.each(["runCount", "successCount", "failureCount"] as const)(
      "keeps a task and its executions when %s changes after the take-back snapshot",
      async (key) => {
        const expected = { runCount: 2, successCount: 1, failureCount: 0 }
        const task = createMockTask({ ...expected, [key]: expected[key] + 1 })
        await schedulerDb.createTask(task)
        await schedulerDb.createExecution(createMockExecution(task.id))
        await expect(schedulerDb.deleteTask(task.id, expected)).rejects.toThrow(
          /scheduled_task_ledger_changed/
        )
        expect(await schedulerDb.getTask(task.id)).toMatchObject({ [key]: expected[key] + 1 })
        expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(1)
        expect(await schedulerDb.deleteTask(task.id, task)).toBe(true)
      }
    )

    it("refuses a take-back deletion while a peer is still running the task", async () => {
      const task = createMockTask()
      await schedulerDb.createTask(task)
      await schedulerDb.createExecution(createMockExecution(task.id, { status: "running" }))
      await expect(schedulerDb.deleteTask(task.id, task)).rejects.toThrow(
        /scheduled_task_still_running/
      )
      expect(await schedulerDb.getTask(task.id)).not.toBeNull()
    })

    it("should delete a task and its executions", async () => {
      const task = createMockTask({ id: "test-task-3" })
      await schedulerDb.createTask(task)

      const execution = createMockExecution("test-task-3")
      await schedulerDb.createExecution(execution)

      const deleted = await schedulerDb.deleteTask("test-task-3")
      expect(deleted).toBe(true)

      const retrieved = await schedulerDb.getTask("test-task-3")
      expect(retrieved).toBeNull()

      const executions = await schedulerDb.getTaskExecutions("test-task-3")
      expect(executions.length).toBe(0)
    })

    it("should get all tasks", async () => {
      await schedulerDb.createTask(createMockTask({ id: "task-a" }))
      await schedulerDb.createTask(createMockTask({ id: "task-b" }))
      await schedulerDb.createTask(createMockTask({ id: "task-c" }))

      const tasks = await schedulerDb.getAllTasks()
      expect(tasks.length).toBe(3)
    })

    it("should get tasks by status", async () => {
      await schedulerDb.createTask(createMockTask({ id: "task-active", status: "active" }))
      await schedulerDb.createTask(createMockTask({ id: "task-paused", status: "paused" }))
      await schedulerDb.createTask(createMockTask({ id: "task-active-2", status: "active" }))

      const activeTasks = await schedulerDb.getTasksByStatus("active")
      expect(activeTasks.length).toBe(2)

      const pausedTasks = await schedulerDb.getTasksByStatus("paused")
      expect(pausedTasks.length).toBe(1)
    })

    it("round-trips who runs the task and where it came from (ADR-0224)", async () => {
      const owner = {
        kind: "remote-host" as const,
        hostId: "mini",
        hostLabel: "Mac mini",
        remoteItemId: "t-1",
        operationId: "op-1",
        movedAt: 5,
      }
      const provenance = { kind: "migration" as const, at: 7, operationId: "op-1" }
      const contactLease = { windowMs: 3_600_000, renewedAt: 7 }
      await schedulerDb.createTask(createMockTask({ id: "owned", owner, provenance, contactLease }))
      const back = await schedulerDb.getTask("owned")
      expect(back?.owner).toEqual(owner)
      expect(back?.provenance).toEqual(provenance)
      expect(back?.contactLease).toEqual(contactLease)
      // A row without either reads back as unpinned and authored here; a
      // damaged blob is dropped rather than stranding the task.
      await schedulerDb.createTask(createMockTask({ id: "plain-owner" }))
      expect((await schedulerDb.getTask("plain-owner"))?.owner).toBeUndefined()
      await getDb().scheduledTasks.update("owned", {
        owner: JSON.stringify({ kind: "remote-host" }),
        provenance: "{nope",
      })
      const damaged = await schedulerDb.getTask("owned")
      expect(damaged?.owner).toBeUndefined()
      expect(damaged?.provenance).toBeUndefined()
    })

    it.each([
      ["systemd", "Cognia_Daily-Job", "cognia_daily-job"],
      ["systemd", "cognia_weekly", "cognia_weekly"],
      ["systemd", "Cognia_Daily Job", "Cognia_Daily Job"],
      ["systemd", "Cognia_Daily/Job", "Cognia_Daily/Job"],
      ["systemd", "Cognia_Daily.timer", "Cognia_Daily.timer"],
      ["systemd", "COGNIA_Daily", "COGNIA_Daily"],
      ["windows", "Cognia_Daily-Job", "Cognia_Daily-Job"],
      ["launchd", "com.cognia.task.Cognia_Daily", "com.cognia.task.Cognia_Daily"],
    ])(
      "T090 reads legacy %s promotion %s using the registered ID",
      async (backend, id, expected) => {
        const promotion = { systemTaskId: id, backend, token: "bound", promotedAt: new Date(0) }
        await schedulerDb.createTask(createMockTask({ id: "legacy", status: "paused", promotion }))
        const stored = await getDb().scheduledTasks.get("legacy")
        const restored = { ...promotion, systemTaskId: expected }
        expect((await schedulerDb.getTask("legacy"))?.promotion).toEqual(restored)
        expect(await schedulerDb.getInactivePromotedTasks()).toMatchObject([
          { id: "legacy", promotion: restored },
        ])
        expect(JSON.parse(stored!.promotion!).systemTaskId).toBe(id)
        expect(await getDb().scheduledTasks.get("legacy")).toEqual(stored)
      }
    )

    it("round-trips the OS promotion record", async () => {
      const promotedAt = new Date("2026-08-16T10:00:00Z")
      await schedulerDb.createTask(
        createMockTask({
          id: "promoted",
          promotion: { systemTaskId: "sys-1", token: "tok", promotedAt, backend: "launchd" },
        })
      )
      const back = await schedulerDb.getTask("promoted")
      expect(back?.promotion).toEqual({
        systemTaskId: "sys-1",
        token: "tok",
        promotedAt,
        backend: "launchd",
      })
      // A row without a promotion deserializes to undefined; a corrupt blob is dropped.
      await schedulerDb.createTask(createMockTask({ id: "plain" }))
      expect((await schedulerDb.getTask("plain"))?.promotion).toBeUndefined()
      await getDb().scheduledTasks.update("plain", { promotion: "{not json" })
      expect((await schedulerDb.getTask("plain"))?.promotion).toBeUndefined()
      await getDb().scheduledTasks.update("plain", {
        promotion: JSON.stringify({ systemTaskId: 1 }),
      })
      expect((await schedulerDb.getTask("plain"))?.promotion).toBeUndefined()
      await getDb().scheduledTasks.update("plain", {
        promotion: JSON.stringify({ systemTaskId: "s", token: "t", promotedAt: "garbage" }),
      })
      expect((await schedulerDb.getTask("plain"))?.promotion?.promotedAt).toEqual(new Date(0))
    })

    it("should get tasks by type across statuses", async () => {
      await schedulerDb.createTask(createMockTask({ id: "sync-a", type: "sync", status: "active" }))
      await schedulerDb.createTask(createMockTask({ id: "sync-b", type: "sync", status: "paused" }))
      await schedulerDb.createTask(createMockTask({ id: "chat-a", type: "chat", status: "active" }))

      const syncTasks = await schedulerDb.getTasksByType("sync")
      expect(syncTasks.map((t) => t.id).sort()).toEqual(["sync-a", "sync-b"])
      expect(await schedulerDb.getTasksByType("ai-generation")).toEqual([])
    })

    it("queries active event tasks through the persisted compound index", async () => {
      await Promise.all([
        schedulerDb.createTask(
          createMockTask({
            id: "event-alpha",
            trigger: { type: "event", eventType: "alpha" },
          })
        ),
        schedulerDb.createTask(
          createMockTask({
            id: "event-beta",
            trigger: { type: "event", eventType: "beta" },
          })
        ),
        schedulerDb.createTask(
          createMockTask({
            id: "event-paused",
            status: "paused",
            trigger: { type: "event", eventType: "alpha" },
          })
        ),
        schedulerDb.createTask(createMockTask({ id: "cron-active" })),
      ])

      expect(getDb().scheduledTasks.schema.idxByName["[status+eventType]"]).toBeDefined()
      await expect(schedulerDb.getActiveEventTasks("alpha")).resolves.toEqual([
        expect.objectContaining({ id: "event-alpha" }),
      ])
      expect((await schedulerDb.getActiveEventTasks()).map((task) => task.id).sort()).toEqual([
        "event-alpha",
        "event-beta",
      ])
    })

    it("should get overdue active tasks via the [status+nextRunAt] index", async () => {
      const now = new Date()
      await schedulerDb.createTask(
        createMockTask({
          id: "task-overdue",
          status: "active",
          nextRunAt: new Date(now.getTime() - 60_000),
        })
      )
      await schedulerDb.createTask(
        createMockTask({
          id: "task-future",
          status: "active",
          nextRunAt: new Date(now.getTime() + 60_000),
        })
      )
      await schedulerDb.createTask(
        createMockTask({
          id: "task-no-next-run",
          status: "active",
          nextRunAt: undefined,
        })
      )
      await schedulerDb.createTask(
        createMockTask({
          id: "task-paused-overdue",
          status: "paused",
          nextRunAt: new Date(now.getTime() - 60_000),
        })
      )

      const overdue = await schedulerDb.getOverdueActiveTasks(now)
      expect(overdue.map((t) => t.id)).toEqual(["task-overdue"])
    })

    it("should filter tasks by multiple criteria", async () => {
      await schedulerDb.createTask(
        createMockTask({
          id: "task-1",
          type: "workflow",
          status: "active",
          tags: ["important", "daily"],
        })
      )
      await schedulerDb.createTask(
        createMockTask({
          id: "task-2",
          type: "agent",
          status: "active",
          tags: ["weekly"],
        })
      )
      await schedulerDb.createTask(
        createMockTask({
          id: "task-3",
          type: "workflow",
          status: "paused",
          tags: ["important"],
        })
      )

      // Filter by type
      const workflowTasks = await schedulerDb.getFilteredTasks({ types: ["workflow"] })
      expect(workflowTasks.length).toBe(2)

      // Filter by status
      const activeTasks = await schedulerDb.getFilteredTasks({ statuses: ["active"] })
      expect(activeTasks.length).toBe(2)

      // Filter by tags
      const importantTasks = await schedulerDb.getFilteredTasks({ tags: ["important"] })
      expect(importantTasks.length).toBe(2)
    })

    it("reads only the rows that the status and type indexes leave", async () => {
      const create = (id: string, overrides: Partial<ScheduledTask>) =>
        schedulerDb.createTask(createMockTask({ id, name: id, ...overrides }))
      await create("chat-active", { type: "chat", status: "active", description: "Morning digest" })
      await create("chat-paused", { type: "chat", status: "paused", projectId: "elsewhere" })
      await create("goal-active", { type: "goal", status: "active", projectId: "here" })
      await create("goal-paused", { type: "goal", status: "paused", projectId: "here" })
      const { scheduledTasks } = getDb()
      const read: string[] = []
      const note = (row: { id: string }) => {
        read.push(row.id)
        return row
      }
      scheduledTasks.hook("reading", note)
      const filtered = async (filter: Parameters<typeof schedulerDb.getFilteredTasks>[0]) => {
        read.length = 0
        const ids = (await schedulerDb.getFilteredTasks(filter)).map((task) => task.id).sort()
        return { ids, read: [...new Set(read)].sort() }
      }
      try {
        const only = (...ids: string[]) => ({ ids, read: ids })
        expect(await filtered({ statuses: ["paused"], types: ["chat"] })).toEqual(
          only("chat-paused")
        )
        expect(await filtered({ types: ["chat"] })).toEqual(only("chat-active", "chat-paused"))
        expect(await filtered({ statuses: ["active"] })).toEqual(only("chat-active", "goal-active"))
        expect(await filtered({ search: "DIGEST", types: ["chat"] })).toEqual({
          ids: ["chat-active"],
          read: ["chat-active", "chat-paused"],
        })
        // A task without a workspace belongs to every one of them.
        expect((await filtered({ projectId: "here" })).ids).toEqual([
          "chat-active",
          "goal-active",
          "goal-paused",
        ])
      } finally {
        scheduledTasks.hook("reading").unsubscribe(note)
      }
    })
  })

  describe("Execution Operations", () => {
    it("cannot revive a deleted execution on an old progress update, including after recreation", async () => {
      const task = createMockTask()
      const run = createMockExecution(task.id, { status: "running" })
      await schedulerDb.createTask(task)
      await schedulerDb.createExecution(run)
      await schedulerDb.deleteTask(task.id)
      expect(await schedulerDb.updateExecution(run)).toBe(false)
      await schedulerDb.createTask(task)
      expect(await schedulerDb.updateExecution(run)).toBe(false)
      expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(0)
    })

    it("rejects a different execution or stale progress after settlement", async () => {
      const task = createMockTask()
      const run = createMockExecution(task.id)
      await schedulerDb.createTask(task)
      await schedulerDb.createExecution(run)
      expect(await schedulerDb.updateExecution({ ...run, startedAt: new Date(1) })).toBe(false)
      expect(await schedulerDb.updateExecution({ ...run, status: "running" })).toBe(false)
      expect(await schedulerDb.getExecution(run.id)).toMatchObject({
        status: "completed",
        startedAt: run.startedAt,
      })
    })

    it("should create and retrieve executions", async () => {
      const task = createMockTask({ id: "task-exec-test" })
      await schedulerDb.createTask(task)

      const execution = createMockExecution("task-exec-test", { id: "exec-1" })
      await schedulerDb.createExecution(execution)

      const executions = await schedulerDb.getTaskExecutions("task-exec-test")
      expect(executions.length).toBe(1)
      expect(executions[0].status).toBe("completed")
    })

    it("should update execution status", async () => {
      const task = createMockTask({ id: "task-exec-update" })
      await schedulerDb.createTask(task)

      const execution = createMockExecution("task-exec-update", {
        id: "exec-update",
        status: "running",
      })
      await schedulerDb.createExecution(execution)

      const updated = { ...execution, status: "completed" as const, completedAt: new Date() }
      await schedulerDb.updateExecution(updated)

      const retrieved = await schedulerDb.getExecution("exec-update")
      expect(retrieved!.status).toBe("completed")
    })

    it("round-trips an execution's phase timings", async () => {
      await schedulerDb.createTask(createMockTask({ id: "task-phases" }))
      const phases = [
        { name: "fire-delay" as const, startOffsetMs: -40, durationMs: 40 },
        {
          name: "environment-setup" as const,
          startOffsetMs: 12,
          durationMs: 3,
          outcome: "reused" as const,
        },
      ]
      await schedulerDb.createExecution(
        createMockExecution("task-phases", { id: "exec-phases", phases })
      )

      expect((await schedulerDb.getExecution("exec-phases"))?.phases).toEqual(phases)
    })

    it("omits phases on a run that measured none and drops unreadable entries", async () => {
      await schedulerDb.createTask(createMockTask({ id: "task-no-phases" }))
      await schedulerDb.createExecution(createMockExecution("task-no-phases", { id: "exec-none" }))
      expect(await schedulerDb.getExecution("exec-none")).not.toHaveProperty("phases")

      const row = await getDb().scheduledTaskRuns.get("exec-none")
      await getDb().scheduledTaskRuns.put({
        ...row!,
        phases: JSON.stringify([
          { name: "turn", startOffsetMs: 0, durationMs: 5 },
          { name: "not-a-phase", startOffsetMs: 0, durationMs: 1 },
          { name: "session", startOffsetMs: "x", durationMs: 1 },
        ]),
      })
      expect((await schedulerDb.getExecution("exec-none"))?.phases).toEqual([
        { name: "turn", startOffsetMs: 0, durationMs: 5 },
      ])

      await getDb().scheduledTaskRuns.put({ ...row!, phases: "{not json" })
      const garbled = await schedulerDb.getExecution("exec-none")
      expect(garbled).not.toBeNull()
      expect(garbled).not.toHaveProperty("phases")
    })

    it("should get recent executions", async () => {
      const task = createMockTask({ id: "task-recent" })
      await schedulerDb.createTask(task)

      for (let i = 0; i < 5; i++) {
        await schedulerDb.createExecution(
          createMockExecution("task-recent", {
            id: `exec-${i}`,
            startedAt: new Date(Date.now() - i * 1000),
          })
        )
      }

      const recent = await schedulerDb.getRecentExecutions(3)
      expect(recent.length).toBe(3)
    })

    it("filters before limiting recent executions for a scheduler source", async () => {
      for (let i = 0; i < 3; i++) {
        await schedulerDb.createExecution(
          createMockExecution("app-task", {
            id: `app-exec-${i}`,
            taskType: "chat",
            startedAt: new Date(2_000 + i),
          })
        )
      }
      await schedulerDb.createExecution(
        createMockExecution("plugin-task", {
          id: "plugin-exec",
          taskType: "plugin",
          startedAt: new Date(1_000),
        })
      )

      const recent = await schedulerDb.getRecentExecutionsMatching(
        (taskType) => taskType === "plugin",
        1
      )
      expect(recent.map((execution) => execution.id)).toEqual(["plugin-exec"])
    })

    it("keeps unfinished rows and receipts through history retention", async () => {
      const task = createMockTask({ id: "active-history" })
      await schedulerDb.createTask(task)
      const startedAt = new Date(Date.now() - 31 * 86400000)
      for (const status of ["completed", "pending", "running", "cancelled"] as const) {
        await schedulerDb.createExecution(
          createMockExecution(task.id, { id: status, status, startedAt, completedAt: undefined })
        )
      }
      await getDb().scheduledTaskRuns.delete("pending")
      expect(await schedulerDb.cleanupOldExecutions(30)).toBe(2)
      expect(await schedulerDb.listLiveTaskExecutionIds(task.id)).toContain("running")
      const runs = await schedulerDb.getTaskExecutions(task.id)
      expect(runs.map((row) => row.id).sort()).toEqual(["pending", "running"])
    })

    it("should cleanup old executions", async () => {
      const task = createMockTask({ id: "task-cleanup" })
      await schedulerDb.createTask(task)

      // Create old execution
      const oldDate = new Date()
      oldDate.setDate(oldDate.getDate() - 10)
      await schedulerDb.createExecution(
        createMockExecution("task-cleanup", {
          id: "old-exec",
          startedAt: oldDate,
        })
      )

      // Create recent execution
      await schedulerDb.createExecution(
        createMockExecution("task-cleanup", {
          id: "recent-exec",
          startedAt: new Date(),
        })
      )

      const deleted = await schedulerDb.cleanupOldExecutions(5)
      expect(deleted).toBe(1)

      const remaining = await schedulerDb.getTaskExecutions("task-cleanup")
      expect(remaining.length).toBe(1)
      expect(remaining[0].id).toBe("recent-exec")
    })

    it("interruptStaleExecutions cancels orphaned running/pending rows and leaves terminal ones", async () => {
      await schedulerDb.createExecution(
        createMockExecution("task-boot", { id: "run-1", status: "running", completedAt: undefined })
      )
      await schedulerDb.createExecution(
        createMockExecution("task-boot", {
          id: "pend-1",
          status: "pending",
          completedAt: undefined,
        })
      )
      await schedulerDb.createExecution(
        createMockExecution("task-boot", { id: "done-1", status: "completed" })
      )

      const reconciled = await schedulerDb.interruptStaleExecutions()
      expect(reconciled).toBe(2)

      const run = await schedulerDb.getExecution("run-1")
      const pend = await schedulerDb.getExecution("pend-1")
      const done = await schedulerDb.getExecution("done-1")
      expect(run!.status).toBe("cancelled")
      expect(run!.terminalReason).toBe("interrupted-on-restart")
      expect(run!.completedAt).toBeInstanceOf(Date)
      expect(pend!.status).toBe("cancelled")
      // A terminal row is never touched.
      expect(done!.status).toBe("completed")
    })

    it("says after a restart that an instruction that was sent may have been acted on", async () => {
      const task = createMockTask({ id: "task-sent" })
      await schedulerDb.createTask(task)
      const running = createMockExecution(task.id, {
        id: "run-sent",
        status: "running",
        completedAt: undefined,
      })
      await schedulerDb.createExecution(running)
      const kept = { sessionId: "s1", promptSent: true }
      expect(await schedulerDb.checkpointExecution(running, kept)).toBe(true)

      expect(await schedulerDb.interruptStaleExecutions()).toBe(1)
      const uncertain = { status: "cancelled", terminalReason: "delivery-uncertain" }
      expect(await schedulerDb.getExecution("run-sent")).toMatchObject({
        ...uncertain,
        output: kept,
      })
    })

    it("keeps that mark on a Host whose run rows start empty", async () => {
      const task = createMockTask({ id: "task-sent-host" })
      await schedulerDb.createTask(task)
      const running = createMockExecution(task.id, {
        id: "run-sent-host",
        status: "running",
        completedAt: undefined,
      })
      await schedulerDb.createExecution(running)
      await schedulerDb.checkpointExecution(running, { sessionId: "s1", promptSent: true })
      await getDb().scheduledTaskRuns.clear()

      expect(await schedulerDb.interruptStaleExecutions()).toBe(1)
      const receipts = JSON.parse(
        (await getDb().scheduledTasks.get(task.id))!.recentRunReceipts!
      ) as Array<Record<string, unknown>>
      expect(receipts).toEqual([
        expect.objectContaining({
          id: "run-sent-host",
          terminalReason: "delivery-uncertain",
          output: { promptSent: true },
        }),
      ])
    })

    it("interruptStaleExecutions is a no-op when nothing is running", async () => {
      await schedulerDb.createExecution(
        createMockExecution("task-boot", { id: "done-2", status: "completed" })
      )
      expect(await schedulerDb.interruptStaleExecutions()).toBe(0)
    })

    it("interruptStaleExecutions preserves durable queued placeholders while cancelling orphaned running rows (F04)", async () => {
      const task = createMockTask({ id: "task-durable-q" })
      await schedulerDb.createTask(task)
      const now = new Date()
      await schedulerDb.createExecution(
        createMockExecution(task.id, {
          id: "run-orphan",
          status: "running",
          completedAt: undefined,
        })
      )
      await schedulerDb.recordBufferedStart(
        createMockExecution(task.id, {
          id: "queued-durable",
          status: "pending",
          completedAt: undefined,
        }),
        {
          kind: "queued",
          executionId: "queued-durable",
          triggerSource: "run-now",
          queuedAt: now,
          expiresAt: new Date(now.getTime() + 60_000),
        }
      )

      const reconciled = await schedulerDb.interruptStaleExecutions()
      expect(reconciled).toBe(1)
      expect(await schedulerDb.getExecution("run-orphan")).toMatchObject({
        status: "cancelled",
        terminalReason: "interrupted-on-restart",
      })
      expect(await schedulerDb.getExecution("queued-durable")).toMatchObject({
        status: "pending",
      })
    })
  })

  describe("Statistics", () => {
    it("should calculate task statistics", async () => {
      await schedulerDb.createTask(
        createMockTask({
          id: "stat-task-1",
          status: "active",
          successCount: 10,
          failureCount: 2,
        })
      )
      await schedulerDb.createTask(
        createMockTask({
          id: "stat-task-2",
          status: "paused",
          successCount: 5,
          failureCount: 1,
        })
      )

      await schedulerDb.createExecution(
        createMockExecution("stat-task-1", {
          id: "stat-exec-1",
          status: "completed",
          duration: 1000,
        })
      )
      await schedulerDb.createExecution(
        createMockExecution("stat-task-1", {
          id: "stat-exec-2",
          status: "failed",
          duration: 500,
        })
      )

      const stats = await schedulerDb.getStatistics()
      expect(stats.totalTasks).toBe(2)
      expect(stats.activeTasks).toBe(1)
      expect(stats.pausedTasks).toBe(1)
      expect(stats.totalExecutions).toBe(2)
      expect(stats.successfulExecutions).toBe(1)
      expect(stats.failedExecutions).toBe(1)
    })
  })

  describe("Serialization", () => {
    it("round-trips task creator provenance", async () => {
      await schedulerDb.createTask(
        createMockTask({
          id: "agent-created",
          createdBy: { kind: "agent", sessionId: "session-1" },
        })
      )
      expect((await schedulerDb.getTask("agent-created"))?.createdBy).toEqual({
        kind: "agent",
        sessionId: "session-1",
      })
    })

    it("should correctly serialize and deserialize dates", async () => {
      const now = new Date()
      const task = createMockTask({
        id: "date-test",
        lastRunAt: now,
        nextRunAt: new Date(now.getTime() + 3600000),
        trigger: {
          type: "once",
          runAt: new Date(now.getTime() + 7200000),
        },
      })

      await schedulerDb.createTask(task)
      const retrieved = await schedulerDb.getTask("date-test")

      expect(retrieved!.lastRunAt instanceof Date).toBe(true)
      expect(retrieved!.nextRunAt instanceof Date).toBe(true)
      expect(retrieved!.trigger.runAt instanceof Date).toBe(true)
    })

    it("should correctly serialize and deserialize execution logs", async () => {
      const task = createMockTask({ id: "log-test" })
      await schedulerDb.createTask(task)

      const execution = createMockExecution("log-test", {
        id: "log-exec",
        logs: [
          { id: "log-1", timestamp: new Date(), level: "info", message: "Started" },
          {
            id: "log-2",
            timestamp: new Date(),
            level: "error",
            message: "Failed",
            data: { code: 500 },
          },
        ],
      })

      await schedulerDb.createExecution(execution)
      const retrieved = await schedulerDb.getExecution("log-exec")

      expect(retrieved!.logs.length).toBe(2)
      expect(retrieved!.logs[0].timestamp instanceof Date).toBe(true)
      expect(retrieved!.logs[1].data).toEqual({ code: 500 })
    })

    it("round-trips tasks without payload and keeps them queryable", async () => {
      const nextRunAt = new Date(Date.now() + 60_000)
      const task = createMockTask({
        id: "optional-payload-task",
        payload: undefined,
        nextRunAt,
        trigger: { type: "interval", intervalMs: 60_000 },
      })
      await schedulerDb.createTask(task)

      const retrieved = await schedulerDb.getTask("optional-payload-task")
      expect(retrieved).toEqual(
        expect.objectContaining({
          id: "optional-payload-task",
          payload: undefined,
        })
      )

      const upcoming = await schedulerDb.getUpcomingTasks(10)
      expect(upcoming.map((item) => item.id)).toContain("optional-payload-task")
    })

    it("should persist structured terminal metadata for tasks and executions", async () => {
      const task = createMockTask({
        id: "terminal-meta-task",
        lastTerminalReason: "missed-run-skipped",
        lastTerminalAt: new Date(),
      })
      await schedulerDb.createTask(task)

      const execution = createMockExecution("terminal-meta-task", {
        id: "terminal-meta-exec",
        triggerSource: "catch-up",
        scheduledFor: new Date(Date.now() - 60000),
        terminalReason: "missed-run-skipped",
        retryScheduledAt: new Date(),
      })
      await schedulerDb.createExecution(execution)

      const retrievedTask = await schedulerDb.getTask("terminal-meta-task")
      const retrievedExecution = await schedulerDb.getExecution("terminal-meta-exec")

      expect(retrievedTask?.lastTerminalReason).toBe("missed-run-skipped")
      expect(retrievedTask?.lastTerminalAt instanceof Date).toBe(true)
      expect(retrievedExecution?.triggerSource).toBe("catch-up")
      expect(retrievedExecution?.terminalReason).toBe("missed-run-skipped")
      expect(retrievedExecution?.scheduledFor instanceof Date).toBe(true)
      expect(retrievedExecution?.retryScheduledAt instanceof Date).toBe(true)
    })

    it("round-trips lifecycle, chain, and policy fields", async () => {
      const endAt = new Date(Date.now() + 86_400_000)
      const task = createMockTask({
        id: "policy-roundtrip",
        endAt,
        onSuccessTaskIds: ["next-1", "next-2"],
        onFailureTaskIds: ["cleanup-1"],
        consecutiveFailures: 2,
        humanRevision: 3,
        config: {
          timeout: 1000,
          maxRetries: 0,
          retryDelay: 100,
          runMissedOnStartup: false,
          overlapPolicy: "queue-all",
          maxQueueSize: 5,
          maxRuns: 20,
          pauseAfterConsecutiveFailures: 3,
          catchupWindowMs: 3_600_000,
        },
        trigger: { type: "interval", intervalMs: 60_000, jitterMs: 2_000 },
      })

      await schedulerDb.createTask(task)
      const retrieved = await schedulerDb.getTask("policy-roundtrip")

      expect(retrieved?.endAt?.toISOString()).toBe(endAt.toISOString())
      expect(retrieved?.onSuccessTaskIds).toEqual(["next-1", "next-2"])
      expect(retrieved?.onFailureTaskIds).toEqual(["cleanup-1"])
      expect(retrieved?.consecutiveFailures).toBe(2)
      expect(retrieved?.humanRevision).toBe(3)
      expect(retrieved?.config.overlapPolicy).toBe("queue-all")
      expect(retrieved?.config.maxQueueSize).toBe(5)
      expect(retrieved?.config.maxRuns).toBe(20)
      expect(retrieved?.config.pauseAfterConsecutiveFailures).toBe(3)
      expect(retrieved?.config.catchupWindowMs).toBe(3_600_000)
      expect(retrieved?.trigger.jitterMs).toBe(2_000)
    })

    it("leaves optional new fields undefined when unset", async () => {
      await schedulerDb.createTask(createMockTask({ id: "no-new-fields" }))
      const retrieved = await schedulerDb.getTask("no-new-fields")

      expect(retrieved?.endAt).toBeUndefined()
      expect(retrieved?.onSuccessTaskIds).toBeUndefined()
      expect(retrieved?.onFailureTaskIds).toBeUndefined()
      expect(retrieved?.consecutiveFailures).toBeUndefined()
      expect(retrieved?.humanRevision).toBeUndefined()
    })
  })

  describe("overlapPolicy load-time migration", () => {
    it("derives 'allow' from legacy allowConcurrent: true", async () => {
      const task = createMockTask({ id: "legacy-allow" })
      task.config.allowConcurrent = true
      delete task.config.overlapPolicy
      await schedulerDb.createTask(task)

      const retrieved = await schedulerDb.getTask("legacy-allow")
      expect(retrieved?.config.overlapPolicy).toBe("allow")
    })

    it("derives 'skip' from legacy allowConcurrent: false", async () => {
      const task = createMockTask({ id: "legacy-skip" })
      task.config.allowConcurrent = false
      delete task.config.overlapPolicy
      await schedulerDb.createTask(task)

      const retrieved = await schedulerDb.getTask("legacy-skip")
      expect(retrieved?.config.overlapPolicy).toBe("skip")
    })

    it("never clobbers an explicit overlapPolicy (idempotent)", async () => {
      const task = createMockTask({ id: "explicit-policy" })
      task.config.allowConcurrent = true
      task.config.overlapPolicy = "cancel-previous"
      await schedulerDb.createTask(task)

      const retrieved = await schedulerDb.getTask("explicit-policy")
      expect(retrieved?.config.overlapPolicy).toBe("cancel-previous")

      // Re-persist and re-read: still untouched.
      await schedulerDb.updateTask(retrieved!)
      const again = await schedulerDb.getTask("explicit-policy")
      expect(again?.config.overlapPolicy).toBe("cancel-previous")
    })
  })

  // Third axis of the intentional-dormancy label (Working Rule 7): the type
  // documents the exemption, the headless snapshot source consumes it, and this
  // pins it. `tasks` MUST stay persistable — dropping it is what made a
  // restarted `cognia serve` brain reboot with an empty schedule.
  describe("headless snapshot exclusions", () => {
    it("excludes only the run history, never the schedule itself", () => {
      expect(SCHEDULER_SNAPSHOT_EXCLUDED_TABLES).toEqual(["scheduledTaskRuns"])
      expect(SCHEDULER_SNAPSHOT_EXCLUDED_TABLES).not.toContain("scheduledTasks")
    })

    it("names every excluded table as a real table on the account database", () => {
      const declared = getDb().tables.map((table) => table.name)
      for (const excluded of SCHEDULER_SNAPSHOT_EXCLUDED_TABLES) {
        expect(declared).toContain(excluded)
      }
    })

    it("resolves compact run receipts and pending starts after scheduledTaskRuns is cleared (A5)", async () => {
      const task = createMockTask({ id: "headless-receipt-task", name: "Nightly audit" })
      await schedulerDb.createTask(task)
      const doneExec = createMockExecution(task.id, {
        id: "exec-done",
        status: "running",
      })
      await schedulerDb.createExecution(doneExec)
      await schedulerDb.updateExecution({
        ...doneExec,
        status: "completed",
        terminalReason: "completed",
        completedAt: new Date("2026-12-11T00:05:00.000Z"),
        duration: 5000,
      })

      const interruptedExec = createMockExecution(task.id, {
        id: "exec-inflight",
        status: "running",
      })
      await schedulerDb.createExecution(interruptedExec)

      const queuedExec = createMockExecution(task.id, {
        id: "exec-queued",
        status: "pending",
      })
      await schedulerDb.recordBufferedStart(queuedExec, {
        kind: "queued",
        executionId: "exec-queued",
        triggerSource: "run-now",
        queuedAt: new Date("2026-12-11T00:06:00.000Z"),
        expiresAt: new Date("2026-12-11T01:06:00.000Z"),
      })

      // Simulate headless Brain restart where `scheduledTaskRuns` starts empty.
      await getDb().scheduledTaskRuns.clear()

      const reconciled = await schedulerDb.interruptStaleExecutions(
        new Date("2026-12-11T00:10:00.000Z")
      )
      expect(reconciled).toBe(1)

      expect(await schedulerDb.getExecution("exec-done")).toMatchObject({
        id: "exec-done",
        taskId: task.id,
        status: "completed",
        terminalReason: "completed",
        duration: 5000,
      })
      expect(await schedulerDb.getExecution("exec-inflight")).toMatchObject({
        id: "exec-inflight",
        status: "cancelled",
        terminalReason: "interrupted-on-restart",
      })
      // Unstarted queued entry is NOT treated as already executed by default,
      // but is queryable when `includePendingStarts: true` is requested.
      expect(await schedulerDb.getExecution("exec-queued")).toBeNull()
      expect(
        await schedulerDb.getExecution("exec-queued", { includePendingStarts: true })
      ).toMatchObject({
        id: "exec-queued",
        taskId: task.id,
        status: "pending",
        triggerSource: "run-now",
      })
      const listed = await schedulerDb.getTaskExecutions(task.id)
      expect(listed.map((row) => row.id)).toEqual(
        expect.arrayContaining(["exec-done", "exec-inflight"])
      )
    })

    it("T124 cold recovery reads receipts only on the task for that start", async () => {
      const task = createMockTask({ id: "requested" })
      for (const row of [task, createMockTask({ id: "other" })]) {
        await schedulerDb.createTask(row)
        await schedulerDb.createExecution(createMockExecution(row.id, { id: "recent-" + row.id }))
      }
      await getDb().scheduledTaskRuns.clear()
      const tasks = getDb().scheduledTasks
      const read = jest.fn((row: DBScheduledTask) => row)
      tasks.hook("reading", read)
      try {
        expect(await schedulerDb.hasDispatchedExecution("recent-requested", task.id)).toBe(true)
        expect(await schedulerDb.hasDispatchedExecution("missing", task.id)).toBe(false)
        expect(await schedulerDb.hasDispatchedExecution("recent-other", task.id)).toBe(false)
        expect(new Set(read.mock.calls.map(([row]) => row.id))).toEqual(new Set([task.id]))
      } finally {
        tasks.hook("reading").unsubscribe(read)
      }
    })

    it("T124 reads no completed history during admission or overlap checks", async () => {
      const task = createMockTask()
      await schedulerDb.createTask(task)
      const runs = getDb().scheduledTaskRuns
      const timestamp = new Date().toISOString()
      await runs.bulkAdd(
        Array.from({ length: 512 }, (_, i) => ({
          id: "done-" + i,
          taskId: task.id,
          taskName: task.name,
          taskType: task.type,
          status: "completed",
          retryAttempt: 0,
          startedAt: timestamp,
          completedAt: timestamp,
          logs: "[]",
        }))
      )
      const read = jest.fn((row: DBTaskExecution) => row)
      runs.hook("reading", read)
      try {
        expect(await schedulerDb.listLiveTaskExecutionIds(task.id)).toEqual([])
        const run = createMockExecution(task.id, {
          id: "live",
          status: "running",
          completedAt: undefined,
        })
        await schedulerDb.createExclusiveExecution(run)
        expect(await schedulerDb.listLiveTaskExecutionIds(task.id)).toEqual(["live"])
        await expect(
          schedulerDb.createExclusiveExecution({ ...run, id: "blocked" })
        ).rejects.toMatchObject({
          name: "SchedulerOverlapConflictError",
        })
        const ids = read.mock.calls.flatMap(([row]) => (row ? [row.id] : []))
        expect(new Set(ids)).toEqual(new Set(["live"]))
      } finally {
        runs.hook("reading").unsubscribe(read)
      }
    })

    it("refuses concurrent exclusive execution inserts for the same task across instances (A11)", async () => {
      const task = createMockTask({ id: "exclusive-task" })
      await schedulerDb.createTask(task)
      await schedulerDb.createExclusiveExecution(
        createMockExecution(task.id, { id: "live-1", status: "running", startedAt: new Date() })
      )
      expect(await schedulerDb.listLiveTaskExecutionIds(task.id, 60_000)).toEqual(["live-1"])
      await expect(
        schedulerDb.createExclusiveExecution(
          createMockExecution(task.id, { id: "live-2", status: "running", startedAt: new Date() }),
          { maxLiveAgeMs: 60_000 }
        )
      ).rejects.toMatchObject({ name: "SchedulerOverlapConflictError" })

      // R-13 (A11): a crashed peer's stale row older than maxLiveAgeMs must not permanently DoS skip.
      const staleTask = createMockTask({ id: "stale-exclusive-task" })
      await schedulerDb.createTask(staleTask)
      await schedulerDb.createExecution(
        createMockExecution(staleTask.id, {
          id: "crashed-old",
          status: "running",
          startedAt: new Date(Date.now() - 3_600_000),
        })
      )
      expect(await schedulerDb.listLiveTaskExecutionIds(staleTask.id, 60_000)).toEqual([])
      await expect(
        schedulerDb.createExclusiveExecution(
          createMockExecution(staleTask.id, {
            id: "fresh-run",
            status: "running",
            startedAt: new Date(),
          }),
          { maxLiveAgeMs: 60_000 }
        )
      ).resolves.toBeUndefined()
    })

    it.each(["delivered", "queued", "failed", "skipped", "partial", "unknown"] as const)(
      "round-trips %s through full history and compact receipts",
      async (status) => {
        const task = createMockTask({ id: "delivery-reader" })
        await schedulerDb.createTask(task)
        const execution = createMockExecution(task.id, {
          id: "event",
          status: "completed",
          delivery: {
            status,
            eventType: "complete",
            updatedAt: 1,
            channels: [
              {
                channel: "im",
                status: status === "partial" ? "failed" : status,
                eventType: "complete",
                attempts: 1,
                attemptedAt: 1,
                outboundJobId: "job",
              },
            ],
          },
        })
        await schedulerDb.createExecution(execution)
        for (const compact of [false, true]) {
          if (compact) await getDb().scheduledTaskRuns.clear()
          const reads = await Promise.all([
            schedulerDb.getExecution(execution.id),
            schedulerDb.getTaskExecutions(task.id),
            schedulerDb.getRecentExecutions(10),
            schedulerDb.getRecentExecutionsMatching(() => true, 10),
            schedulerDb.getExecutionsSinceMatching(() => true, "2020-01-01T00:00:00.000Z"),
          ])
          for (const read of reads)
            expect((Array.isArray(read) ? read[0] : read)?.delivery).toEqual(execution.delivery)
        }
      }
    )

    it("merges persisted receipts in source-filtered/windowed queries and preserves delivery summary (R-13 A5)", async () => {
      const task = createMockTask({ id: "receipt-delivery-task", type: "monitor" })
      await schedulerDb.createTask(task)
      const exec = createMockExecution(task.id, {
        id: "exec-with-delivery",
        taskType: "monitor",
        status: "completed",
        startedAt: new Date("2026-12-11T01:00:00.000Z"),
        delivery: {
          status: "partial",
          eventType: "complete",
          updatedAt: 1000,
          channels: [
            {
              channel: "webhook",
              status: "failed",
              eventType: "complete",
              attempts: 1,
              attemptedAt: 1000,
              error: "503",
            },
          ],
        },
      })
      await schedulerDb.createExecution(exec)
      await getDb().scheduledTaskRuns.clear()

      const loaded = await schedulerDb.getExecution("exec-with-delivery")
      expect(loaded?.delivery?.channels[0]).toMatchObject({ channel: "webhook", status: "failed" })

      const recent = await schedulerDb.getRecentExecutionsMatching((t) => t === "monitor", 10)
      expect(recent.map((r) => r.id)).toContain("exec-with-delivery")

      const windowed = await schedulerDb.getExecutionsSinceMatching(
        (t) => t === "monitor",
        "2026-12-11T00:00:00.000Z"
      )
      expect(windowed.map((r) => r.id)).toContain("exec-with-delivery")
    })

    it("does not overwrite a concurrent terminal completion during boot stale-execution cleanup (#3)", async () => {
      const task = createMockTask({ id: "race-terminal-task" })
      await schedulerDb.createTask(task)
      const exec = createMockExecution(task.id, {
        id: "exec-race-complete",
        status: "running",
        startedAt: new Date("2026-12-11T00:00:00.000Z"),
      })
      await schedulerDb.createExecution(exec)

      // Run interruptStaleExecutions concurrently with a completion write.
      // Because interruptStaleExecutions executes inside a single rw transaction
      // over [tasks, executions], either completion commits first (and cleanup
      // skips it) or cleanup commits first (and completion overwrites it); in
      // neither order can a stale `running` snapshot clobber `completed`.
      const completed: TaskExecution = {
        ...exec,
        status: "completed",
        terminalReason: "completed",
        completedAt: new Date("2026-12-11T00:00:05.000Z"),
        duration: 5000,
        output: { ok: true },
      }
      await Promise.all([
        schedulerDb.interruptStaleExecutions(new Date("2026-12-11T00:01:00.000Z")),
        schedulerDb.updateExecution(completed),
      ])

      const row = await schedulerDb.getExecution("exec-race-complete")
      expect(row?.status).toBe("completed")
      expect(row?.terminalReason).toBe("completed")

      // Also verify the compact receipt on the task row stayed `completed`.
      await getDb().scheduledTaskRuns.clear()
      const receipt = await schedulerDb.getExecution("exec-race-complete")
      expect(receipt?.status).toBe("completed")
    })

    it("preserves pre-dispatch starting rows backed by pendingStarts and honors excludeExecutionIds (#6, #12)", async () => {
      const task = createMockTask({ id: "pre-dispatch-task" })
      await schedulerDb.createTask(task)
      await schedulerDb.addPendingStart(task.id, {
        kind: "slot",
        executionId: "exec-pre-dispatch",
        scheduledFor: new Date("2026-12-11T00:00:00.000Z"),
        triggerSource: "schedule",
        deferNextRunUpdate: false,
        claimedAt: new Date("2026-12-11T00:00:00.000Z"),
      })
      await schedulerDb.createExecution(
        createMockExecution(task.id, {
          id: "exec-pre-dispatch",
          status: "running",
          startedAt: new Date("2026-12-11T00:00:00.000Z"),
        }),
        { preDispatch: true }
      )
      await schedulerDb.createExecution(
        createMockExecution(task.id, {
          id: "exec-post-boot-live",
          status: "running",
          startedAt: new Date("2026-12-11T00:00:01.000Z"),
        })
      )
      await schedulerDb.createExecution(
        createMockExecution(task.id, {
          id: "exec-truly-stale",
          status: "running",
          startedAt: new Date("2026-12-10T23:59:00.000Z"),
        })
      )

      expect(await schedulerDb.hasDispatchedExecution("exec-pre-dispatch", task.id)).toBe(false)
      expect(await schedulerDb.hasDispatchedExecution("exec-truly-stale", task.id)).toBe(true)

      const count = await schedulerDb.interruptStaleExecutions(
        new Date("2026-12-11T00:02:00.000Z"),
        { excludeExecutionIds: new Set(["exec-post-boot-live"]) }
      )
      expect(count).toBe(1)

      expect((await schedulerDb.getExecution("exec-truly-stale"))?.status).toBe("cancelled")
      expect((await schedulerDb.getExecution("exec-post-boot-live"))?.status).toBe("running")
      expect((await schedulerDb.getExecution("exec-pre-dispatch"))?.status).toBe("running")
      expect(await schedulerDb.hasDispatchedExecution("exec-pre-dispatch", task.id)).toBe(false)

      // Once dispatched, the pendingStart is consumed and hasDispatchedExecution flips to true.
      const exec = (await schedulerDb.getExecution("exec-pre-dispatch"))!
      await schedulerDb.markExecutionDispatched(exec)
      expect(await schedulerDb.hasDispatchedExecution("exec-pre-dispatch", task.id)).toBe(true)
      expect(await schedulerDb.listTasksWithPendingStarts()).toEqual([])
    })

    describe("executions that follow a run", () => {
      const startedAt = new Date("2026-12-11T00:00:00.000Z")

      async function followRun(): Promise<{ task: ScheduledTask; execution: TaskExecution }> {
        const task = createMockTask()
        await schedulerDb.createTask(task)
        const execution = createMockExecution(task.id, {
          id: "exec-follow",
          status: "running",
          startedAt,
        })
        await schedulerDb.createExecution(execution)
        await schedulerDb.addPendingStart(task.id, {
          kind: "follow",
          executionId: execution.id,
          runId: "run-1",
          triggerSource: "schedule",
          startedAt,
          attempt: 0,
        })
        return { task, execution }
      }

      it("leaves the row and its receipt running for the scheduler that starts next", async () => {
        const { task } = await followRun()

        expect(await schedulerDb.interruptStaleExecutions()).toBe(0)

        expect((await schedulerDb.getExecution("exec-follow"))?.status).toBe("running")
        // Where history rows do not outlive the process, the receipt answers.
        await getDb().scheduledTaskRuns.clear()
        expect(await schedulerDb.interruptStaleExecutions()).toBe(0)
        const [receipt] = await schedulerDb.getTaskExecutions(task.id)
        expect(receipt).toMatchObject({ id: "exec-follow", status: "running" })
      })

      it("restores only the matching pending follow after headless history is cleared", async () => {
        const { task, execution } = await followRun()
        await getDb().scheduledTaskRuns.clear()
        await getDb().scheduledTasks.update(task.id, { recentRunReceipts: undefined })
        const mismatched = { ...execution, startedAt: new Date(1) }
        const resume = { runId: "run-1", id: "owner", isCurrent: () => true }
        expect(await schedulerDb.updateExecution(mismatched, { resume })).toBe(false)
        expect(
          await schedulerDb.updateExecution(execution, { resume: { ...resume, runId: "other" } })
        ).toBe(false)
        expect(
          await schedulerDb.updateExecution(execution, {
            resume: { ...resume, isCurrent: () => false },
          })
        ).toBe(false)
        expect(await schedulerDb.updateExecution(execution, { resume })).toBe(true)
        expect(
          await schedulerDb.settleFollowedExecution(execution, undefined, {
            admissionId: "superseded-owner",
            draining: false,
          })
        ).toBe("superseded")
        expect(await schedulerDb.settleFollowedExecution(mismatched)).toBe("superseded")
        expect(await schedulerDb.getExecution(execution.id)).toMatchObject({
          status: "running",
          startedAt,
        })
      })

      it("answers for the execution from its entry when no row and no receipt is left", async () => {
        const { task } = await followRun()
        await getDb().scheduledTaskRuns.clear()
        await getDb().scheduledTasks.update(task.id, { recentRunReceipts: undefined })

        await expect(
          schedulerDb.getExecution("exec-follow", { includePendingStarts: true })
        ).resolves.toMatchObject({ status: "running", startedAt, retryAttempt: 0 })
      })

      it("records its end once, and the retry that takes over with it", async () => {
        const { task, execution } = await followRun()
        const ended: TaskExecution = {
          ...execution,
          status: "failed",
          terminalReason: "retry-scheduled",
          completedAt: new Date("2026-12-11T00:05:00.000Z"),
        }
        const retry = {
          kind: "retry" as const,
          executionId: "exec-retry",
          failedExecutionId: execution.id,
          attempt: 1,
          availableAt: new Date("2026-12-11T00:06:00.000Z"),
        }

        await expect(schedulerDb.settleFollowedExecution(ended, retry)).resolves.toBe("settled")
        expect((await schedulerDb.getExecution(execution.id))?.status).toBe("failed")
        expect((await schedulerDb.listTasksWithPendingStarts())[0].pending).toEqual([retry])

        // Another tab that followed the same run comes second.
        await expect(
          schedulerDb.settleFollowedExecution({ ...ended, status: "completed" })
        ).resolves.toBe("superseded")
        expect((await schedulerDb.getExecution(execution.id))?.status).toBe("failed")
        expect((await schedulerDb.listTasksWithPendingStarts())[0].pending).toEqual([retry])

        await getDb().scheduledTasks.delete(task.id)
        await expect(schedulerDb.settleFollowedExecution(ended)).resolves.toBe("superseded")
      })
    })
  })
})
