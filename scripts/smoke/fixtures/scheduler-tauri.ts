/** Real Tauri scheduler integration, isolated from the app account and singleton. */
import Dexie from "dexie"
import { __resetDbForTesting, activateAccountDatabase, getDb } from "@/lib/db/schema"
import {
  AccountContentCipher,
  activateAccountContentCipher,
  lockAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import { encryptedAccountDatabaseName } from "@/lib/runtime/account-database-name"
import { SchedulerDatabase, schedulerDb } from "@/lib/scheduler/scheduler-db"
import { createTaskScheduler, registerTaskExecutor } from "@/lib/scheduler/task-scheduler"
import { RustDaemonTimingDriver } from "@/lib/scheduler/timing/rust-daemon-driver"
import { armTask, disarmTask, listenTaskDue } from "@/lib/scheduler/daemon-bridge"
import { SchedulerError } from "@/lib/scheduler/errors"
import { executeTestTask } from "@/lib/scheduler/executors/test-executor"
import type { DaemonTaskDueEvent, ScheduledTask, TaskExecutorResult } from "@/types/scheduler"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { invoke } from "@tauri-apps/api/core"
import { registerTaskPrewarmer, unregisterTaskPrewarmer } from "@/lib/scheduler/prewarm"

declare const __SCHEDULER_SMOKE_ID__: string
const prefix = `scheduler-tauri-${__SCHEDULER_SMOKE_ID__}-`
const accountId = `scheduler-native-smoke-${__SCHEDULER_SMOKE_ID__}`
const databaseName = encryptedAccountDatabaseName(accountId)
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
async function until<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  timeout = 15000
): Promise<T> {
  const deadline = Date.now() + timeout
  do {
    const value = await read()
    if (accept(value)) return value
    await delay(30)
  } while (Date.now() < deadline)
  throw new Error("Native scheduler assertion timed out")
}
type Scheduler = ReturnType<typeof createTaskScheduler>
type Runtime = {
  checkMissedTasks(): Promise<void>
  handleTaskDue(id: string, slot: number, version: number): Promise<void>
  executeTask(...args: unknown[]): Promise<unknown>
}
function barrier() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}
async function openFixtureDatabase() {
  const name = databaseName
  assert(
    !(await indexedDB.databases()).some((entry) => entry.name === name),
    "Fixture database already exists"
  )
  const cipher = await AccountContentCipher.createForTesting(accountId, name)
  activateAccountDatabase(accountId)
  activateAccountContentCipher(cipher)
  const db = getDb()
  assert(db.name === name, "Private DB required")
  return db
}
async function disposeFixtureDatabase(database: ReturnType<typeof getDb>) {
  try {
    await database.delete()
  } finally {
    __resetDbForTesting()
    lockAccountContentCipher()
  }
}
function draft(name: string, config: Partial<ScheduledTask["config"]> = {}): ScheduledTask {
  const now = new Date()
  return {
    id: `${prefix}${name}`,
    name: `Native scheduler smoke ${name}`,
    type: "test",
    status: "active",
    trigger: { type: "interval", intervalMs: 60000 },
    payload: { echo: name },
    config: {
      timeout: 10000,
      maxRetries: 0,
      retryDelay: 1000,
      runMissedOnStartup: true,
      maxMissedRuns: 2,
      allowConcurrent: false,
      ...config,
    },
    notification: {
      onStart: false,
      onComplete: false,
      onError: false,
      onProgress: false,
      channels: ["none"],
    },
    owner: { kind: "this-device", reason: "manual", pinnedAt: Date.now() },
    nextRunAt: new Date(now.getTime() - 5 * 60000),
    createdAt: new Date(now.getTime() - 3600000),
    updatedAt: now,
    runCount: 0,
    successCount: 0,
    failureCount: 0,
  }
}

