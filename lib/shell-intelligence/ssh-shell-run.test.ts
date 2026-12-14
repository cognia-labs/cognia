const personStart = jest.fn()
const openWorkspace = jest.fn((_binding: unknown) => ({ personStart }))
jest.mock("@/lib/terminal/lightweight-ssh-workspace", () => ({
  openLightweightSshWorkspace: (binding: unknown) => openWorkspace(binding),
}))
jest.mock("@/lib/terminal/saved-ssh-hosts", () => ({
  readSavedSshHosts: () => [
    { id: "ssh-1", name: "prod", host: "10.0.0.5", username: "me", hostScope: "local" },
  ],
}))
jest.mock("@/lib/tauri/transport-instance", () => ({
  localTransport: { call: jest.fn(() => Promise.reject(new Error("no desktop in tests"))) },
}))

import type { SshExecJobRecord, SshExecJobSlice } from "@/lib/terminal/ssh-exec-jobs"
import type { ShellJobCopy } from "./shell-job"
import {
  __resetShellJobRunsForTests,
  getShellJobRun,
  MAX_CONSECUTIVE_FAILURES,
  shellJobCardMessageId,
  shellJobResultMessageId,
} from "./shell-job-run"
import {
  reattachSshShellRun,
  startSshShellLine,
  type SshShellJobApi,
  type SshShellJobBlock,
} from "./ssh-shell-run"

const copy: ShellJobCopy = {
  header: (command, status) => `$ ${command} (${status})`,
  statusExit: (code) => `exit ${code}`,
  statusKilled: "stopped",
  statusInterrupted: "interrupted",
  statusFailed: "failed",
  noOutput: "(no output)",
  truncated: "(see Job Center)",
  movedToBackground: (command) => `${command} moved`,
  lost: (command, error) => `${command} lost: ${error}`,
  remoteMovedToBackground: (command, host) => `${command} moved on ${host}`,
  remoteFailed: (command, host, error) => `${command} failed on ${host}: ${error}`,
  remoteLost: (command, host, error) => `${command} lost on ${host}: ${error}`,
  remoteStopUnconfirmed: (host) => `${host} never confirmed`,
  remoteTruncated: "(remote clipped)",
}

const binding = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }

const block: SshShellJobBlock = {
  kind: "shell-job",
  jobId: "ssh-job-1",
  sessionId: "sess-1",
  command: "make test",
  cwd: "/srv/app",
  remote: { kind: "ssh", profileId: "ssh-1", label: "prod:/srv/app" },
}

function slice(over: Partial<SshExecJobSlice> = {}): SshExecJobSlice {
  return {
    fromOffset: 0,
    nextOffset: 0,
    data: "",
    status: "running",
    exitCode: null,
    hasMore: false,
    droppedBytes: 0,
    ...over,
  }
}

/** The id the last `started` seam registered; a record names it by default. */
let liveJobId = "ssh-job-1"

/** A `start` seam that registers the job the way `personStart` would. */
function started() {
  return jest.fn(async (jobId: string) => {
    liveJobId = jobId
  })
}

