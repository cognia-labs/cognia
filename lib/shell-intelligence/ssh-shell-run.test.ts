const personExec = jest.fn()
const openWorkspace = jest.fn((_binding: unknown) => ({ personExec }))
jest.mock("@/lib/terminal/lightweight-ssh-workspace", () => ({
  openLightweightSshWorkspace: (binding: unknown) => openWorkspace(binding),
}))
jest.mock("@/lib/terminal/saved-ssh-hosts", () => ({
  readSavedSshHosts: () => [
    { id: "ssh-1", name: "prod", host: "10.0.0.5", username: "me", hostScope: "local" },
  ],
}))

import type { LightweightSshExecResult } from "@/lib/terminal/lightweight-ssh-workspace"
import type { ShellJobCopy } from "./shell-job"
import { shellJobCardMessageId, shellJobResultMessageId } from "./shell-job-run"
import {
  __resetSshShellRunsForTests,
  detachedSshShellRun,
  getSshShellRun,
  REMOTE_SHELL_MAX_OUTPUT_BYTES,
  REMOTE_SHELL_TIMEOUT_SECS,
  sshWorkspaceShellExec,
  startSshShellLine,
  startSshShellRun,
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
  remoteTruncated: "(remote clipped)",
}

const binding = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }

const block: SshShellJobBlock = {
  kind: "shell-job",
  jobId: "ssh-1",
  sessionId: "sess-1",
  command: "make test",
  cwd: "/srv/app",
  remote: { kind: "ssh", profileId: "ssh-1", label: "prod:/srv/app" },
}

function result(patch: Partial<LightweightSshExecResult> = {}): LightweightSshExecResult {
  return {
    exitCode: 0,
    stdout: "ok\n",
    stderr: "",
    truncated: false,
    durationMs: 12,
    hostKeyFingerprint: "SHA256:x",
    transport: "russh",
    cwd: "/srv/app",
    security: {
      mode: "lightweight-ssh",
      isolationLevel: "none",
      shellEquivalent: true,
      stopsOnDisconnect: true,
    },
    ...patch,
  }
}

