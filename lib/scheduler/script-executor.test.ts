/**
 * Tests for scheduler/script-executor.
 */

import { invoke } from "@tauri-apps/api/core"

let isTauriValue = true
let mockAccountEpoch = 0
jest.mock("@/lib/db/schema", () => ({
  captureDatabaseScope: () => {
    const epoch = mockAccountEpoch
    return {
      assertActive() {
        if (epoch !== mockAccountEpoch) throw new Error("Account changed")
      },
    }
  },
}))
// `executeScript` picks its runner from `lib/platform/detect` + the capability
// baseline: "tauri" → project environment, "headless" → jobs supervisor, "web" → refused.
let platformValue: "tauri" | "headless" | "web" = "tauri"
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: () => platformValue,
  isTauri: () => isTauriValue,
}))

let mockHostOs: "windows" | "linux" | "macos" = "macos"
jest.mock("./promote-to-system", () => ({
  detectSystemSchedulerPlatform: () => mockHostOs,
}))

const spawnScheduledBackgroundJobMock = jest.fn()
const readBackgroundJobOutputMock = jest.fn()
const killBackgroundJobMock = jest.fn()
const listBackgroundJobsMock = jest.fn(async () => [] as unknown[])
jest.mock("@/lib/jobs/background-jobs", () => ({
  spawnScheduledBackgroundJob: (...a: unknown[]) => spawnScheduledBackgroundJobMock(...a),
  readBackgroundJobOutput: (...a: unknown[]) => readBackgroundJobOutputMock(...a),
  killBackgroundJob: (...a: unknown[]) => killBackgroundJobMock(...a),
  listBackgroundJobs: () => listBackgroundJobsMock(),
}))

import {
  executeScript,
  validateScript,
  getScriptTemplate,
  getSupportedLanguages,
} from "./script-executor"

const mockedInvoke = invoke as unknown as jest.Mock

beforeEach(() => {
  isTauriValue = true
  platformValue = "tauri"
  mockHostOs = "macos"
  mockedInvoke.mockReset()
  spawnScheduledBackgroundJobMock.mockReset()
  readBackgroundJobOutputMock.mockReset()
  killBackgroundJobMock.mockReset()
  listBackgroundJobsMock.mockReset().mockResolvedValue([])
})

