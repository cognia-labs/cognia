import { PassThrough } from "node:stream"

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { nativeBinaryName } from "../runtime/native-binary"

import {
  cancelUndeliveredRun,
  createWorkerWorkspaceClient,
  isRunBeginIndeterminate,
  openWorkerTurnCapture,
  resolveWorkerWorkspaceHelper,
  WorkerWorkspaceError,
  type WorkerWorkspaceCapture,
} from "./workspace-client"

describe("createWorkerWorkspaceClient", () => {
  function server(requestTimeoutMs?: number) {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const stdin = new PassThrough()
    const child = Object.assign(new PassThrough(), { stdout, stderr, stdin, kill: jest.fn() })
    const requests: Array<{ id: string; method: string; params: unknown }> = []
    stdin.on("data", (value) => requests.push(JSON.parse(String(value))))
    stdin.on("finish", () => child.emit("close", 0))
    const spawn = jest.fn(() => child as never)
    const client = createWorkerWorkspaceClient({
      dataDir: "/worker-data",
      helperPath: "helper",
      spawn,
      requestTimeoutMs,
    })
    return { client, child, stdout, requests, spawn }
  }

  it("keeps one serve process alive across begin/settle and matches out-of-order replies", async () => {
    const { client, child, stdout, requests, spawn } = server()
    const capture = client.openCapture()
    const input = {
      taskId: "task",
      sessionId: "session",
      runId: "run",
      agentId: "builtin",
      agentKind: "in-app",
      workspaceRoot: "/repo",
      observeInPlace: true as const,
    }
    const first = capture.begin(input)
    const second = capture.listTasks("session")
    expect(requests).toEqual([
      expect.objectContaining({ method: "begin", params: { input } }),
      expect.objectContaining({ method: "listTasks", params: { sessionId: "session" } }),
    ])
    stdout.write(JSON.stringify({ id: requests[1].id, result: [] }) + "\n")
    stdout.write(
      JSON.stringify({
        id: requests[0].id,
        result: { runId: "run", executionRoot: "/repo", isolationKind: "observed" },
      }) + "\n"
    )
    await expect(second).resolves.toEqual([])
    await expect(first).resolves.toMatchObject({ runId: "run" })
    const settled = capture.settle("run", "cancelled")
    stdout.write(JSON.stringify({ id: requests[2].id, result: [] }) + "\n")
    await expect(settled).resolves.toEqual([])
    expect(requests[2]).toMatchObject({
      method: "settle",
      params: { runId: "run", finalState: "cancelled" },
    })
    const quarantine = capture.markExecutorUnconfirmed("run")
    stdout.write(JSON.stringify({ id: requests[3].id, result: null }) + "\n")
    await quarantine
    expect(requests[3]).toMatchObject({
      method: "markExecutorUnconfirmed",
      params: { runId: "run" },
    })
    const task = capture.getTask("task")
    stdout.write(JSON.stringify({ id: requests.at(-1)!.id, result: null }) + "\n")
    await expect(task).resolves.toBeNull()
    expect(requests.pop()).toMatchObject({ method: "getTask", params: { taskId: "task" } })
    const recovered = capture.settle("run", "failed", true)
    stdout.write(JSON.stringify({ id: requests[4].id, result: [] }) + "\n")
    await recovered
    expect(requests[4]).toMatchObject({
      method: "settle",
      params: { runId: "run", finalState: "failed", executorStopped: true },
    })
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(spawn).toHaveBeenCalledWith(
      "helper",
      ["serve", "--data-dir", "/worker-data"],
      expect.any(Object)
    )
    await capture.close()
    expect(child.stdin.writableEnded).toBe(true)
  })

  it("rejects malformed helper output and every outstanding request", async () => {
    const { client, stdout } = server()
    const capture = client.openCapture()
    const first = capture.getPatch("run")
    const second = capture.listRuns("task")
    stdout.write("{broken-json}\n")
    await expect(first).rejects.toThrow(/invalid.*response/i)
    await expect(second).rejects.toThrow(/invalid.*response/i)
    await capture.close()
  })

  it.each([false, true])(
    "bounds oversized response lines even across chunks (newline: %s)",
    async (newline) => {
      const { client, stdout } = server()
      const capture = client.openCapture()
      const reading = capture.getPatch("run")
      stdout.write("a".repeat(8 * 1024 * 1024))
      stdout.write("b".repeat(8 * 1024 * 1024 + 1) + (newline ? "\n" : ""))
      await expect(reading).rejects.toThrow(/response/i)
      await capture.close()
    }
  )

  it("assembles split UTF-8 replies and rejects truncated output on exit", async () => {
    const { client, child, stdout, requests } = server()
    const capture = client.openCapture()
    const first = capture.readDiff("run", "雪.txt")
    const encoded = Buffer.from(JSON.stringify({ id: requests[0].id, result: "雪 ☃" }) + "\n")
    for (const byte of encoded) stdout.write(Buffer.from([byte]))
    await expect(first).resolves.toBe("雪 ☃")
    const second = capture.getPatch("run")
    stdout.write('{"id":')
    child.emit("close", 0)
    await expect(second).rejects.toMatchObject({ code: "helper_exited" })
    await capture.close()
  })

  it("rejects pending requests on close and rejects further work", async () => {
    const { client } = server()
    const capture = client.openCapture()
    const pending = capture.listRuns("task")
    const rejection = expect(pending).rejects.toMatchObject({ code: "helper_exited" })
    await capture.close()
    await rejection
    await expect(capture.listTasks()).rejects.toThrow(/closed|exited/)
  })

  it("times out a wedged helper and clears all pending requests", async () => {
    const { client, child } = server(5)
    const capture = client.openCapture()
    const first = capture.getPatch("run")
    const second = capture.listTasks()
    await Promise.all([
      expect(first).rejects.toMatchObject({ code: "helper_timeout" }),
      expect(second).rejects.toMatchObject({ code: "helper_timeout" }),
    ])
    expect(child.kill).toHaveBeenCalledTimes(1)
    await capture.close()
  })

  it("reads several answers and the start of another from one chunk", async () => {
    const { client, stdout, requests } = server()
    const capture = client.openCapture()
    const reads = [capture.listTasks(), capture.listTasks(), capture.readDiff("run", "a.txt")]
    const lines = requests.map(({ id }, index) => JSON.stringify({ id, result: `r${index}` }))
    stdout.write(`${lines[0]}\n${lines[1]}\n${lines[2].slice(0, 9)}`)
    stdout.write(`${lines[2].slice(9)}\n`)
    await expect(Promise.all(reads)).resolves.toEqual(["r0", "r1", "r2"])
    await capture.close()
  })

  it("searches each piece of a long answer once, however finely it arrives", async () => {
    const { client, child, requests } = server()
    const capture = client.openCapture()
    const reading = capture.readDiff("run", "big.txt")
    const diff = "x".repeat(512 * 1024)
    const line = JSON.stringify({ id: requests[0].id, result: diff }) + "\n"
    const searched: number[] = []
    const indexOf = String.prototype.indexOf
    const spy = jest.spyOn(String.prototype, "indexOf").mockImplementation(function (
      this: string,
      search: string,
      from?: number
    ) {
      if (search === "\n") searched.push(this.length - (from ?? 0))
      return indexOf.call(this, search, from)
    })
    try {
      // Straight to the reader: a PassThrough may join the pieces first.
      for (let at = 0; at < line.length; at += 4096)
        child.stdout.emit("data", line.slice(at, at + 4096))
    } finally {
      spy.mockRestore()
    }
    await expect(reading).resolves.toBe(diff)
    expect(searched.reduce((sum, length) => sum + length, 0)).toBeLessThanOrEqual(line.length)
    await capture.close()
  })

  describe("a command the helper is started for", () => {
    function start(requestTimeoutMs?: number) {
      const child = Object.assign(new PassThrough(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: new PassThrough(),
        kill: jest.fn(),
      })
      const client = createWorkerWorkspaceClient({
        dataDir: "/worker-data",
        helperPath: "helper",
        spawn: () => child as never,
        requestTimeoutMs,
      })
      return { client, child }
    }

    it.each(["", '{"bindingRef":'])(
      "stops a helper that never finishes, having written %j",
      async (written) => {
        const { client, child } = start(5)
        const listing = client.list()
        child.stdout.write(written)
        await expect(listing).rejects.toMatchObject({ code: "helper_timeout" })
        expect(child.kill).toHaveBeenCalledTimes(1)
        // Its exit comes after the answer and changes nothing.
        child.emit("close", null)
      }
    )

    it("leaves no deadline behind an answer or a failed start", async () => {
      jest.useFakeTimers()
      try {
        const answered = start()
        const listing = answered.client.list()
        answered.child.stdout.write("[]")
        await Promise.resolve()
        answered.child.emit("close", 0)
        await expect(listing).resolves.toEqual([])
        const missing = start()
        const failed = missing.client.list()
        missing.child.emit("error", new Error("spawn helper ENOENT"))
        await expect(failed).rejects.toThrow("ENOENT")
        expect(jest.getTimerCount()).toBe(0)
      } finally {
        jest.useRealTimers()
      }
    })

    it("gives maintenance longer than a request, but not forever", async () => {
      jest.useFakeTimers()
      try {
        const { client, child } = start(5)
        const settled = jest.fn()
        const maintaining = client.maintain().finally(settled)
        maintaining.catch(() => undefined)
        await jest.advanceTimersByTimeAsync(10 * 60_000)
        expect(settled).not.toHaveBeenCalled()
        await jest.advanceTimersByTimeAsync(20 * 60_000)
        await expect(maintaining).rejects.toMatchObject({ code: "helper_timeout" })
        expect(child.kill).toHaveBeenCalledTimes(1)
      } finally {
        jest.useRealTimers()
      }
    })
  })

  it("caps in-flight request ownership at 64", async () => {
    const { client, stdout, requests } = server()
    const capture = client.openCapture()
    const pending = Array.from({ length: 64 }, () => capture.listTasks())
    await expect(capture.listTasks()).rejects.toMatchObject({ code: "request_limit" })
    expect(requests).toHaveLength(64)
    for (const request of requests)
      stdout.write(JSON.stringify({ id: request.id, result: [] }) + "\n")
    await Promise.all(pending)
    await capture.close()
  })

  it("rejects over-budget requests before sending them and surfaces typed helper errors", async () => {
    const { client, stdout, requests } = server()
    const capture = client.openCapture()
    await expect(capture.readDiff("run", "a".repeat(256 * 1024))).rejects.toThrow(/request.*limit/i)
    expect(requests).toEqual([])
    const read = capture.getPatch("run")
    stdout.write(
      JSON.stringify({
        id: requests[0].id,
        error: { code: "not_found", message: "run not found" },
      }) + "\n"
    )
    await expect(read).rejects.toMatchObject({ code: "not_found", message: "run not found" })
    await capture.close()
  })

  it("invokes the Task Workspace helper with stable refs and parses JSON", async () => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const stdin = new PassThrough()
    const process = Object.assign(new PassThrough(), { stdout, stderr, stdin })
    const spawn = jest.fn(() => process as never)
    const client = createWorkerWorkspaceClient({
      dataDir: "/worker-data",
      helperPath: "/bin/cognia-task-workspace-worker",
      spawn,
    })

    const pending = client.bind("repository:project-1:repo-1", "/work/repo")
    stdout.write(
      `${JSON.stringify({
        bindingRef: "repository:project-1:repo-1",
        sourceRoot: "/work/repo",
        gitCommonDir: "/work/repo/.git",
        repositoryFingerprint: "sha256:test",
        createdAt: 1,
        updatedAt: 1,
      })}\n`
    )
    process.emit("close", 0)

    await expect(pending).resolves.toMatchObject({
      bindingRef: "repository:project-1:repo-1",
    })
    expect(spawn).toHaveBeenCalledWith(
      "/bin/cognia-task-workspace-worker",
      [
        "bind",
        "--data-dir",
        "/worker-data",
        "--repository-ref",
        "repository:project-1:repo-1",
        "--path",
        "/work/repo",
      ],
      expect.objectContaining({ stdio: ["pipe", "pipe", "pipe"] })
    )
  })

  it("surfaces helper failures without accepting partial stdout", async () => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const stdin = new PassThrough()
    const process = Object.assign(new PassThrough(), { stdout, stderr, stdin })
    const client = createWorkerWorkspaceClient({
      dataDir: "/worker-data",
      helperPath: "helper",
      spawn: () => process as never,
    })
    const pending = client.resolve("repository:project-1:missing")
    stdout.write('{"bindingRef":"forged"}\n')
    stderr.write("workspace source is not bound")
    process.emit("close", 1)

    await expect(pending).rejects.toThrow("workspace source is not bound")
  })

  it("finds this platform's helper in the package, and says when it has none", () => {
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-helper-"))
    const cwd = jest.spyOn(process, "cwd").mockReturnValue(dist)
    const resolve = () =>
      resolveWorkerWorkspaceHelper(
        {},
        pathToFileURL(path.join(dist, "chunks", "workspace-client.mjs")).href,
        path.join(dist, "node")
      )
    try {
      // The package a Linux runner built used to carry only a Linux helper.
      const foreign = path.join(dist, "native", "other-os", "cognia-task-workspace-worker")
      fs.mkdirSync(path.dirname(foreign), { recursive: true })
      fs.writeFileSync(foreign, "", { mode: 0o755 })
      expect(resolve).toThrow(`no Task Workspace helper for ${process.platform}-${process.arch}`)

      const own = path.join(
        dist,
        "native",
        `${process.platform}-${process.arch}`,
        nativeBinaryName("cognia-task-workspace-worker")
      )
      fs.mkdirSync(path.dirname(own), { recursive: true })
      fs.writeFileSync(own, "", { mode: 0o755 })
      expect(resolve()).toBe(own)
    } finally {
      cwd.mockRestore()
      fs.rmSync(dist, { recursive: true, force: true })
    }
  })
})