export async function runSchedulerNativeSmoke(options: { sharedShell?: boolean } = {}) {
  assert(
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__,
    "A real Tauri webview is required"
  )
  const database = await openFixtureDatabase()
  const nativeEvents: DaemonTaskDueEvent[] = []
  let stopEvents: (() => void) | undefined
  const results: Array<{ name: string; passed: boolean; details?: unknown; error?: string }> = []
  async function run(
    name: string,
    body: (
      scheduler: Scheduler,
      driver: RustDaemonTimingDriver,
      starts: readonly string[]
    ) => Promise<unknown>
  ) {
    const driver = new RustDaemonTimingDriver()
    const scheduler = createTaskScheduler(driver)
    scheduler.setSystemSchedulerPort({
      getSchedulerCapabilities: async () => ({ available: false, backend: "fixture" }),
      createSystemTask: async () => {
        throw new Error("OS registration is outside the smoke fixture")
      },
      deleteSystemTask: async (id) => id === "fixture-os-once",
      disableSystemTask: async (id) => id === "fixture-os-once",
      enableSystemTask: async (id) => id === "fixture-os-once",
    })
    try {
      const starts: string[] = []
      registerTaskExecutor("test", (task, execution, signal) => {
        starts.push(task.id)
        return executeTestTask(task, execution, signal)
      })
      await scheduler.initialize()
      const details = await body(scheduler, driver, starts)
      results.push({ name, passed: true, details })
    } catch (error) {
      results.push({
        name,
        passed: false,
        error: error instanceof Error ? error.stack : String(error),
      })
    } finally {
      scheduler.stop()
      await driver.waitUntilDisarmed()
      for (const task of await schedulerDb.getAllTasks()) {
        assert(task.id.startsWith(prefix), "Unexpected task in isolated smoke database")
        await scheduler.deleteTask(task.id)
      }
    }
  }
  try {
    stopEvents = await listenTaskDue((event) => {
      if (event.taskId.startsWith(prefix)) nativeEvents.push(event)
    })
    await run("real-native-once", async (scheduler) => {
      const slot = new Date(Date.now() + 1000)
      const task = await scheduler.createTask({
        ...draft("once"),
        trigger: { type: "once", runAt: slot },
      })
      const rows = await until(
        () => schedulerDb.getTaskExecutions(task.id),
        (runs) => runs.some((r) => r.status === "completed")
      )
      assert(
        rows.length === 1 && rows[0].scheduledFor?.getTime() === slot.getTime(),
        "Native slot or execution count differs"
      )
      assert(rows[0].startedAt.getTime() >= slot.getTime(), "Native task ran early")
      assert(
        (rows[0].output as { platform: string }).platform === "tauri",
        "Executor did not run in Tauri"
      )
      assert(
        nativeEvents.some((e) => e.taskId === task.id),
        "Rust due event was not observed"
      )
      return rows[0]
    })
    if (!options.sharedShell)
      await run("native-once-while-window-hidden", async (scheduler) => {
        const nativeWindow = getCurrentWindow()
        const wasVisible = await nativeWindow.isVisible()
        try {
          await nativeWindow.hide()
          assert(!(await nativeWindow.isVisible()), "Native window did not hide")
          const slot = new Date(Date.now() + 1000)
          const task = await scheduler.createTask({
            ...draft("hidden"),
            trigger: { type: "once", runAt: slot },
          })
          const rows = await until(
            () => schedulerDb.getTaskExecutions(task.id),
            (runs) => runs.some((r) => r.status === "completed")
          )
          assert(rows.length === 1, "Hidden native task did not run once")
          assert(!(await nativeWindow.isVisible()), "Window became visible before task completion")
          assert(rows[0].startedAt.getTime() >= slot.getTime(), "Hidden task ran early")
          assert(
            nativeEvents.some((event) => event.taskId === task.id),
            "No native event reached the hidden window"
          )
          return { hidden: true, execution: rows[0] }
        } finally {
          if (wasVisible) await nativeWindow.show()
        }
      })
    await run("promoted-once-canonical-wake", async (scheduler) => {
      const slot = new Date(Date.now() + 1000)
      const task = await scheduler.createTask({
        ...draft("promoted-once"),
        trigger: { type: "once", runAt: slot },
      })
      await scheduler.recordPromotion(task.id, {
        systemTaskId: "fixture-os-once",
        token: "fixture-token",
      })
      const promoted = (await schedulerDb.getTask(task.id))!
      assert(promoted.nextRunAt?.getTime() === slot.getTime(), "Promotion lost canonical slot")
      await schedulerDb.updateTask({ ...promoted, nextRunAt: undefined })
      assert(
        (await scheduler.runPromotedTask(task.id, "fixture-token")) === null,
        "Early legacy wake executed"
      )
      await delay(1200)
      const execution = await scheduler.runPromotedTask(task.id, "fixture-token")
      assert(
        execution?.status === "completed" && execution.scheduledFor?.getTime() === slot.getTime(),
        "Late wake lost trigger identity"
      )
      assert(
        (await scheduler.runPromotedTask(task.id, "fixture-token")) === null,
        "Duplicate wake executed"
      )
      return { earlyRejected: true, duplicateRejected: true, execution }
    })
    for (const action of ["pause", "delete", "stop", "reschedule"] as const) {
      await run(`promoted-read-${action}`, async (scheduler) => {
        const slot = new Date(Date.now() - 60000)
        const task = {
          ...draft(`wake-${action}`),
          trigger: { type: "once" as const, runAt: slot },
          nextRunAt: slot,
          promotion: {
            systemTaskId: "fixture-os-once",
            token: "fixture-token",
            promotedAt: new Date(),
          },
        }
        await schedulerDb.createTask(task)
        const read = SchedulerDatabase.prototype.getTask
        const pending = barrier()
        let hold = true
        SchedulerDatabase.prototype.getTask = async function (id, activation) {
          const row = await read.call(this, id, activation)
          if (id === task.id && hold) {
            hold = false
            await pending.promise
          }
          return row
        }
        const wake = scheduler.runPromotedTask(task.id, "fixture-token")
        try {
          await until(async () => !hold, Boolean)
          if (action === "pause") await scheduler.pauseTask(task.id)
          if (action === "delete") await scheduler.deleteTask(task.id)
          if (action === "stop") scheduler.stop()
          if (action === "reschedule")
            await scheduler.updateTask(task.id, {
              trigger: { type: "once", runAt: new Date(Date.now() + 60000) },
            })
          pending.release()
          assert((await wake) === null, "Stale promoted wake executed")
          assert(
            (await schedulerDb.getTaskExecutions(task.id)).length === 0,
            "Stale wake persisted an execution"
          )
          return { rejected: true }
        } finally {
          pending.release()
          SchedulerDatabase.prototype.getTask = read
          await wake
        }
      })
    }
    await run("stale-native-event-after-reschedule", async (scheduler) => {
      const runtime = scheduler as unknown as Runtime
      const original = runtime.handleTaskDue.bind(scheduler)
      let held: [string, number, number] | undefined
      let captured!: () => void
      const delivered = new Promise<void>((resolve) => {
        captured = resolve
      })
      const slot = new Date(Date.now() + 500)
      const id = `${prefix}reschedule`
      runtime.handleTaskDue = async (...args) => {
        if (args[0] === id && args[1] === slot.getTime() && !held) {
          held = args
          captured()
          return
        }
        await original(...args)
      }
      await scheduler.createTask({ ...draft("reschedule"), trigger: { type: "once", runAt: slot } })
      await Promise.race([
        delivered,
        delay(15000).then(() => {
          throw new Error("No old native alarm")
        }),
      ])
      const replacement = new Date(Date.now() + 1000)
      await scheduler.updateTask(id, { trigger: { type: "once", runAt: replacement } })
      assert(held, "Old native alarm was not captured")
      await original(...held)
      assert(
        (await schedulerDb.getTaskExecutions(id)).length === 0,
        "Old event consumed replacement slot"
      )
      const rows = await until(
        () => schedulerDb.getTaskExecutions(id),
        (runs) => runs.some((r) => r.status === "completed")
      )
      assert(
        rows.length === 1 && rows[0].scheduledFor?.getTime() === replacement.getTime(),
        "Replacement did not fire once"
      )
      return { oldSlot: slot, replacement, execution: rows[0] }
    })
    await run("native-pause-and-delete-before-due", async (scheduler, _driver, starts) => {
      const slot = new Date(Date.now() + 1500)
      const paused = await scheduler.createTask({
        ...draft("paused"),
        trigger: { type: "once", runAt: slot },
      })
      const deleted = await scheduler.createTask({
        ...draft("deleted"),
        trigger: { type: "once", runAt: slot },
      })
      assert(await scheduler.pauseTask(paused.id), "Pause was not committed")
      assert(await scheduler.deleteTask(deleted.id), "Delete was not committed")
      assert(Date.now() < slot.getTime(), "The alarm became due before both operations completed")
      await delay(Math.max(0, slot.getTime() - Date.now()) + 150)
      assert(
        !nativeEvents.some(({ taskId }) => taskId === paused.id || taskId === deleted.id),
        "A paused or deleted alarm still fired in the native daemon"
      )
      assert(starts.length === 0, "A paused or deleted task entered its executor")
      const status = (await schedulerDb.getTask(paused.id))?.status
      assert(status === "paused", "Task did not stay paused")
      assert((await schedulerDb.getTaskExecutions(paused.id)).length === 0, "Paused task executed")
      assert((await schedulerDb.getTask(deleted.id)) === null, "Deleted task returned")
      return { paused: status, deleted: true, starts }
    })
    for (const action of ["counts", "budget", "auto-pause", "delete", "pause", "stop"] as const) {
      await run(`catchup-${action}`, async (scheduler) => {
        const task = draft(
          action,
          action === "budget"
            ? { maxRuns: 1 }
            : action === "auto-pause"
              ? { pauseAfterConsecutiveFailures: 1 }
              : {}
        )
        let calls = 0
        registerTaskExecutor(
          "test",
          async (current, execution, signal): Promise<TaskExecutorResult> => {
            calls += 1
            if (calls === 1) {
              if (action === "delete") await scheduler.deleteTask(task.id)
              if (action === "pause") await scheduler.pauseTask(task.id)
              if (action === "stop") scheduler.stop()
            }
            if (action === "auto-pause") return { success: false, error: "Expected smoke failure" }
            return executeTestTask(current, execution, signal)
          }
        )
        await schedulerDb.createTask(task)
        await (scheduler as unknown as Runtime).checkMissedTasks()
        const row = await schedulerDb.getTask(task.id)
        if (action === "counts")
          assert(
            calls === 2 && row?.runCount === 2 && row.successCount === 2,
            "Catch-up counters changed"
          )
        else assert(calls === 1, `Catch-up crossed ${action} boundary`)
        if (action === "delete") assert(row === null, "Deleted catch-up task resurrected")
        if (action === "pause" || action === "auto-pause")
          assert(row?.status === "paused", "Catch-up lost pause")
        if (action === "stop")
          assert(!scheduler.getStatus().initialized, "Stopped scheduler restarted")
        return { calls, task: row, status: scheduler.getStatus() }
      })
    }
    await run("fresh-grace-slot-after-long-outage", async (scheduler) => {
      const fresh = new Date()
      fresh.setUTCSeconds(0, 0)
      const task = draft("grace", { maxMissedRuns: 1, catchupWindowMs: 15 * 60000 })
      task.trigger = {
        type: "cron",
        cronExpression: `${fresh.getUTCMinutes()} ${fresh.getUTCHours()} * * *`,
        timezone: "UTC",
      }
      task.nextRunAt = new Date(fresh.getTime() - 2 * 86400000)
      await schedulerDb.createTask(task)
      await (scheduler as unknown as Runtime).checkMissedTasks()
      const row = await schedulerDb.getTask(task.id)
      const runs = await schedulerDb.getTaskExecutions(task.id)
      const completed = runs.filter((r) => r.status === "completed")
      assert(
        completed.length === 1 && completed[0].scheduledFor?.getTime() === fresh.getTime(),
        "Fresh grace slot was lost"
      )
      assert(row?.runCount === 1, "Grace budget changed")
      return { task: row, executions: runs }
    })
    await run("native-ipc-failure-visible-and-unarmed", async (scheduler, driver) => {
      const original = driver.arm.bind(driver)
      let rejected: unknown
      driver.arm = async (id) => {
        await armTask(id, Number.NaN)
      }
      const input = draft("ipc-error")
      try {
        await scheduler.createTask({
          ...input,
          trigger: { type: "once", runAt: new Date(Date.now() + 3000) },
        })
      } catch (error) {
        rejected = error
      } finally {
        driver.arm = original
      }
      assert(
        rejected instanceof SchedulerError &&
          rejected.code === "SCHEDULE_FAILED" &&
          rejected.cause instanceof SchedulerError &&
          rejected.cause.code === "TIMING_DRIVER_FAILED",
        "Creation did not preserve the native timing error"
      )
      assert((await schedulerDb.getTask(input.id)) === null, "Failed creation left a stored task")
      assert(scheduler.getStatus().scheduledCount === 0, "Failed native arm remained scheduled")
      return {
        code: rejected.code,
        causeCode: rejected.cause.code,
        message: String(rejected),
        status: scheduler.getStatus(),
      }
    })
    await run("native-next-arm-failure-keeps-current-execution", async (scheduler, driver) => {
      const task = await scheduler.createTask({
        ...draft("next-arm-error"),
        trigger: { type: "interval", intervalMs: 1000 },
      })
      const original = driver.arm.bind(driver)
      let rejected = false
      driver.arm = async (id, slot) => {
        if (id === task.id && !rejected) {
          rejected = true
          await armTask(id, Number.NaN)
        } else await original(id, slot)
      }
      try {
        const row = await until(
          () => schedulerDb.getTask(task.id),
          (current) => current?.successCount === 1
        )
        const rows = await schedulerDb.getTaskExecutions(task.id)
        assert(rejected, "Native next-arm rejection was not injected")
        assert(
          rows.length === 1 && rows[0].status === "completed",
          "Claimed current slot was lost or repeated"
        )
        assert(row?.runCount === 1, "Current slot budget changed")
        assert(scheduler.getStatus().scheduledCount === 0, "Rejected future arm remained scheduled")
        return { nativeRejection: rejected, execution: rows[0], task: row }
      } finally {
        driver.arm = original
      }
    })
    await run("native-partial-bootstrap-failure-and-retry", async (scheduler, driver) => {
      scheduler.stop()
      const slot = new Date(Date.now() + 30000)
      const first = draft("bootstrap-a")
      const second = draft("bootstrap-b")
      for (const task of [first, second]) {
        task.trigger = { type: "once", runAt: slot }
        task.nextRunAt = slot
        await schedulerDb.createTask(task)
      }
      const original = driver.arm.bind(driver)
      driver.arm = async (id, timestamp) => {
        if (id === second.id) await armTask(id, Number.NaN)
        else await original(id, timestamp)
      }
      try {
        await scheduler.initialize()
      } finally {
        driver.arm = original
      }
      const failedStatus = scheduler.getStatus()
      assert(
        failedStatus.initialized &&
          failedStatus.scheduledCount === 1 &&
          failedStatus.failedTaskIds.length === 1 &&
          failedStatus.failedTaskIds[0] === second.id,
        "Partial bootstrap failed to isolate the rejected alarm"
      )
      await (scheduler as unknown as Runtime).checkMissedTasks()
      const retriedStatus = scheduler.getStatus()
      assert(
        retriedStatus.initialized &&
          retriedStatus.scheduledCount === 2 &&
          retriedStatus.failedTaskIds.length === 0,
        "Failed native alarm was not recovered"
      )
      return { failedStatus, retriedStatus }
    })
    for (const action of ["pause", "delete", "reschedule"] as const) {
      await run(`native-${action}-during-rearm`, async (scheduler, driver, starts) => {
        const task = await scheduler.createTask({
          ...draft(`pending-${action}`),
          trigger: { type: "interval", intervalMs: 1000 },
        })
        const runtime = scheduler as unknown as Runtime
        const handle = runtime.handleTaskDue.bind(scheduler)
        const execute = runtime.executeTask.bind(scheduler)
        const executions: Promise<unknown>[] = []
        let delivery: Promise<void> | undefined
        runtime.handleTaskDue = (...args) => {
          const pending = handle(...args)
          if (args[0] === task.id) delivery = pending
          return pending
        }
        runtime.executeTask = (...args) => {
          const pending = execute(...args)
          executions.push(pending)
          return pending
        }
        const original = driver.arm.bind(driver)
        const blocked = barrier()
        let waiting = false
        driver.arm = async (id, slot) => {
          await original(id, slot)
          if (id === task.id && !waiting) {
            waiting = true
            await blocked.promise
          }
        }
        try {
          await until(async () => waiting, Boolean)
          const replacement = new Date(Date.now() + 1000)
          if (action === "pause") await scheduler.pauseTask(task.id)
          if (action === "delete") await scheduler.deleteTask(task.id)
          if (action === "reschedule")
            await scheduler.updateTask(task.id, { trigger: { type: "once", runAt: replacement } })
          blocked.release()
          await delivery
          await Promise.all(executions)
          assert(
            executions.length === 0 && !starts.includes(task.id),
            "Invalidated alarm started work"
          )
          assert(
            (await schedulerDb.getTaskExecutions(task.id)).length === 0,
            "Invalidated due slot still executed"
          )
          if (action === "reschedule") {
            const rows = await until(
              () => schedulerDb.getTaskExecutions(task.id),
              (runs) => runs.some((r) => r.status === "completed")
            )
            assert(
              rows.length === 1 && rows[0].scheduledFor?.getTime() === replacement.getTime(),
              "Replacement arm was lost or old slot executed"
            )
            assert(
              starts.length === 1 && starts[0] === task.id,
              "The replacement did not enter its executor exactly once"
            )
            return { action, oldSlotCancelled: true, replacementExecution: rows[0] }
          }
          const current = await schedulerDb.getTask(task.id)
          assert(
            action === "pause" ? current?.status === "paused" : current === null,
            "Task changed after invalidation"
          )
          return { action, executions: starts.length, task: current }
        } finally {
          blocked.release()
          driver.arm = original
        }
      })
    }
    await run("native-once-reschedule-during-expiry", async (scheduler) => {
      const task = draft("once-expiry-race")
      task.trigger = { type: "once", runAt: task.nextRunAt! }
      await schedulerDb.createTask(task)
      const original = SchedulerDatabase.prototype.advanceTaskSchedule
      const blocked = barrier()
      let waiting = false
      SchedulerDatabase.prototype.advanceTaskSchedule = async function (...args) {
        if (args[0] === task.id && args[3] === "once-expired") {
          waiting = true
          await blocked.promise
        }
        return original.apply(this, args)
      }
      const reconciliation = (scheduler as unknown as Runtime).checkMissedTasks()
      try {
        await until(async () => waiting, Boolean)
        const replacement = new Date(Date.now() + 1000)
        await scheduler.updateTask(task.id, { trigger: { type: "once", runAt: replacement } })
        blocked.release()
        await reconciliation
        const row = await schedulerDb.getTask(task.id)
        assert(
          row?.status === "active" && row.nextRunAt?.getTime() === replacement.getTime(),
          "Old expiry overwrote replacement"
        )
        const rows = await until(
          () => schedulerDb.getTaskExecutions(task.id),
          (runs) => runs.some((r) => r.status === "completed")
        )
        assert(
          rows.length === 1 &&
            rows[0].status === "completed" &&
            rows[0].scheduledFor?.getTime() === replacement.getTime(),
          "Replacement once alarm did not fire exactly once"
        )
        return { replacement, executions: rows }
      } finally {
        blocked.release()
        SchedulerDatabase.prototype.advanceTaskSchedule = original
        await reconciliation
      }
    })
    await run("native-stop-during-main-arm-prevents-prewarm", async (scheduler, driver) => {
      registerTaskPrewarmer("test", async () => {})
      const original = driver.arm.bind(driver)
      const blocked = barrier()
      const arms: string[] = []
      driver.arm = async (id, slot) => {
        arms.push(id)
        await original(id, slot)
        await blocked.promise
      }
      const creating = scheduler.createTask({
        ...draft("stop-arm"),
        trigger: { type: "interval", intervalMs: 3600000 },
      })
      try {
        await until(
          async () => arms.length,
          (count) => count > 0
        )
        scheduler.stop()
        blocked.release()
        await creating
        assert(
          arms.length === 1 && !arms.some((id) => id.startsWith("prewarm:")),
          "Stopped scheduler armed a new prewarm"
        )
        return { arms, status: scheduler.getStatus() }
      } finally {
        blocked.release()
        await creating
        driver.arm = original
        unregisterTaskPrewarmer("test")
      }
    })
    return {
      prefix,
      database: database.name,
      results,
      nativeEvents,
      passed: results.every((r) => r.passed),
    }
  } finally {
    stopEvents?.()
    await disposeFixtureDatabase(database)
  }
}