describe("executeScript", () => {
  it.each(["tauri", "headless"] as const)(
    "does not launch a %s script under a new account while the runner loads",
    async (host) => {
      platformValue = host
      isTauriValue = host === "tauri"
      const pending = executeScript({ type: "execute_script", language: "bash", code: "fixture" })
      mockAccountEpoch += 1
      await expect(pending).resolves.toMatchObject({
        success: false,
        error: expect.stringContaining("Account changed"),
      })
      expect(mockedInvoke).not.toHaveBeenCalled()
      expect(spawnScheduledBackgroundJobMock).not.toHaveBeenCalled()
    }
  )
  it("preserves the argument vector, environment and limits at the runner boundary", async () => {
    const runner = jest.fn().mockResolvedValue({ exit_code: 0, timed_out: false })
    const args = ["alpha beta", "''", "", "新行\nend"]
    const env = { MODE: "test mode" }
    const result = await executeScript(
      {
        type: "execute_script",
        language: "bash",
        code: "fixture",
        args,
        env,
        use_sandbox: true,
        working_dir: "/tmp",
        timeout_secs: 12,
      },
      { runner, taskId: "t" }
    )
    expect(result.success).toBe(true)
    expect(runner).toHaveBeenCalledWith(
      expect.objectContaining({
        args,
        env,
        useSandbox: true,
        timeoutSecs: 12,
        cwd: "/tmp",
        taskId: "t",
      })
    )
  })

  it("rejects per-script memory limits the host cannot enforce", async () => {
    const result = await executeScript({
      type: "execute_script",
      language: "bash",
      code: "fixture",
      memory_mb: 256,
    })
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/memory_mb/) })
    expect(mockedInvoke).not.toHaveBeenCalled()
  })

  it("resumes a pending desktop script with the required Tauri arguments and no repeated environment", async () => {
    mockedInvoke.mockImplementation(async (command, request) => {
      if (command === "project_environment_cancel") return { terminated: true }
      for (const key of ["script", "cwd", "variables", "keyringReferences"]) {
        if (!(key in request)) throw new Error(`missing required key ${key}`)
      }
      return request.resume
        ? { exit_code: 0, timed_out: false, stdout: "finished", stderr: "" }
        : { pending: true }
    })
    const result = await executeScript(
      {
        type: "execute_script",
        language: "bash",
        code: "fixture",
        env: { MODE: "test" },
        working_dir: "/workspace",
      },
      { signal: new AbortController().signal }
    )
    expect(result).toMatchObject({ success: true, stdout: "finished" })
    expect(mockedInvoke).toHaveBeenCalledTimes(2)
    const { script, operationId } = mockedInvoke.mock.calls[0][1]
    expect(mockedInvoke).toHaveBeenNthCalledWith(2, "project_environment_execute", {
      script,
      cwd: "/workspace",
      variables: {},
      keyringReferences: [],
      operationId,
      resume: true,
    })
  })

  it("waits for the desktop process to exit after requesting cancellation on its own operation", async () => {
    const controller = new AbortController()
    let release!: (value: unknown) => void
    let started!: () => void
    const start = new Promise<void>((resolve) => {
      started = resolve
    })
    mockedInvoke
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve
            started()
          })
      )
      .mockResolvedValueOnce({ cancelled: true, terminated: true })
    let settled = false
    const task = executeScript(
      {
        type: "execute_script",
        language: "bash",
        code: "fixture",
        args: ["first arg", "-l"],
        env: { MODE: "test" },
        use_sandbox: true,
      },
      { signal: controller.signal }
    ).finally(() => {
      settled = true
    })
    await start
    const operation = mockedInvoke.mock.calls[0][1]
    controller.abort()
    await Promise.resolve()
    expect(settled).toBe(false)
    release({
      exit_code: null,
      cancelled: true,
      timed_out: false,
      stdout: "partial",
      stderr: "",
      stdout_truncated: true,
      stderr_truncated: false,
    })
    const result = await task
    expect(mockedInvoke).toHaveBeenCalledWith(
      "project_environment_execute",
      expect.objectContaining({
        operationId: expect.any(String),
        variables: { MODE: "test" },
        policy: { requireSandbox: true },
      })
    )
    expect(mockedInvoke).toHaveBeenCalledWith("project_environment_cancel", {
      operationId: operation.operationId,
    })
    expect(result).toMatchObject({
      success: false,
      cancelled: true,
      stdout: "partial",
      stdout_truncated: true,
      stderr_truncated: false,
    })
  })

  it.each([
    { firstStop: "negative", abort: true },
    { firstStop: "rejected", abort: true },
    { firstStop: "negative", abort: false },
  ])(
    "holds the desktop drain across a lost execute reply and a $firstStop stop reply (abort=$abort)",
    async ({ firstStop, abort }) => {
      jest.useFakeTimers()
      try {
        const controller = new AbortController()
        let rejectExecute!: (error: Error) => void
        let started!: () => void
        const start = new Promise<void>((resolve) => {
          started = resolve
        })
        mockedInvoke
          .mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                rejectExecute = reject
                started()
              })
          )
          .mockImplementationOnce(async () => {
            if (firstStop === "rejected") throw new Error("stop reply lost")
            return { cancelled: true, terminated: false }
          })
          .mockResolvedValueOnce({ cancelled: true, terminated: true })
        let settled = false
        const run = executeScript(
          { type: "execute_script", language: "bash", code: "fixture" },
          { signal: controller.signal }
        ).finally(() => {
          settled = true
        })
        await start
        const { operationId } = mockedInvoke.mock.calls[0][1]
        expect(operationId).toEqual(expect.any(String))
        if (abort) controller.abort()
        rejectExecute(new Error("execute reply lost"))
        await jest.advanceTimersByTimeAsync(1_999)
        expect(settled).toBe(false)
        expect(mockedInvoke).toHaveBeenCalledTimes(2)
        await jest.advanceTimersByTimeAsync(1)
        await expect(run).resolves.toMatchObject({
          success: false,
          cancelled: abort,
          exit_unknown: !abort,
        })
        expect(mockedInvoke.mock.calls.slice(1)).toEqual([
          ["project_environment_cancel", { operationId }],
          ["project_environment_cancel", { operationId }],
        ])
      } finally {
        jest.useRealTimers()
      }
    }
  )

  it("bounds a missing execute reply only after the Host confirms termination", async () => {
    jest.useFakeTimers()
    try {
      const controller = new AbortController()
      let started!: () => void
      const start = new Promise<void>((resolve) => {
        started = resolve
      })
      mockedInvoke
        .mockImplementationOnce(() => new Promise(() => started()))
        .mockResolvedValueOnce({ cancelled: true, terminated: false })
        .mockResolvedValueOnce({ cancelled: true, terminated: true })
      let settled = false
      const run = executeScript(
        { type: "execute_script", language: "bash", code: "fixture" },
        { signal: controller.signal }
      ).finally(() => {
        settled = true
      })
      await start
      controller.abort()
      await jest.advanceTimersByTimeAsync(3_999)
      expect(mockedInvoke).toHaveBeenCalledTimes(3)
      expect(settled).toBe(false)
      await jest.advanceTimersByTimeAsync(1)
      expect(settled).toBe(true)
      await expect(run).resolves.toMatchObject({ success: false, cancelled: true })
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })

  it("accepts a host cancellation even when no local controller aborted", async () => {
    mockedInvoke.mockResolvedValueOnce({
      stdout: "partial",
      stderr: "abort",
      exit_code: 0,
      cancelled: true,
      timed_out: false,
      stdout_truncated: false,
      stderr_truncated: true,
    })
    const result = await executeScript({
      type: "execute_script",
      language: "bash",
      code: "fixture",
    })
    expect(result).toMatchObject({
      success: false,
      cancelled: true,
      exit_code: 0,
      stderr_truncated: true,
    })
  })

  it("never reports a headless process with no exit code as normal", async () => {
    isTauriValue = false
    platformValue = "headless"
    spawnScheduledBackgroundJobMock.mockResolvedValue({ id: "job-no-code", status: "exited" })
    readBackgroundJobOutputMock.mockResolvedValue({
      data: "",
      nextOffset: 0,
      hasMore: false,
      status: "exited",
    })
    const result = await executeScript({
      type: "execute_script",
      language: "bash",
      code: "fixture",
    })
    expect(result).toMatchObject({ success: false, exit_unknown: true })
    expect(result.exit_code).toBeUndefined()
  })

  it("refuses to run on a host without the shell capability", async () => {
    isTauriValue = false
    platformValue = "web"
    const r = await executeScript({
      type: "execute_script",
      language: "python",
      code: "print(1)",
    })
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/shell capability/i)
    expect(mockedInvoke).not.toHaveBeenCalled()
    expect(spawnScheduledBackgroundJobMock).not.toHaveBeenCalled()
  })

  it("routes through the jobs supervisor on the headless host and captures output", async () => {
    isTauriValue = false
    platformValue = "headless"
    spawnScheduledBackgroundJobMock.mockResolvedValue({ id: "job-1", status: "running" })
    readBackgroundJobOutputMock
      .mockResolvedValueOnce({
        fromOffset: 0,
        nextOffset: 5,
        data: "hello",
        status: "running",
        hasMore: false,
      })
      .mockResolvedValueOnce({
        fromOffset: 5,
        nextOffset: 6,
        data: "\n",
        status: "exited",
        exitCode: 0,
        hasMore: false,
      })
      .mockResolvedValue({
        fromOffset: 6,
        nextOffset: 6,
        data: "",
        status: "exited",
        exitCode: 0,
        hasMore: false,
      })
    listBackgroundJobsMock.mockResolvedValue([
      { id: "job-1", status: "exited", exitCode: 0, droppedOutputBytes: 0 },
    ])
    const r = await executeScript(
      { type: "execute_script", language: "bash", code: "echo hello" },
      { taskId: "task-9" }
    )
    expect(spawnScheduledBackgroundJobMock).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: "task-9", command: expect.stringContaining("bash") })
    )
    expect(r.success).toBe(true)
    expect(r.exit_code).toBe(0)
    expect(r.stdout).toBe("hello\n")
    expect(mockedInvoke).not.toHaveBeenCalled()
  })

  describe("T042 headless job supervision", () => {
    const running = { id: "fixture-job", status: "running", droppedOutputBytes: 0 }
    const killed = { ...running, status: "killed", exitCode: 143 }
    const stopped = { ...killed, stopInitiated: true }
    const exited = { ...running, status: "exited", exitCode: 0 }
    const chunk = {
      fromOffset: 0,
      nextOffset: 5,
      data: "first",
      status: "running",
      hasMore: true,
    }
    const tail = {
      fromOffset: 5,
      nextOffset: 9,
      data: "last",
      status: "killed",
      hasMore: false,
    }
    const run = (signal?: AbortSignal) =>
      executeScript(
        { type: "execute_script", language: "bash", code: "fixture", timeout_secs: 1 },
        { signal, taskId: "fixture-task" }
      )

    beforeEach(() => {
      jest.useFakeTimers()
      isTauriValue = false
      platformValue = "headless"
      spawnScheduledBackgroundJobMock.mockResolvedValue(running)
      listBackgroundJobsMock.mockResolvedValue([running])
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it.each(["abort", "timeout", "read-error"] as const)(
      "interrupts an outstanding read on %s, retaining the job until termination",
      async (reason) => {
        const controller = new AbortController()
        const reading = Promise.withResolvers<void>()
        const held = Promise.withResolvers<unknown>()
        const stop = Promise.withResolvers<unknown>()
        readBackgroundJobOutputMock
          .mockResolvedValueOnce(chunk)
          .mockImplementationOnce(() => {
            reading.resolve()
            return held.promise
          })
          .mockResolvedValue(tail)
        killBackgroundJobMock.mockReturnValueOnce(stop.promise)
        let settled = false
        const result = run(controller.signal).finally(() => {
          settled = true
        })
        await reading.promise
        if (reason === "abort") controller.abort()
        if (reason === "read-error") held.reject(new Error("output unavailable"))
        await jest.advanceTimersByTimeAsync(reason === "timeout" ? 1_000 : 0)
        expect(killBackgroundJobMock.mock.calls).toEqual([[running.id]])
        expect(settled).toBe(false)
        stop.resolve(stopped)
        const record = await result
        expect(record).toMatchObject({
          success: false,
          cancelled: reason === "abort",
          stdout: "firstlast",
          exit_code: 143,
          timed_out: reason === "timeout",
        })
        expect(readBackgroundJobOutputMock).toHaveBeenLastCalledWith(running.id, 5, 65536)
        if (reason === "read-error")
          expect(record).toMatchObject({
            supervision_failed: true,
            error: "output unavailable",
          })
        held.reject(new Error("late output reply"))
        expect(jest.getTimerCount()).toBe(0)
      }
    )

    it.each(["before", "after"] as const)(
      "captures the terminal read %s stop confirmation even if the output log is retired",
      async (order) => {
        const controller = new AbortController()
        const reading = Promise.withResolvers<void>()
        const outstanding = Promise.withResolvers<unknown>()
        const stopping = Promise.withResolvers<void>()
        const stop = Promise.withResolvers<unknown>()
        readBackgroundJobOutputMock
          .mockImplementationOnce(() => {
            reading.resolve()
            return outstanding.promise
          })
          .mockRejectedValue(new Error("output retired"))
        killBackgroundJobMock.mockImplementationOnce(() => {
          stopping.resolve()
          return stop.promise
        })
        const result = run(controller.signal)
        await reading.promise
        controller.abort()
        await stopping.promise
        const deliver = () =>
          outstanding.resolve({ ...chunk, status: "killed", hasMore: false, exitCode: 143 })
        const confirm = () => stop.resolve({ ...running, status: "killed" })
        if (order === "before") deliver()
        else confirm()
        await jest.advanceTimersByTimeAsync(0)
        if (order === "before") confirm()
        else deliver()
        await expect(result).resolves.toMatchObject({
          cancelled: true,
          stdout: "first",
          exit_code: 143,
          stdout_truncated: false,
        })
        expect(readBackgroundJobOutputMock).toHaveBeenCalledTimes(order === "before" ? 1 : 2)
        expect(jest.getTimerCount()).toBe(0)
      }
    )

    it("retains an unconfirmed job after missing stop and status replies", async () => {
      const controller = new AbortController()
      readBackgroundJobOutputMock
        .mockResolvedValueOnce(chunk)
        .mockImplementationOnce(() => {
          controller.abort()
          return new Promise(() => {})
        })
        .mockResolvedValue(tail)
      killBackgroundJobMock
        .mockRejectedValueOnce(new Error("stop failed"))
        .mockResolvedValueOnce(running)
        .mockResolvedValueOnce(stopped)
      listBackgroundJobsMock
        .mockRejectedValueOnce(new Error("status failed"))
        .mockResolvedValue([running])
      let settled = false
      const result = run(controller.signal).finally(() => {
        settled = true
      })
      await jest.advanceTimersByTimeAsync(499)
      expect([killBackgroundJobMock.mock.calls.length, settled]).toEqual([1, false])
      await jest.advanceTimersByTimeAsync(500)
      expect([killBackgroundJobMock.mock.calls.length, settled]).toEqual([2, false])
      await jest.advanceTimersByTimeAsync(1)
      await expect(result).resolves.toMatchObject({
        cancelled: true,
        stdout: "firstlast",
        exit_code: 143,
      })
      expect(killBackgroundJobMock).toHaveBeenCalledTimes(3)
      expect(jest.getTimerCount()).toBe(0)
    })

    it.each(["abort", "timeout", "read-error"] as const)(
      "gives up on a supervisor that never answers after %s, and keeps the job id",
      async (reason) => {
        const controller = new AbortController()
        readBackgroundJobOutputMock.mockResolvedValueOnce(chunk)
        if (reason === "read-error")
          readBackgroundJobOutputMock.mockRejectedValue(new Error("supervisor gone"))
        else readBackgroundJobOutputMock.mockReturnValue(new Promise(() => {}))
        killBackgroundJobMock.mockRejectedValue(new Error("supervisor gone"))
        listBackgroundJobsMock.mockRejectedValue(new Error("supervisor gone"))
        let answer: Awaited<ReturnType<typeof run>> | undefined
        void run(controller.signal).then((result) => {
          answer = result
        })
        await jest.advanceTimersByTimeAsync(0)
        if (reason === "abort") controller.abort()
        await jest.advanceTimersByTimeAsync(20_000)
        expect(answer).toBeUndefined()
        await jest.advanceTimersByTimeAsync(20_000)
        expect(answer).toMatchObject({
          success: false,
          exit_unknown: true,
          job_id: running.id,
          cancelled: false,
          timed_out: false,
          exit_code: undefined,
          stdout: "first",
          stdout_truncated: true,
          error: expect.stringContaining(running.id),
        })
        const calls = () =>
          [killBackgroundJobMock, listBackgroundJobsMock, readBackgroundJobOutputMock].map(
            (mock) => mock.mock.calls.length
          )
        const made = calls()
        await jest.advanceTimersByTimeAsync(600_000)
        expect(calls()).toEqual(made)
        expect(jest.getTimerCount()).toBe(0)
        expect(spawnScheduledBackgroundJobMock).toHaveBeenCalledTimes(1)
      }
    )

    it("gives the supervisor a limit of its own, later than the runner's", async () => {
      readBackgroundJobOutputMock.mockResolvedValue({
        ...chunk,
        status: "exited",
        hasMore: false,
        exitCode: 0,
      })
      await expect(run()).resolves.toMatchObject({ success: true })
      expect(spawnScheduledBackgroundJobMock).toHaveBeenCalledWith(
        expect.objectContaining({ maxRuntimeMs: 31_000 })
      )
    })

    const timeoutCases = [
      { mode: "stopped", receipt: stopped, terminal: killed, timedOut: true },
      { mode: "already-exited", receipt: exited, terminal: exited, timedOut: false },
      { mode: "lost-reply", receipt: undefined, terminal: exited, timedOut: false },
      {
        mode: "other-caller",
        receipt: { ...killed, stopInitiated: false },
        terminal: killed,
        timedOut: false,
      },
      { mode: "legacy-host", receipt: killed, terminal: killed, timedOut: false },
      { mode: "lost-stop-reply", receipt: undefined, terminal: killed, timedOut: false },
    ]
    it.each(timeoutCases)(
      "T044 records the supervisor outcome when timeout races with exit ($mode)",
      async ({ receipt, terminal, timedOut }) => {
        readBackgroundJobOutputMock
          .mockImplementationOnce(() => new Promise(() => {}))
          .mockResolvedValueOnce({ ...chunk, status: terminal.status, hasMore: false })
        if (receipt) killBackgroundJobMock.mockResolvedValueOnce(receipt)
        else killBackgroundJobMock.mockReturnValueOnce(new Promise(() => {}))
        listBackgroundJobsMock.mockResolvedValue([terminal])
        let answer: Awaited<ReturnType<typeof run>> | undefined
        void run().then((result) => {
          answer = result
        })
        await jest.advanceTimersByTimeAsync(5000)
        expect(answer).toMatchObject({
          exit_code: terminal.exitCode,
          timed_out: timedOut,
          cancelled: terminal.status === "killed" && !timedOut,
          success: terminal.status === "exited",
          stdout: "first",
        })
        expect(killBackgroundJobMock.mock.calls).toEqual([[running.id]])
        expect(jest.getTimerCount()).toBe(0)
      }
    )

    it("T043 caps merged output in bytes and keeps complete UTF-8 characters", async () => {
      const prefix = "汉".repeat(21845)
      readBackgroundJobOutputMock
        .mockResolvedValueOnce({ ...chunk, data: prefix, nextOffset: 65535 })
        .mockResolvedValueOnce({
          ...tail,
          fromOffset: 65535,
          nextOffset: 65539,
          data: "🔔",
          status: "exited",
          exitCode: 0,
        })
      const result = await run()
      expect(result.success).toBe(true)
      expect({ complete: result.stdout === prefix, truncated: result.stdout_truncated }).toEqual({
        complete: true,
        truncated: true,
      })
      expect(jest.getTimerCount()).toBe(0)
    })

    it.each(["stalled", "rejected"] as const)(
      "keeps a confirmed exit and marks partial output when the terminal read is %s",
      async (mode) => {
        readBackgroundJobOutputMock.mockResolvedValueOnce({
          ...chunk,
          status: "exited",
          exitCode: 7,
        })
        if (mode === "stalled")
          readBackgroundJobOutputMock.mockReturnValueOnce(new Promise(() => {}))
        else readBackgroundJobOutputMock.mockRejectedValueOnce(new Error("terminal read failed"))
        listBackgroundJobsMock.mockRejectedValue(new Error("status unavailable"))
        let answer: Awaited<ReturnType<typeof run>> | undefined
        void run().then((result) => {
          answer = result
        })
        await jest.advanceTimersByTimeAsync(5000)
        expect(answer).toMatchObject({
          success: false,
          timed_out: false,
          exit_code: 7,
          exit_unknown: false,
          stdout: "first",
          stdout_truncated: true,
        })
        expect(killBackgroundJobMock).not.toHaveBeenCalled()
        expect(jest.getTimerCount()).toBe(0)
      }
    )
  })

  it("kills the supervisor job when the abort signal fires", async () => {
    isTauriValue = false
    platformValue = "headless"
    const controller = new AbortController()
    spawnScheduledBackgroundJobMock.mockResolvedValue({ id: "job-2", status: "running" })
    readBackgroundJobOutputMock.mockImplementation(async () => {
      controller.abort()
      return { fromOffset: 0, nextOffset: 0, data: "", status: "running", hasMore: false }
    })
    killBackgroundJobMock.mockResolvedValue({ id: "job-2", status: "killed", exitCode: undefined })
    const r = await executeScript(
      { type: "execute_script", language: "bash", code: "sleep 30" },
      { signal: controller.signal, taskId: "task-10" }
    )
    expect(killBackgroundJobMock).toHaveBeenCalledWith("job-2")
    expect(r.success).toBe(false)
  })

  it("treats a failing kill as a killed job and still fails the run", async () => {
    isTauriValue = false
    platformValue = "headless"
    const controller = new AbortController()
    spawnScheduledBackgroundJobMock.mockResolvedValue({ id: "job-3", status: "running" })
    readBackgroundJobOutputMock.mockImplementation(async () => {
      controller.abort()
      return { fromOffset: 0, nextOffset: 0, data: "", status: "running", hasMore: false }
    })
    killBackgroundJobMock.mockRejectedValue(new Error("gone"))
    listBackgroundJobsMock.mockResolvedValue([
      { id: "job-3", status: "killed", droppedOutputBytes: 3 },
    ])
    const r = await executeScript(
      { type: "execute_script", language: "bash", code: "sleep 30" },
      { signal: controller.signal }
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/cancelled/)
  })

  it("times out a supervisor job that outlives its budget", async () => {
    isTauriValue = false
    platformValue = "headless"
    const nowSpy = jest.spyOn(Date, "now")
    let t = 1_000_000
    nowSpy.mockImplementation(() => t)
    spawnScheduledBackgroundJobMock.mockResolvedValue({ id: "job-4", status: "running" })
    readBackgroundJobOutputMock.mockImplementation(async () => {
      t += 10 * 60 * 1000 // jump past the deadline on the first drain
      return { fromOffset: 0, nextOffset: 0, data: "", status: "running", hasMore: false }
    })
    killBackgroundJobMock.mockResolvedValue({ id: "job-4", status: "killed", stopInitiated: true })
    const r = await executeScript(
      { type: "execute_script", language: "bash", code: "sleep 999", timeout_secs: 1 },
      {}
    )
    nowSpy.mockRestore()
    expect(killBackgroundJobMock).toHaveBeenCalledWith("job-4")
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/timed out/)
  })

  it("resolveDefaultScriptRunner refuses hosts without shell", async () => {
    isTauriValue = false
    platformValue = "web"
    const { resolveDefaultScriptRunner } = await import("./script-executor")
    await expect(
      resolveDefaultScriptRunner()({ command: "x", cwd: ".", timeoutSecs: 1 })
    ).rejects.toThrow(/shell capability/)
  })

  it("uses an injected runner when provided", async () => {
    const runner = jest.fn(async () => ({
      stdout: "ok",
      stderr: "",
      exit_code: 0,
      timed_out: false,
      stdout_truncated: false,
      stderr_truncated: false,
    }))
    const r = await executeScript(
      { type: "execute_script", language: "python", code: "print(1)" },
      { runner }
    )
    expect(runner).toHaveBeenCalledWith(
      expect.objectContaining({ command: expect.stringContaining("python"), timeoutSecs: 300 })
    )
    expect(r.success).toBe(true)
    expect(mockedInvoke).not.toHaveBeenCalled()
  })

  it("rejects unsupported languages", async () => {
    const r = await executeScript({
      type: "execute_script",
      language: "rust",
      code: "fn main(){}",
    })
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/Unsupported script language/)
  })

  it("rejects go alongside other compiled languages", async () => {
    const r = await executeScript({
      type: "execute_script",
      language: "go",
      code: "package main",
    })
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/Unsupported/)
  })

  it("rejects fully unknown languages", async () => {
    const r = await executeScript({
      type: "execute_script",
      language: "cobol",
      code: "PROCEDURE DIVISION.",
    })
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/Unsupported/)
  })

  it("runs a python script via the local project environment and reports success", async () => {
    mockedInvoke.mockResolvedValueOnce({
      stdout: "hello\n",
      stderr: "",
      exit_code: 0,
      timed_out: false,
      stdout_truncated: false,
      stderr_truncated: false,
    })
    const r = await executeScript({
      type: "execute_script",
      language: "python",
      code: 'print("hello")',
      working_dir: "/tmp",
      timeout_secs: 60,
    })

    expect(r.success).toBe(true)
    expect(r.exit_code).toBe(0)
    expect(r.stdout).toBe("hello\n")
    expect(typeof r.duration_ms).toBe("number")
    expect(mockedInvoke).toHaveBeenCalledWith(
      "project_environment_execute",
      expect.objectContaining({ cwd: "/tmp", timeoutSecs: 60 })
    )
    expect(mockedInvoke.mock.calls[0][1].script.default).toContain("python")
  })

  it("reports a missing exit code as unknown", async () => {
    mockedInvoke.mockResolvedValueOnce({
      stdout: "",
      stderr: "",
      exit_code: null,
      timed_out: false,
      stdout_truncated: false,
      stderr_truncated: false,
    })
    const r = await executeScript({
      type: "execute_script",
      language: "bash",
      code: "echo hi",
    })
    expect(r.success).toBe(false)
    expect(r.exit_unknown).toBe(true)
    expect(r.exit_code).toBeUndefined()
  })

  it("reports a timeout error string", async () => {
    mockedInvoke.mockResolvedValueOnce({
      stdout: "",
      stderr: "",
      exit_code: null,
      timed_out: true,
      stdout_truncated: false,
      stderr_truncated: false,
    })
    const r = await executeScript({
      type: "execute_script",
      language: "bash",
      code: "sleep 1000",
      timeout_secs: 5,
    })
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/timed out after 5s/)
  })

  it("reports non-zero exit codes as failures", async () => {
    mockedInvoke.mockResolvedValueOnce({
      stdout: "",
      stderr: "fail",
      exit_code: 2,
      timed_out: false,
      stdout_truncated: false,
      stderr_truncated: false,
    })
    const r = await executeScript({
      type: "execute_script",
      language: "bash",
      code: "exit 2",
    })
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/exited with code 2/)
  })

  it("catches invoke failures and surfaces a generic error", async () => {
    mockedInvoke.mockRejectedValueOnce(new Error("shell missing"))
    const r = await executeScript({
      type: "execute_script",
      language: "bash",
      code: "echo 1",
    })
    expect(r.success).toBe(false)
    expect(r.error).toBe("shell missing")
  })

  it("coerces non-Error rejections to a string", async () => {
    mockedInvoke.mockRejectedValueOnce("boom")
    const r = await executeScript({
      type: "execute_script",
      language: "bash",
      code: "echo 1",
    })
    expect(r.error).toBe("boom")
  })

  it("clamps timeout_secs into [1, 300]", async () => {
    mockedInvoke.mockResolvedValueOnce({
      stdout: "",
      stderr: "",
      exit_code: 0,
      timed_out: false,
      stdout_truncated: false,
      stderr_truncated: false,
    })
    await executeScript({
      type: "execute_script",
      language: "bash",
      code: "echo 1",
      timeout_secs: 9999,
    })
    expect(mockedInvoke.mock.calls[0]?.[1]).toMatchObject({ timeoutSecs: 300 })
  })

  it("clamps timeout_secs <=0 to 1", async () => {
    mockedInvoke.mockResolvedValueOnce({
      stdout: "",
      stderr: "",
      exit_code: 0,
      timed_out: false,
      stdout_truncated: false,
      stderr_truncated: false,
    })
    await executeScript({
      type: "execute_script",
      language: "bash",
      code: "echo 1",
      timeout_secs: 0,
    })
    expect(mockedInvoke.mock.calls[0]?.[1]).toMatchObject({ timeoutSecs: 1 })
  })

  it("uses process.cwd() when no working_dir is supplied", async () => {
    mockedInvoke.mockResolvedValueOnce({
      stdout: "",
      stderr: "",
      exit_code: 0,
      timed_out: false,
      stdout_truncated: false,
      stderr_truncated: false,
    })
    await executeScript({
      type: "execute_script",
      language: "bash",
      code: "echo 1",
    })
    const args = mockedInvoke.mock.calls[0]?.[1] as { cwd: string }
    expect(typeof args.cwd).toBe("string")
    expect(args.cwd.length).toBeGreaterThan(0)
  })

  it("builds a node command for javascript", async () => {
    mockedInvoke.mockResolvedValueOnce({
      stdout: "",
      stderr: "",
      exit_code: 0,
      timed_out: false,
      stdout_truncated: false,
      stderr_truncated: false,
    })
    await executeScript({
      type: "execute_script",
      language: "js",
      code: "console.log(1)",
    })
    expect(mockedInvoke.mock.calls[0][1].script.default).toMatch(/node -e/)
  })

  it("builds a tsx command for typescript", async () => {
    mockedInvoke.mockResolvedValueOnce({
      stdout: "",
      stderr: "",
      exit_code: 0,
      timed_out: false,
      stdout_truncated: false,
      stderr_truncated: false,
    })
    await executeScript({
      type: "execute_script",
      language: "ts",
      code: "const x: number = 1\nconsole.log(x)",
    })
    const cmd = mockedInvoke.mock.calls[0][1].script.default
    expect(cmd).toContain(Buffer.from("const x: number = 1\nconsole.log(x)").toString("base64"))
    expect(cmd).not.toContain("console.log")
  })

  it.each([
    ["windows", "python", "^python -c "],
    ["windows", "python3", "^python3 -c "],
    ["macos", "python", "^python3 -c "],
    ["linux", "python3", "^python3 -c "],
    ["windows", "powershell", "^powershell -EncodedCommand "],
    ["windows", "pwsh", "^pwsh -EncodedCommand "],
    ["macos", "powershell", "^pwsh -EncodedCommand "],
    ["linux", "pwsh", "^pwsh -EncodedCommand "],
    ["linux", "sh", "[|] sh$"],
    ["macos", "bash", "[|] bash$"],
  ] as const)(
    "T041 %s %s selects the same interpreter for desktop and supervised jobs",
    async (os, language, pattern) => {
      mockHostOs = os
      const action = {
        type: "execute_script" as const,
        language,
        code: "fixture",
        args: ["alpha beta", ""],
      }
      mockedInvoke.mockResolvedValueOnce({ stdout: "", stderr: "", exit_code: 0, timed_out: false })
      await expect(executeScript(action)).resolves.toMatchObject({ success: true })
      const command = mockedInvoke.mock.calls[0][1].script.default
      isTauriValue = false
      platformValue = "headless"
      spawnScheduledBackgroundJobMock.mockResolvedValueOnce({
        id: "probe",
        status: "exited",
        exitCode: 0,
      })
      readBackgroundJobOutputMock.mockResolvedValueOnce({
        fromOffset: 0,
        nextOffset: 0,
        data: "",
        status: "exited",
        exitCode: 0,
        hasMore: false,
      })
      await expect(executeScript(action)).resolves.toMatchObject({ success: true })
      expect(command).toMatch(new RegExp(pattern))
      expect(spawnScheduledBackgroundJobMock).toHaveBeenCalledWith(
        expect.objectContaining({ command })
      )
    }
  )

  it("builds a Windows PowerShell command for powershell", async () => {
    mockHostOs = "windows"
    mockedInvoke.mockResolvedValueOnce({
      stdout: "",
      stderr: "",
      exit_code: 0,
      timed_out: false,
      stdout_truncated: false,
      stderr_truncated: false,
    })
    await executeScript({
      type: "execute_script",
      language: "powershell",
      code: "Write-Host hi",
    })
    expect(mockedInvoke.mock.calls[0][1].script.default).toMatch(/powershell -EncodedCommand/)
  })

  it("builds a ruby command for ruby", async () => {
    mockedInvoke.mockResolvedValueOnce({
      stdout: "",
      stderr: "",
      exit_code: 0,
      timed_out: false,
      stdout_truncated: false,
      stderr_truncated: false,
    })
    await executeScript({
      type: "execute_script",
      language: "ruby",
      code: "puts 1",
    })
    const cmd = mockedInvoke.mock.calls[0][1].script.default
    expect(cmd).toMatch(/ruby -rjson -e/)
    expect(cmd).not.toContain("$(")
  })
})