describe("cancelUndeliveredRun", () => {
  const capture = (settle: jest.Mock) =>
    ({ settle, close: jest.fn(async () => undefined) }) as unknown as WorkerWorkspaceCapture

  it("cancels through the helper that began the run", async () => {
    const owner = capture(jest.fn(async () => []))
    const openCapture = jest.fn()
    await cancelUndeliveredRun(owner, "run", openCapture)
    expect(owner.settle).toHaveBeenCalledWith("run", "cancelled")
    expect(owner.close).toHaveBeenCalledTimes(1)
    expect(openCapture).not.toHaveBeenCalled()
  })

  it("releases the run through a new helper only after a dead one has exited", async () => {
    const owner = capture(jest.fn(async () => Promise.reject(new Error("helper exited"))))
    const recovery = capture(jest.fn(async () => []))
    await cancelUndeliveredRun(owner, "run", () => {
      expect(owner.close).toHaveBeenCalledTimes(1)
      return recovery
    })
    expect(recovery.settle).toHaveBeenCalledWith("run", "cancelled", true)
    expect(recovery.close).toHaveBeenCalledTimes(1)
  })

  it("does not replace the original failure when no helper can be opened", async () => {
    const owner = capture(jest.fn(async () => Promise.reject(new Error("helper exited"))))
    await expect(
      cancelUndeliveredRun(owner, "run", () => {
        throw new Error("spawn failed")
      })
    ).resolves.toBeUndefined()
  })

  it("treats only an answered refusal as proof that no run was stored", () => {
    expect(isRunBeginIndeterminate(new WorkerWorkspaceError("capture_refused", "x"))).toBe(false)
    expect(isRunBeginIndeterminate(new WorkerWorkspaceError("request_failed", "x"))).toBe(false)
    expect(isRunBeginIndeterminate(new WorkerWorkspaceError("helper_timeout", "x"))).toBe(true)
    expect(isRunBeginIndeterminate(new WorkerWorkspaceError("helper_exited", "x"))).toBe(true)
  })
})