/** Real, opt-in provider call. Credentials remain inside the webview. */
export async function runSchedulerProviderSmoke(runtimeConfig: {
  provider: "openai"
  model: string
  baseURL: string
  apiKey: string
  apiFlavor: "chat"
}) {
  assert(
    !!(window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__,
    "Real Tauri required"
  )
  const [{ createLlmClient }, { hasNoLeakingPii }] = await Promise.all([
    import("@/lib/twin/distill/llm"),
    import("@cognia/redact"),
  ])
  const readAccountBinding = () =>
    invoke<{ ownerAccountId?: string; accountGeneration: number }>("gateway_get_status")
  const binding = await readAccountBinding()
  assert(binding.ownerAccountId, "Unlock the intended LocalProfile before provider acceptance")
  const { model, provider } = runtimeConfig
  const client = createLlmClient(runtimeConfig)
  const sentinel = `SCHEDULER_PROVIDER_${__SCHEDULER_SMOKE_ID__.replaceAll("-", "")}`
  const prompt = `Return exactly this synthetic test marker and nothing else: ${sentinel}`
  assert(hasNoLeakingPii(prompt), "Synthetic probe failed the PII gate")
  const database = await openFixtureDatabase()
  const driver = new RustDaemonTimingDriver()
  const scheduler = createTaskScheduler(driver)
  let transport: "complete" | "stream" = "complete"
  try {
    registerTaskExecutor("test", async (_task, _execution, signal) => {
      try {
        const current = await readAccountBinding()
        if (
          current.ownerAccountId !== binding.ownerAccountId ||
          current.accountGeneration !== binding.accountGeneration
        )
          return { success: false, error: "LocalProfile changed before provider send" }
        let text = ""
        let chunks = 0
        const options = { maxTokens: 1024, maxRetries: 0, abortSignal: signal }
        if (transport === "stream") {
          assert(client.stream, "Production client does not support streaming")
          for await (const delta of client.stream(prompt, options)) {
            text += delta
            chunks++
          }
        } else {
          text = await client.complete(prompt, options)
        }
        return {
          success: text.trim() === sentinel,
          output: {
            markerMatched: text.trim() === sentinel,
            provider,
            model,
            transport,
            chunks,
            usage: client.getUsageSnapshot?.(),
          },
        }
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode
        return {
          success: false,
          error: `Provider probe failed${typeof status === "number" ? ` (HTTP ${status})` : ""}`,
        }
      }
    })
    await scheduler.initialize()
    const results = []
    for (const channel of ["complete", "stream"] as const) {
      transport = channel
      const slot = new Date(Date.now() + 500)
      const task = await scheduler.createTask({
        ...draft(`provider-${channel}`),
        config: { ...draft("provider").config, timeout: 45000 },
        trigger: { type: "once", runAt: slot },
      })
      const rows = await until(
        () => schedulerDb.getTaskExecutions(task.id),
        (runs) => runs.some((r) => ["completed", "failed", "cancelled"].includes(r.status)),
        50000
      )
      const execution = rows[0]
      const current = await until(
        () => schedulerDb.getTask(task.id),
        (row) => (row?.successCount ?? 0) + (row?.failureCount ?? 0) >= 1
      )
      const output = execution.output as { markerMatched?: boolean; chunks?: number } | undefined
      const passed =
        rows.length === 1 &&
        execution.status === "completed" &&
        current?.runCount === 1 &&
        current.successCount === 1 &&
        execution.scheduledFor?.getTime() === slot.getTime() &&
        execution.startedAt.getTime() >= slot.getTime() &&
        output?.markerMatched === true &&
        (channel !== "stream" || (output.chunks ?? 0) > 0)
      results.push({
        passed,
        channel,
        task: { id: task.id, runCount: current?.runCount, successCount: current?.successCount },
        execution,
      })
      if (!passed) break
    }
    return {
      passed: results.length === 2 && results.every((result) => result.passed),
      database: database.name,
      provider,
      model,
      results,
      scope:
        "Actual scheduler + native timer + production LlmClient + real provider; synthetic diagnostic executor, not built-in chat/plan executor",
    }
  } finally {
    scheduler.stop()
    try {
      await driver.waitUntilDisarmed()
    } finally {
      await disposeFixtureDatabase(database)
    }
  }
}

const resumeReceiptKey = databaseName + ":resume-generation"
const resumeTaskId = prefix + "physical-resume"

type ResumeReceipt = { generation: number; current: number }

class ResumeTimingDriver extends RustDaemonTimingDriver {
  private initial?: number

  override async arm(taskId: string, fireAtMs: number) {
    await super.arm(taskId, fireAtMs)
    if (taskId !== resumeTaskId) return
    const current = this.alarmGeneration(taskId)
    if (current === undefined) return
    this.initial ??= current
    try {
      const receipt: ResumeReceipt = { generation: this.initial, current }
      localStorage.setItem(resumeReceiptKey, JSON.stringify(receipt))
    } catch (error) {
      await this.disarm(taskId)
      throw error
    }
  }
}

let resumeFixture:
  | {
      database: ReturnType<typeof getDb>
      scheduler: Scheduler
      driver: RustDaemonTimingDriver
      id: string
      generation: number
      slot: number
      events: DaemonTaskDueEvent[]
      stopEvents: () => void
    }
  | undefined
/** Leave an actual native alarm armed while the host physically sleeps. */
export async function armSchedulerResumeSmoke() {
  assert(
    !resumeFixture && localStorage.getItem(resumeReceiptKey) === null,
    "Resume fixture is already armed"
  )
  const database = await openFixtureDatabase()
  const driver = new ResumeTimingDriver()
  const scheduler = createTaskScheduler(driver)
  const events: DaemonTaskDueEvent[] = []
  let stopEvents: (() => void) | undefined
  try {
    stopEvents = await listenTaskDue((event) => {
      if (event.taskId.startsWith(prefix)) events.push(event)
    })
    registerTaskExecutor("test", executeTestTask)
    await scheduler.initialize()
    const slot = Date.now() + 45000
    const task = await scheduler.createTask({
      ...draft("physical-resume"),
      trigger: { type: "once", runAt: new Date(slot) },
    })
    const generation = driver.alarmGeneration(task.id)
    assert(generation !== undefined, "The resume alarm has no native receipt")
    resumeFixture = {
      database,
      scheduler,
      driver,
      id: task.id,
      generation,
      slot,
      events,
      stopEvents,
    }
    return {
      passed: true,
      armed: true,
      generation,
      taskId: task.id,
      scheduledFor: new Date(slot).toISOString(),
      armedAt: new Date().toISOString(),
      database: database.name,
    }
  } catch (error) {
    scheduler.stop()
    stopEvents?.()
    try {
      await driver.waitUntilDisarmed()
    } finally {
      await disposeFixtureDatabase(database)
    }
    throw error
  }
}
export async function readSchedulerResumeSmoke() {
  assert(resumeFixture, "Armed renderer was replaced; do not infer successful resume")
  const { id, slot, events } = resumeFixture
  const executions = await schedulerDb.getTaskExecutions(id)
  return {
    passed:
      executions.length === 1 &&
      executions[0].status === "completed" &&
      executions[0].scheduledFor?.getTime() === slot &&
      events.length === 1,
    executions,
    nativeEvents: events,
    database: resumeFixture.database.name,
    requiresIndependentSleepWakeLog: true,
  }
}
export async function cleanupSchedulerResumeSmoke(
  recovery?:
    | {
        database: string
        taskId: string
        generation: number
        sameProcess: boolean
      }
    | { sameProcess: boolean }
) {
  const raw = localStorage.getItem(resumeReceiptKey)
  const stored: ResumeReceipt | null = resumeFixture || raw === null ? null : JSON.parse(raw)
  const receipt = recovery && "generation" in recovery ? recovery : undefined
  const generation = resumeFixture?.generation ?? stored?.generation ?? receipt?.generation
  assert(
    generation !== undefined &&
      Number.isSafeInteger(generation) &&
      generation >= 0 &&
      (!receipt ||
        (receipt.database === databaseName &&
          receipt.taskId === resumeTaskId &&
          receipt.generation === generation)),
    "No matching arm receipt for this renderer"
  )
  if (resumeFixture) {
    const { database, driver, scheduler, stopEvents } = resumeFixture
    scheduler.stop()
    stopEvents()
    await driver.waitUntilDisarmed()
    await disposeFixtureDatabase(database)
    resumeFixture = undefined
  } else {
    assert(
      recovery && typeof recovery.sameProcess === "boolean",
      "No matching arm receipt for this renderer"
    )
    if (recovery.sameProcess) {
      assert(
        stored?.generation === generation &&
          Number.isSafeInteger(stored.current) &&
          stored.current >= generation,
        "No matching arm receipt for this renderer"
      )
      await disarmTask(resumeTaskId, stored.current)
    }
    await Dexie.delete(databaseName)
  }
  if (localStorage.getItem(resumeReceiptKey) === raw) localStorage.removeItem(resumeReceiptKey)
  return { passed: true, database: databaseName, cleaned: true }
}