describe("validateScript", () => {
  it("flags empty code", () => {
    const r = validateScript("python", "   ")
    expect(r.valid).toBe(false)
    expect(r.errors).toEqual(expect.arrayContaining([expect.stringMatching(/empty/i)]))
  })

  it("flags missing language", () => {
    const r = validateScript("", "print(1)")
    expect(r.valid).toBe(false)
  })

  it("flags rm -rf as a hard error in any language", () => {
    const r = validateScript("python", 'import os; os.system("rm -rf /")')
    expect(r.valid).toBe(false)
  })

  it("flags format c: as a hard error", () => {
    const r = validateScript("powershell", "format c:")
    expect(r.valid).toBe(false)
  })

  it("warns about os.system in python", () => {
    const r = validateScript("python", 'import os\nos.system("ls")')
    expect(r.warnings.length).toBeGreaterThan(0)
  })

  it("warns about subprocess in python", () => {
    const r = validateScript("python3", 'subprocess.call(["ls"])')
    expect(r.warnings.length).toBeGreaterThan(0)
  })

  it("warns about eval/exec in python", () => {
    const r = validateScript("python", 'eval("1+1")\nexec("y=2")')
    expect(r.warnings.length).toBeGreaterThan(0)
  })

  it("warns about eval / new Function in javascript", () => {
    const r = validateScript("javascript", 'eval("1");\nnew Function("return 1")();')
    expect(r.warnings.length).toBeGreaterThan(0)
  })

  it("warns about eval in typescript", () => {
    const r = validateScript("typescript", 'eval("x")')
    expect(r.warnings.length).toBeGreaterThan(0)
  })

  it("flags fork bombs in shell scripts", () => {
    const r = validateScript("bash", ":() {:|")
    expect(r.valid).toBe(false)
  })

  it("flags direct disk writes in shell scripts", () => {
    const r = validateScript("sh", "echo > /dev/sda")
    expect(r.valid).toBe(false)
  })

  it("falls through to common rules for unrecognised languages", () => {
    const r = validateScript("cobol", "nothing dangerous")
    expect(r.valid).toBe(true)
    expect(r.warnings).toEqual([])
  })

  it("flags scripts larger than 1MB", () => {
    const big = "a".repeat(1024 * 1024 + 1)
    const r = validateScript("python", big)
    expect(r.valid).toBe(false)
    expect(r.errors).toEqual(expect.arrayContaining([expect.stringMatching(/maximum size/)]))
  })
})