function record(over: Partial<SshExecJobRecord> = {}): SshExecJobRecord {
  return {
    id: liveJobId,
    sessionId: "sess-1",
    command: "make test",
    cwd: "/srv/app",
    label: null,
    host: "me@10.0.0.5",
    status: "running",
    exitCode: null,
    signal: null,
    startedAtMs: 0,
    endedAtMs: null,
    totalOutputBytes: 0,
    firstRetainedOffset: 0,
    stopping: false,
    stopConfirmed: null,
    detail: null,
    hostKeyFingerprint: "SHA256:x",
    transport: "russh",
    ...over,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function api(over: Partial<SshShellJobApi> = {}): SshShellJobApi {
  return {
    list: jest.fn().mockResolvedValue([]),
    read: jest.fn().mockResolvedValue(slice()),
    wait: jest.fn().mockResolvedValue(slice()),
    tail: jest.fn().mockResolvedValue(slice()),
    cancel: jest.fn().mockResolvedValue(true),
    ...over,
  }
}

function transcript() {
  const upsert = jest.fn().mockResolvedValue(undefined)
  return { upsert, transcript: { upsert } }
}

/** Resolve once the run following `jobId` has left the registry. */
async function settled(jobId: string) {
  for (let i = 0; i < 100 && getShellJobRun(jobId); i += 1) {
    await new Promise((r) => setTimeout(r, 0))
  }
}

function lastText(upsert: jest.Mock, id: string): string | undefined {
  const calls = upsert.mock.calls.filter(([, message]) => message.id === id)
  const message = calls.at(-1)?.[1] as { parts: Array<{ type: string; text?: string }> } | undefined
  return message?.parts[0]?.text
}

afterEach(() => {
  __resetShellJobRunsForTests()
  liveJobId = "ssh-job-1"
  jest.useRealTimers()
  personStart.mockReset()
  openWorkspace.mockClear()
})

describe("startSshShellLine", () => {
  it("posts the card naming the host and folder, starts the job, streams it, and writes the result", async () => {
    const { upsert, transcript: t } = transcript()
    const order: string[] = []
    upsert.mockImplementation(async () => {
      order.push("card")
    })
    const start = jest.fn(async (_jobId: string) => {
      order.push("start")
    })
    const wait = jest
      .fn()
      .mockResolvedValueOnce(slice({ data: "tick-1\n", nextOffset: 7 }))
      .mockResolvedValueOnce(
        slice({ data: "warn-1\n", fromOffset: 7, nextOffset: 14, status: "exited", exitCode: 0 })
      )
    const run = await startSshShellLine({
      sessionId: "sess-1",
      binding,
      line: "make test",
      transcript: t,
      copy,
      start,
      api: api({ wait }),
    })
    const jobId = run.getSnapshot().jobId
    const seen: string[] = []
    run.subscribe(() => seen.push(run.getSnapshot().output.text))
    await settled(jobId)

    expect(jobId).toMatch(/^ssh-job-[0-9a-f-]{36}$/)
    expect(order.slice(0, 2)).toEqual(["card", "start"])
    expect(start).toHaveBeenCalledWith(jobId)
    // The card names the saved host and the folder, and carries the remote marker.
    expect(upsert.mock.calls[0]?.[1]).toMatchObject({
      id: shellJobCardMessageId(jobId),
      parts: [
        {
          type: "data-diagnostics",
          data: {
            kind: "shell-job",
            jobId,
            sessionId: "sess-1",
            command: "make test",
            cwd: "/srv/app",
            remote: { kind: "ssh", profileId: "ssh-1", label: "prod:/srv/app" },
          },
        },
      ],
    })
    expect(wait).toHaveBeenNthCalledWith(
      1,
      jobId,
      0,
      expect.objectContaining({ waitMs: 25_000, maxBytes: 64 * 1024 })
    )
    expect(wait).toHaveBeenNthCalledWith(2, jobId, 7, expect.anything())
    expect(seen).toContain("tick-1\n")
    expect(run.getSnapshot()).toMatchObject({ phase: "settled", status: "exited", exitCode: 0 })
    const text = lastText(upsert, shellJobCardMessageId(jobId))
    expect(text).toContain("$ make test (exit 0)")
    expect(text).toContain("tick-1\nwarn-1\n")
    expect(run.canStop).toBe(true)
  })

  it("starts through the facade's personStart, labelled for the Job Center", async () => {
    personStart.mockResolvedValue(record())
    const { transcript: t } = transcript()
    const wait = jest.fn().mockResolvedValue(slice({ status: "exited", exitCode: 0 }))
    const run = await startSshShellLine({
      sessionId: "sess-1",
      binding,
      line: "ls",
      transcript: t,
      copy,
      label: "Chat command",
      api: api({ wait }),
    })
    const jobId = run.getSnapshot().jobId
    await settled(jobId)

    expect(openWorkspace).toHaveBeenCalledWith(binding)
    expect(personStart).toHaveBeenCalledWith("ls", {
      jobId,
      sessionId: "sess-1",
      label: "Chat command",
    })
  })

  it("turns the card into the reason when the job could not start, and follows nothing", async () => {
    const { upsert, transcript: t } = transcript()
    const wait = jest.fn()
    const run = await startSshShellLine({
      sessionId: "sess-1",
      binding,
      line: "make test",
      transcript: t,
      copy,
      start: () => Promise.reject(new Error("host key changed")),
      api: api({ wait }),
    })
    const jobId = run.getSnapshot().jobId
    await settled(jobId)

    expect(wait).not.toHaveBeenCalled()
    expect(run.getSnapshot()).toMatchObject({ phase: "settled", status: "failed" })
    expect(lastText(upsert, shellJobCardMessageId(jobId))).toBe(
      "make test failed on prod:/srv/app: host key changed"
    )
  })

  it("still starts the line when the card could not be posted", async () => {
    const { upsert, transcript: t } = transcript()
    upsert.mockRejectedValueOnce(new Error("disk full"))
    const start = jest.fn().mockResolvedValue(undefined)
    const wait = jest.fn().mockResolvedValue(slice({ status: "exited", exitCode: 0 }))
    const run = await startSshShellLine({
      sessionId: "sess-1",
      binding,
      line: "ls",
      transcript: t,
      copy,
      start,
      api: api({ wait }),
      hostLabel: "box:/srv/app",
    })
    await settled(run.getSnapshot().jobId)
    expect(start).toHaveBeenCalledTimes(1)
    expect(run.getSnapshot().phase).toBe("settled")
  })
})

describe("Stop", () => {
  it("cancels the job; the run settles from the registry's killed status", async () => {
    const { upsert, transcript: t } = transcript()
    const pending = deferred<SshExecJobSlice>()
    const wait = jest
      .fn()
      .mockResolvedValueOnce(slice({ data: "tick-1\n", nextOffset: 7 }))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(slice({ fromOffset: 7, nextOffset: 7, status: "killed" }))
    const cancel = jest.fn().mockResolvedValue(true)
    const list = jest.fn(async () => [record({ status: "killed", stopConfirmed: true })])
    const run = await startSshShellLine({
      sessionId: "sess-1",
      binding,
      line: "make test",
      transcript: t,
      copy,
      start: started(),
      api: api({ wait, cancel, list }),
    })
    const jobId = run.getSnapshot().jobId
    await new Promise((r) => setTimeout(r, 0))
    await run.stop()
    expect(cancel).toHaveBeenCalledWith(jobId)
    expect(run.getSnapshot().stopping).toBe(true)
    await settled(jobId)

    expect(run.getSnapshot()).toMatchObject({ phase: "settled", status: "killed", stopping: false })
    const text = lastText(upsert, shellJobCardMessageId(jobId))
    expect(text).toContain("$ make test (stopped)")
    expect(text).not.toContain("never confirmed")
  })

  it("says so when the host never confirmed that the command ended", async () => {
    const { upsert, transcript: t } = transcript()
    const wait = jest.fn().mockResolvedValue(slice({ status: "killed" }))
    const list = jest.fn(async () => [record({ status: "killed", stopConfirmed: false })])
    const run = await startSshShellLine({
      sessionId: "sess-1",
      binding,
      line: "tail -f log",
      transcript: t,
      copy,
      start: started(),
      api: api({ wait, list }),
    })
    const jobId = run.getSnapshot().jobId
    await settled(jobId)
    expect(lastText(upsert, shellJobCardMessageId(jobId))).toMatch(
      /\(stopped\)[\s\S]*\n\nprod:\/srv\/app never confirmed$/
    )
  })

  it("holds a Stop pressed while the job is being started, and sends it once it exists", async () => {
    const { transcript: t } = transcript()
    const starting = deferred<void>()
    const cancel = jest.fn().mockResolvedValue(true)
    const wait = jest.fn().mockResolvedValue(slice({ status: "killed" }))
    const run = await startSshShellLine({
      sessionId: "sess-1",
      binding,
      line: "make test",
      transcript: t,
      copy,
      start: () => starting.promise,
      api: api({ wait, cancel }),
    })
    const jobId = run.getSnapshot().jobId
    await run.stop()
    expect(run.getSnapshot().stopping).toBe(true)
    expect(cancel).not.toHaveBeenCalled()

    starting.resolve()
    await settled(jobId)
    expect(cancel).toHaveBeenCalledWith(jobId)
    expect(run.getSnapshot()).toMatchObject({ phase: "settled", status: "killed" })
  })

  it("does nothing once the line has settled", async () => {
    const { transcript: t } = transcript()
    const cancel = jest.fn()
    const run = await startSshShellLine({
      sessionId: "sess-1",
      binding,
      line: "ls",
      transcript: t,
      copy,
      start: started(),
      api: api({
        wait: jest.fn().mockResolvedValue(slice({ status: "exited", exitCode: 0 })),
        cancel,
      }),
    })
    await settled(run.getSnapshot().jobId)
    await run.stop()
    expect(cancel).not.toHaveBeenCalled()
  })
})

describe("background and failures", () => {
  it("moves to the background as a note naming the host, then posts the result as a new message", async () => {
    jest.useFakeTimers()
    const { upsert, transcript: t } = transcript()
    const pending = deferred<SshExecJobSlice>()
    const wait = jest.fn().mockReturnValueOnce(pending.promise)
    const list = jest
      .fn()
      .mockImplementationOnce(async () => [record()])
      .mockImplementation(async () => [
        record({ status: "exited", exitCode: 2, totalOutputBytes: 5 }),
      ])
    const tail = jest
      .fn()
      .mockResolvedValue(slice({ data: "boom\n", nextOffset: 5, status: "exited", exitCode: 2 }))
    const run = await startSshShellLine({
      sessionId: "sess-1",
      binding,
      line: "make test",
      transcript: t,
      copy,
      start: started(),
      api: api({ wait, list, tail }),
    })
    const jobId = run.getSnapshot().jobId
    await jest.advanceTimersByTimeAsync(0)
    await run.moveToBackground()
    expect(lastText(upsert, shellJobCardMessageId(jobId))).toBe("make test moved on prod:/srv/app")
    // Still running at the first status poll, exited at the next one.
    await jest.advanceTimersByTimeAsync(2_000)
    await jest.advanceTimersByTimeAsync(0)

    expect(getShellJobRun(jobId)).toBeUndefined()
    expect(tail).toHaveBeenCalledWith(expect.objectContaining({ id: jobId }), 64 * 1024)
    const result = lastText(upsert, shellJobResultMessageId(jobId))
    expect(result).toContain("$ make test (exit 2)")
    expect(result).toContain("boom")
  })

  it("writes the registry's reason when the job failed on the host", async () => {
    const { upsert, transcript: t } = transcript()
    const wait = jest.fn().mockResolvedValue(slice({ status: "failed" }))
    const list = jest.fn(async () => [
      record({ status: "failed", detail: "the server refused the command" }),
    ])
    const run = await startSshShellLine({
      sessionId: "sess-1",
      binding,
      line: "make test",
      transcript: t,
      copy,
      start: started(),
      api: api({ wait, list }),
    })
    const jobId = run.getSnapshot().jobId
    await settled(jobId)
    expect(lastText(upsert, shellJobCardMessageId(jobId))).toBe(
      "make test failed on prod:/srv/app: the server refused the command"
    )
  })

  it("marks clipped remote output with the remote note", async () => {
    const { upsert, transcript: t } = transcript()
    const wait = jest
      .fn()
      .mockResolvedValue(
        slice({ data: "rest\n", nextOffset: 70_000, status: "exited", exitCode: 0, hasMore: true })
      )
    const list = jest.fn(async () => [
      record({ status: "exited", exitCode: 0, totalOutputBytes: 70_000 }),
    ])
    const tail = jest.fn().mockResolvedValue(slice({ data: "end\n", status: "exited" }))
    const run = await startSshShellLine({
      sessionId: "sess-1",
      binding,
      line: "cat big",
      transcript: t,
      copy,
      start: started(),
      api: api({ wait, list, tail }),
    })
    const jobId = run.getSnapshot().jobId
    await settled(jobId)
    const text = lastText(upsert, shellJobCardMessageId(jobId))
    expect(text).toContain("end\n")
    expect(text).toContain("(remote clipped)")
  })

  it("gives up after repeated registry failures with a note naming the host", async () => {
    jest.useFakeTimers()
    const { upsert, transcript: t } = transcript()
    const wait = jest.fn().mockRejectedValue(new Error("ipc down"))
    const run = await startSshShellLine({
      sessionId: "sess-1",
      binding,
      line: "make test",
      transcript: t,
      copy,
      start: started(),
      api: api({ wait }),
    })
    const jobId = run.getSnapshot().jobId
    await jest.advanceTimersByTimeAsync(30_000)

    expect(wait).toHaveBeenCalledTimes(MAX_CONSECUTIVE_FAILURES)
    expect(run.getSnapshot().phase).toBe("lost")
    expect(lastText(upsert, shellJobCardMessageId(jobId))).toBe(
      "make test lost on prod:/srv/app: ipc down"
    )
  })
})

describe("reattachSshShellRun", () => {
  it("follows a job this desktop still runs, from its last 64 KiB", async () => {
    const { upsert, transcript: t } = transcript()
    const list = jest.fn().mockResolvedValue([record({ totalOutputBytes: 100_000 })])
    const wait = jest.fn().mockResolvedValue(
      slice({
        data: "tail\n",
        fromOffset: 34_464,
        nextOffset: 100_005,
        status: "exited",
        exitCode: 0,
      })
    )
    const run = reattachSshShellRun(block, { transcript: t, copy, api: api({ list, wait }) })
    await settled(block.jobId)

    expect(list).toHaveBeenCalledWith("sess-1")
    expect(wait).toHaveBeenCalledWith("ssh-job-1", 100_000 - 64 * 1024, expect.anything())
    expect(run.getSnapshot()).toMatchObject({ phase: "settled", status: "exited" })
    expect(lastText(upsert, shellJobCardMessageId("ssh-job-1"))).toContain("tail\n")
  })

  it("shows a job this desktop does not know as detached and writes nothing", async () => {
    const { upsert, transcript: t } = transcript()
    const wait = jest.fn()
    const run = reattachSshShellRun(block, {
      transcript: t,
      copy,
      api: api({ list: jest.fn().mockResolvedValue([]), wait }),
    })
    await settled(block.jobId)
    expect(run.getSnapshot().phase).toBe("detached")
    expect(wait).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
  })

  it("settles a job that ended while nobody watched without starting it again", async () => {
    const { upsert, transcript: t } = transcript()
    const list = jest
      .fn()
      .mockResolvedValue([record({ status: "exited", exitCode: 0, totalOutputBytes: 3 })])
    const tail = jest.fn().mockResolvedValue(slice({ data: "ok\n", status: "exited", exitCode: 0 }))
    reattachSshShellRun(block, { transcript: t, copy, api: api({ list, tail }) })
    await settled(block.jobId)
    expect(personStart).not.toHaveBeenCalled()
    expect(lastText(upsert, shellJobCardMessageId("ssh-job-1"))).toContain("$ make test (exit 0)")
  })

  it("returns the run already following the job", async () => {
    const { transcript: t } = transcript()
    const pending = deferred<SshExecJobSlice>()
    const deps = {
      transcript: t,
      copy,
      api: api({
        list: jest.fn().mockResolvedValue([record()]),
        wait: jest.fn().mockReturnValue(pending.promise),
      }),
    }
    const first = reattachSshShellRun(block, deps)
    expect(reattachSshShellRun(block, deps)).toBe(first)
    expect(getShellJobRun(block.jobId)).toBe(first)
  })
})