/** An exec the test settles by hand. */
function deferredExec() {
  let resolve!: (value: LightweightSshExecResult) => void
  let reject!: (error: unknown) => void
  const exec = jest.fn(
    () =>
      new Promise<LightweightSshExecResult>((done, fail) => {
        resolve = done
        reject = fail
      })
  )
  return {
    exec,
    resolve: (r: LightweightSshExecResult) => resolve(r),
    reject: (e: unknown) => reject(e),
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function textOf(message: { parts: unknown[] }): string {
  return (message.parts[0] as { text: string }).text
}

beforeEach(() => {
  __resetSshShellRunsForTests()
  personExec.mockReset()
  openWorkspace.mockClear()
})

describe("SshShellRun", () => {
  it("writes the exit code and the output into the card's row", async () => {
    const upsert = jest.fn(async () => undefined)
    const { exec, resolve } = deferredExec()
    const run = startSshShellRun(block, { transcript: { upsert }, copy, exec })
    expect(run.canStop).toBe(false)
    expect(run.getSnapshot()).toMatchObject({ phase: "running", cwd: "/srv/app" })
    expect(getSshShellRun("ssh-1")).toBe(run)
    expect(exec).toHaveBeenCalledWith("make test")

    resolve(result({ exitCode: 2, stdout: "building\n", stderr: "error: nope\n" }))
    await flush()
    expect(run.getSnapshot()).toMatchObject({ phase: "settled", status: "exited", exitCode: 2 })
    expect(upsert).toHaveBeenCalledTimes(1)
    const [sessionId, message] = upsert.mock.calls[0] as unknown as [
      string,
      { id: string; parts: unknown[] },
    ]
    expect(sessionId).toBe("sess-1")
    expect(message.id).toBe(shellJobCardMessageId("ssh-1"))
    expect(textOf(message)).toBe("$ make test (exit 2)\n\n```\nbuilding\nerror: nope\n```")
    // Settled runs leave the registry, like a Host job's.
    expect(getSshShellRun("ssh-1")).toBeUndefined()
  })

  it("reports a signal-ended command as interrupted and host-side truncation honestly", async () => {
    const upsert = jest.fn(async () => undefined)
    const exec = jest.fn(async () => result({ exitCode: null, stdout: "partial", truncated: true }))
    const run = startSshShellRun(block, { transcript: { upsert }, copy, exec })
    await flush()
    expect(run.getSnapshot()).toMatchObject({ status: "interrupted", exitCode: undefined })
    const text = textOf((upsert.mock.calls[0] as unknown as [string, { parts: unknown[] }])[1])
    expect(text).toContain("(interrupted)")
    expect(text).toContain("(remote clipped)")
    expect(text).not.toContain("Job Center")
  })

  it("writes why the line did not finish: credentials, a dropped connection, a missing host", async () => {
    const upsert = jest.fn(async () => undefined)
    const exec = jest.fn(async () => {
      throw new Error("the command's outcome is unknown: connection reset")
    })
    const run = startSshShellRun(block, { transcript: { upsert }, copy, exec })
    await flush()
    expect(run.getSnapshot()).toMatchObject({ phase: "settled", status: "failed" })
    const [, message] = upsert.mock.calls[0] as unknown as [
      string,
      { id: string; parts: unknown[] },
    ]
    expect(message.id).toBe(shellJobCardMessageId("ssh-1"))
    expect(textOf(message)).toBe(
      "make test failed on prod:/srv/app: the command's outcome is unknown: connection reset"
    )
  })

  it("moves to the background as a note, then posts the result as a new message", async () => {
    const upsert = jest.fn(async () => undefined)
    const { exec, resolve } = deferredExec()
    const run = startSshShellRun(block, { transcript: { upsert }, copy, exec })
    await run.moveToBackground()
    expect(run.getSnapshot().phase).toBe("background")
    const [, note] = upsert.mock.calls[0] as unknown as [string, { id: string; parts: unknown[] }]
    expect(note.id).toBe(shellJobCardMessageId("ssh-1"))
    expect(textOf(note)).toBe("make test moved on prod:/srv/app")
    // A second request does nothing.
    await run.moveToBackground()
    expect(upsert).toHaveBeenCalledTimes(1)

    resolve(result())
    await flush()
    const [, outcome] = upsert.mock.calls[1] as unknown as [
      string,
      { id: string; parts: unknown[] },
    ]
    expect(outcome.id).toBe(shellJobResultMessageId("ssh-1"))
    expect(textOf(outcome)).toContain("(exit 0)")
  })

  it("offers no Stop, and refuses one if asked anyway", async () => {
    const { exec } = deferredExec()
    const run = startSshShellRun(block, { transcript: { upsert: jest.fn() }, copy, exec })
    await expect(run.stop()).rejects.toThrow(/cannot be stopped/)
    expect(run.getSnapshot().stopping).toBe(false)
  })

  it("returns the run already following a job instead of sending the line twice", () => {
    const { exec } = deferredExec()
    const deps = { transcript: { upsert: jest.fn() }, copy, exec }
    const first = startSshShellRun(block, deps)
    expect(startSshShellRun(block, deps)).toBe(first)
    expect(exec).toHaveBeenCalledTimes(1)
  })

  it("logs a failed transcript write instead of throwing from the detached run", async () => {
    const upsert = jest.fn(async () => {
      throw new Error("db closed")
    })
    const exec = jest.fn(async () => result())
    const run = startSshShellRun(block, { transcript: { upsert }, copy, exec })
    await flush()
    expect(run.getSnapshot().phase).toBe("settled")
  })
})

describe("detachedSshShellRun", () => {
  it("follows nothing and writes nothing", async () => {
    const view = detachedSshShellRun(block)
    expect(view.canStop).toBe(false)
    expect(view.getSnapshot()).toMatchObject({ phase: "detached", command: "make test" })
    const unsubscribe = view.subscribe(() => undefined)
    unsubscribe()
    await expect(view.moveToBackground()).resolves.toBeUndefined()
    await expect(view.stop()).rejects.toThrow(/not followed/)
  })
})

describe("sshWorkspaceShellExec", () => {
  it("runs the line as the person through the workspace facade, at the command's ceilings", async () => {
    personExec.mockResolvedValue(result())
    await expect(sshWorkspaceShellExec(binding)("ls")).resolves.toMatchObject({ exitCode: 0 })
    expect(openWorkspace).toHaveBeenCalledWith(binding)
    expect(personExec).toHaveBeenCalledWith("ls", {
      timeoutSecs: REMOTE_SHELL_TIMEOUT_SECS,
      maxOutputBytes: REMOTE_SHELL_MAX_OUTPUT_BYTES,
    })
  })

  it("turns a facade that cannot open into a rejected run, not a thrown call", async () => {
    openWorkspace.mockImplementationOnce(() => {
      throw new Error("bad root")
    })
    await expect(sshWorkspaceShellExec(binding)("ls")).rejects.toThrow("bad root")
  })
})

describe("startSshShellLine", () => {
  it("posts the card naming the host and folder before it sends the line", async () => {
    const order: string[] = []
    const upsert = jest.fn(async (_sessionId: string, message: { id: string }) => {
      order.push(`upsert:${message.id}`)
    })
    const exec = jest.fn(async () => {
      order.push("exec")
      return result()
    })
    const run = await startSshShellLine({
      sessionId: "sess-1",
      binding,
      line: "ls -la",
      transcript: { upsert },
      copy,
      exec,
    })
    const { jobId } = run.getSnapshot()
    expect(jobId).toMatch(/^ssh-/)
    const [, card] = upsert.mock.calls[0] as unknown as [
      string,
      { id: string; parts: Array<{ data: unknown }> },
    ]
    expect(card.parts[0].data).toEqual({
      kind: "shell-job",
      jobId,
      sessionId: "sess-1",
      command: "ls -la",
      cwd: "/srv/app",
      remote: { kind: "ssh", profileId: "ssh-1", label: "prod:/srv/app" },
    })
    await flush()
    expect(order[0]).toBe(`upsert:${shellJobCardMessageId(jobId)}`)
    expect(order[1]).toBe("exec")
  })

  it("still sends the line when the card could not be posted", async () => {
    const exec = jest.fn(async () => result())
    await startSshShellLine({
      sessionId: "sess-1",
      binding,
      line: "ls",
      transcript: {
        upsert: jest
          .fn()
          .mockRejectedValueOnce(new Error("db closed"))
          .mockResolvedValue(undefined),
      },
      copy,
      exec,
      hostLabel: "box:/srv/app",
    })
    expect(exec).toHaveBeenCalledWith("ls")
  })
})