describe("getScriptTemplate / getSupportedLanguages", () => {
  it("returns python template", () => {
    expect(getScriptTemplate("python")).toMatch(/print/)
    expect(getScriptTemplate("python3")).toMatch(/print/)
  })

  it("returns javascript / typescript / shell / powershell / ruby templates", () => {
    expect(getScriptTemplate("js")).toMatch(/console\.log/)
    expect(getScriptTemplate("javascript")).toMatch(/console\.log/)
    expect(getScriptTemplate("ts")).toMatch(/console\.log/)
    expect(getScriptTemplate("typescript")).toMatch(/console\.log/)
    expect(getScriptTemplate("bash")).toMatch(/^#!\/bin\/bash/)
    expect(getScriptTemplate("sh")).toMatch(/^#!\/bin\/sh/)
    expect(getScriptTemplate("shell")).toMatch(/^#!\/bin\/bash/)
    expect(getScriptTemplate("powershell")).toMatch(/Write-Host/)
    expect(getScriptTemplate("pwsh")).toMatch(/Write-Host/)
    expect(getScriptTemplate("ruby")).toMatch(/puts/)
  })

  it("returns empty string for unknown languages", () => {
    expect(getScriptTemplate("rust")).toBe("")
  })

  it("exposes the supported language list", () => {
    expect(getSupportedLanguages()).toEqual(
      expect.arrayContaining(["python", "javascript", "typescript", "bash", "powershell", "ruby"])
    )
  })
})