describe("openWorkerTurnCapture executor proof", () => {
  const input = {
    taskId: "task",
    sessionId: "session",
    runId: "run",
    agentId: "builtin",
    agentKind: "in-app" as const,
    workspaceRoot: "/repo",
  }
  function owner(supportsQuarantine = true) {
    return {
      assertExecutionAllowed: jest.fn(async () => undefined),
      begin: jest.fn(async () => ({
        ...input,
        executionRoot: input.workspaceRoot,
        workspaceId: null,
        isolationKind: "observed",
        ...(supportsQuarantine ? { executorStopUnconfirmed: false } : {}),
      })),
      settle: jest.fn(async () => []),
      markExecutorUnconfirmed: jest.fn(async () => undefined),
      close: jest.fn(async () => undefined),
    }
  }

  it("persists uncertainty before closing the owner without publishing a patch", async () => {
    const capture = owner()
    const turn = await openWorkerTurnCapture(
      { input, persist: true },
      { dataDir: "/data", openCapture: () => capture as never }
    )
    await expect(turn.finish("failed", false)).resolves.toMatchObject({
      available: false,
      reason: "capture-failed",
      runId: "run",
      workspaceRoot: "/repo",
    })
    expect(capture.markExecutorUnconfirmed).toHaveBeenCalledWith("run")
    expect(capture.settle).not.toHaveBeenCalled()
    expect(capture.close).toHaveBeenCalledTimes(1)
  })

  it("rejects an old helper before an executor can start", async () => {
    const capture = owner(false)
    const turn = await openWorkerTurnCapture(
      { input, persist: true },
      { dataDir: "/data", openCapture: () => capture as never }
    )
    await expect(turn.finish("ready")).resolves.toEqual({
      available: false,
      reason: "capture-failed",
    })
    expect(capture.close).toHaveBeenCalledTimes(1)
    expect(capture.settle).toHaveBeenCalledWith("run", "cancelled")
    expect(capture.markExecutorUnconfirmed).not.toHaveBeenCalled()
  })

  it("propagates authoritative root refusal instead of treating it as unavailable support", async () => {
    const capture = owner()
    capture.begin.mockRejectedValueOnce(
      new WorkerWorkspaceError("capture_refused", "local workspace observation is already active")
    )
    await expect(
      openWorkerTurnCapture(
        { input, persist: true },
        { dataDir: "/data", openCapture: () => capture as never }
      )
    ).rejects.toMatchObject({ code: "capture_refused" })
    expect(capture.close).toHaveBeenCalledTimes(1)
    expect(capture.settle).not.toHaveBeenCalled()
  })

  it("checks untracked admission without opening a run or creating capture bytes", async () => {
    const capture = owner()
    const turn = await openWorkerTurnCapture(
      { input, persist: false },
      { dataDir: "/data", openCapture: () => capture as never }
    )
    expect(capture.assertExecutionAllowed).toHaveBeenCalledWith("/repo")
    expect(capture.begin).not.toHaveBeenCalled()
    expect(capture.settle).not.toHaveBeenCalled()
    expect(capture.close).toHaveBeenCalledTimes(1)
    await expect(turn.finish("ready")).resolves.toEqual({
      available: false,
      reason: "persistence-disabled",
    })
  })

  it("rejects mismatched inherited execution ownership before a provider can start", async () => {
    const inherited = {
      sessionId: "other-session",
      taskId: "worker",
      runId: "worker-run",
      workspaceRoot: "/source",
      executionRoot: "/repo",
      settle: jest.fn(async () => {}),
      markExecutorUnconfirmed: jest.fn(async () => {}),
      close: jest.fn(async () => {}),
    }
    await expect(
      openWorkerTurnCapture({ input, persist: true, inherited }, { dataDir: "/data" })
    ).rejects.toMatchObject({ code: "capture_refused" })
    expect(inherited.close).toHaveBeenCalledTimes(1)
    expect(inherited.markExecutorUnconfirmed).toHaveBeenCalledTimes(1)
    expect(inherited.settle).not.toHaveBeenCalled()
  })

  it("closes compatible ownership after unknown mark delivery and keeps the receipt unavailable", async () => {
    const capture = owner()
    capture.markExecutorUnconfirmed.mockRejectedValueOnce(new Error("unknown method"))
    const turn = await openWorkerTurnCapture(
      { input, persist: true },
      { dataDir: "/data", openCapture: () => capture as never }
    )
    const unavailable = await turn.finish("failed", false)
    expect(unavailable).toMatchObject({ available: false, reason: "capture-failed", runId: "run" })
    expect(capture.close).toHaveBeenCalledTimes(1)
    expect(capture.settle).not.toHaveBeenCalled()
    await expect(turn.finish("failed", false)).resolves.toBe(unavailable)
    await expect(turn.finish("failed", true)).resolves.toMatchObject({
      available: false,
      reason: "capture-failed",
    })
    expect(capture.settle).not.toHaveBeenCalled()
    expect(capture.close).toHaveBeenCalledTimes(1)
  })

  it("closes inherited ownership after unknown mark delivery without normal settlement", async () => {
    const inherited = {
      sessionId: "session",
      taskId: "worker-task",
      runId: "worker-run",
      workspaceRoot: "/source",
      executionRoot: "/repo",
      settle: jest.fn(async () => {}),
      markExecutorUnconfirmed: jest.fn(async () => {
        throw new Error("delivery unknown")
      }),
      close: jest.fn(async () => {}),
    }
    const turn = await openWorkerTurnCapture(
      { input, persist: true, inherited },
      { dataDir: "/data" }
    )
    await expect(turn.finish("failed", false)).resolves.toMatchObject({
      available: false,
      runId: "worker-run",
      workspaceRoot: "/source",
    })
    expect(inherited.close).toHaveBeenCalledTimes(1)
    await expect(turn.finish("failed", true)).resolves.toMatchObject({
      available: false,
      reason: "capture-failed",
    })
    expect(inherited.settle).not.toHaveBeenCalled()
    expect(inherited.close).toHaveBeenCalledTimes(1)
  })
})

const nativeHelper = process.env.COGNIA_TEST_WORKSPACE_HELPER
;(nativeHelper ? it.each : it.skip.each)(["before-delivery", "after-delivery"])(
  "retains native quarantine through unknown mark outcome (%s) and closes the helper for explicit recovery",
  async (delivery) => {
    const output = path.resolve(".cache/turn-diff-fix-2026-10-30/cli")
    fs.mkdirSync(output, { recursive: true })
    const root = fs.mkdtempSync(path.join(output, "mark-delivery-"))
    const cwd = path.join(root, "cwd")
    fs.mkdirSync(cwd)
    const file = path.join(cwd, "observed.txt")
    fs.writeFileSync(file, "base\n")
    const client = createWorkerWorkspaceClient({
      dataDir: path.join(root, "data"),
      helperPath: nativeHelper,
    })
    const owner = client.openCapture()
    const input = {
      taskId: "task",
      sessionId: "session",
      runId: "run",
      agentId: "builtin",
      agentKind: "in-app" as const,
      workspaceRoot: cwd,
    }
    try {
      const turn = await openWorkerTurnCapture(
        { input, persist: true },
        {
          dataDir: path.join(root, "data"),
          openCapture: () => ({
            ...owner,
            async markExecutorUnconfirmed(runId) {
              if (delivery === "after-delivery") await owner.markExecutorUnconfirmed(runId)
              throw new Error("mark outcome unknown")
            },
          }),
        }
      )
      fs.writeFileSync(file, "still-live-writer\n")
      await expect(turn.finish("failed", false)).resolves.toMatchObject({
        available: false,
        reason: "capture-failed",
        runId: "run",
      })
      const review = client.openCapture()
      try {
        expect(await review.getPatch("run")).toBeNull()
        expect(await review.listRuns("task")).toMatchObject([
          { state: "settling", executorStopUnconfirmed: true },
        ])
        await expect(review.settle("run", "failed")).rejects.toThrow()
        await review.settle("run", "failed", true)
        expect(await review.getPatch("run")).toBeNull()
        expect(await review.listRuns("task")).toMatchObject([
          { state: "failed", executorStopUnconfirmed: false },
        ])
        await review.begin({ ...input, taskId: "next", runId: "next", observeInPlace: true })
        await review.settle("next", "cancelled")
      } finally {
        await review.close()
      }
    } finally {
      await owner.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
)
;(nativeHelper ? it : it.skip)(
  "captures and exactly undoes Unicode Local edits through the actual persistent helper",
  async () => {
    const cache = path.resolve(".cache")
    fs.mkdirSync(cache, { recursive: true })
    const root = fs.mkdtempSync(path.join(cache, "cli-turn-diff-"))
    const cwd = path.join(root, "repo")
    fs.mkdirSync(cwd)
    const relative = "a old 雪.txt"
    const file = path.join(cwd, relative)
    const baseline = Buffer.from("a/old/path\nb/new/path\n原始雪 ☃\n", "utf8")
    const edited = Buffer.from("a/old/path\nb/new/replaced\n修改雪 ☃\nextra λ\n", "utf8")
    fs.writeFileSync(file, baseline)
    const capture = createWorkerWorkspaceClient({
      helperPath: nativeHelper,
      dataDir: path.join(root, "data"),
    }).openCapture()
    try {
      const run = await capture.begin({
        taskId: "cli:session",
        sessionId: "session",
        runId: "cli-run",
        agentId: "builtin",
        agentKind: "in-app",
        workspaceRoot: cwd,
        observeInPlace: true,
        base: { kind: "workingState" },
      })
      expect(run).toMatchObject({
        runId: "cli-run",
        taskId: "cli:session",
        isolationKind: "observed",
        executionRoot: fs.realpathSync(cwd),
      })
      fs.writeFileSync(file, edited)
      const resources = await capture.settle("cli-run", "ready")
      expect(resources).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: relative, kind: "modified" })])
      )
      expect(await capture.getPatch("cli-run")).toMatchObject({
        state: "applied",
        reversible: true,
      })
      const diff = await capture.readDiff("cli-run", relative)
      expect(diff).toContain("-b/new/path")
      expect(diff).toContain("+修改雪 ☃")
      expect((await capture.listTasks("session")).map((task) => task.taskId)).toContain(
        "cli:session"
      )
      expect((await capture.listRuns("cli:session")).map((run) => run.state)).toEqual(["ready"])
      await expect(capture.undo("cli-run")).resolves.toMatchObject({ state: "reverted" })
      expect(fs.readFileSync(file)).toEqual(baseline)
    } finally {
      await capture.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  },
  30_000
)
