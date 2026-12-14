import type { LightweightSshWorkspaceHandle } from "./lightweight-ssh-workspace"
import {
  LightweightSshTrustError,
  RemoteCommandStoppedError,
  RemoteWorkspaceConfinementError,
} from "./lightweight-ssh-workspace"
import { createSshWorkspaceExecutionContext } from "./ssh-workspace-binding"
import {
  DEFAULT_SSH_WORKSPACE_TOOL_DEPS,
  SSH_WORKSPACE_EXEC_DEFAULT_TIMEOUT_SECS,
  SSH_WORKSPACE_EXEC_MAX_OUTPUT_BYTES,
  SSH_WORKSPACE_EXEC_MAX_TIMEOUT_SECS,
  SSH_WORKSPACE_READ_DEFAULT_BYTES,
  SSH_WORKSPACE_READ_MAX_BYTES,
  SSH_WORKSPACE_TOOL_NAMES,
  buildSshWorkspaceToolEntries,
  isSshWorkspaceToolName,
  runSshWorkspaceTool,
  type SshWorkspaceToolDeps,
} from "./ssh-workspace-tools"

const mockSessionRows = new Map<string, unknown>()
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({ sessions: { get: async (id: string) => mockSessionRows.get(id) } }),
}))

const BINDING = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }
const CALL = { sessionId: "chat-1" }

function makeHandle(patch: Partial<LightweightSshWorkspaceHandle> = {}) {
  return {
    remoteRoot: "/srv/app",
    resolve: jest.fn(async (path?: string) =>
      !path || path === "." ? "/srv/app" : path.startsWith("/") ? path : `/srv/app/${path}`
    ),
    list: jest.fn(async () => [
      {
        name: "a.ts",
        path: "/srv/app/src/a.ts",
        kind: "file",
        size: 3,
        modified: 9,
        permissions: 0,
      },
    ]),
    readFile: jest.fn(async () => "hello"),
    writeFile: jest.fn(async () => {}),
    exec: jest.fn(async () => ({
      exitCode: 0,
      stdout: "out",
      stderr: "",
      truncated: false,
      durationMs: 4,
      cwd: "/srv/app/src",
    })),
    ...patch,
  } as unknown as LightweightSshWorkspaceHandle
}

function deps(handle = makeHandle(), bound = true): SshWorkspaceToolDeps & { open: jest.Mock } {
  return {
    loadExecutionContext: jest.fn(async () =>
      bound ? createSshWorkspaceExecutionContext(BINDING, "t") : null
    ),
    open: jest.fn(() => handle),
  }
}

describe("SSH workspace tools", () => {
  it("offers four tools, the command one with a timeout above its own ceiling", () => {
    const entries = buildSshWorkspaceToolEntries()
    expect(entries.map((entry) => entry.name)).toEqual([...SSH_WORKSPACE_TOOL_NAMES])
    expect(entries.find((entry) => entry.name === "ssh_workspace_exec")?.timeoutMs).toBe(
      (SSH_WORKSPACE_EXEC_MAX_TIMEOUT_SECS + 30) * 1000
    )
    for (const entry of entries) expect(entry.jsonSchema).toMatchObject({ type: "object" })
    expect(isSshWorkspaceToolName("ssh_workspace_read")).toBe(true)
    expect(isSshWorkspaceToolName("terminal_dock_spawn")).toBe(false)
  })

  it("refuses a conversation that is not bound, reading its context at the call", async () => {
    const d = deps(makeHandle(), false)
    await expect(runSshWorkspaceTool("ssh_workspace_list", {}, CALL, d)).resolves.toMatchObject({
      ok: false,
      code: "ssh_workspace_not_bound",
    })
    expect(d.loadExecutionContext).toHaveBeenCalledWith("chat-1")
    expect(d.open).not.toHaveBeenCalled()
  })

  it("lists with root-relative paths", async () => {
    const handle = makeHandle()
    const result = await runSshWorkspaceTool(
      "ssh_workspace_list",
      { path: "src" },
      CALL,
      deps(handle)
    )
    expect(result).toEqual({
      ok: true,
      root: "/srv/app",
      path: "src",
      entries: [{ name: "a.ts", path: "src/a.ts", kind: "file", size: 3, modified: 9 }],
    })
    expect(handle.list).toHaveBeenCalledWith("src")
  })

  it("reads with a default and a clamped byte limit", async () => {
    const handle = makeHandle()
    await runSshWorkspaceTool("ssh_workspace_read", { path: "a.ts" }, CALL, deps(handle))
    expect(handle.readFile).toHaveBeenLastCalledWith("a.ts", {
      maxBytes: SSH_WORKSPACE_READ_DEFAULT_BYTES,
    })
    await runSshWorkspaceTool(
      "ssh_workspace_read",
      { path: "a.ts", maxBytes: 10 ** 12 },
      CALL,
      deps(handle)
    )
    expect(handle.readFile).toHaveBeenLastCalledWith("a.ts", {
      maxBytes: SSH_WORKSPACE_READ_MAX_BYTES,
    })
    await expect(
      runSshWorkspaceTool("ssh_workspace_read", { path: " " }, CALL, deps(handle))
    ).resolves.toMatchObject({ ok: false, code: "invalid_arguments" })
  })

  it("writes and reports the bytes written", async () => {
    const handle = makeHandle()
    const result = await runSshWorkspaceTool(
      "ssh_workspace_write",
      { path: "src/b.ts", content: "héllo" },
      CALL,
      deps(handle)
    )
    expect(result).toEqual({ ok: true, path: "src/b.ts", bytes: 6 })
    await expect(
      runSshWorkspaceTool("ssh_workspace_write", { path: "x" }, CALL, deps(handle))
    ).resolves.toMatchObject({ ok: false, code: "invalid_arguments" })
  })

  it("runs a command with bounded output and a clamped timeout", async () => {
    const handle = makeHandle()
    const result = await runSshWorkspaceTool(
      "ssh_workspace_exec",
      { command: "make", cwd: "src", timeoutSecs: 100000 },
      CALL,
      deps(handle)
    )
    expect(handle.exec).toHaveBeenCalledWith("make", {
      cwd: "src",
      stdin: undefined,
      timeoutSecs: SSH_WORKSPACE_EXEC_MAX_TIMEOUT_SECS,
      maxOutputBytes: SSH_WORKSPACE_EXEC_MAX_OUTPUT_BYTES,
    })
    expect(result).toMatchObject({ ok: true, exitCode: 0, stdout: "out", cwd: "src" })
    await runSshWorkspaceTool("ssh_workspace_exec", { command: "ls" }, CALL, deps(handle))
    expect(handle.exec).toHaveBeenLastCalledWith(
      "ls",
      expect.objectContaining({ timeoutSecs: SSH_WORKSPACE_EXEC_DEFAULT_TIMEOUT_SECS })
    )
  })

  it("stops the command when the call is cancelled, and says whether the host confirmed it", async () => {
    const controller = new AbortController()
    const handle = makeHandle({
      exec: jest.fn(async (command: string, options?: { signal?: AbortSignal }) => {
        expect(options?.signal).toBe(controller.signal)
        throw new RemoteCommandStoppedError("Build:/srv/app", command, "unconfirmed")
      }),
    })
    const result = await runSshWorkspaceTool(
      "ssh_workspace_exec",
      { command: "make" },
      { ...CALL, signal: controller.signal },
      deps(handle)
    )
    expect(result).toMatchObject({
      ok: false,
      code: "ssh_workspace_command_stopped",
      reason: expect.stringMatching(/did not confirm that it ended/),
    })
    // A call with no signal sends none.
    await runSshWorkspaceTool("ssh_workspace_exec", { command: "ls" }, CALL, deps(handle))
    expect(handle.exec).toHaveBeenLastCalledWith(
      "ls",
      expect.not.objectContaining({ signal: expect.anything() })
    )
  })

  it("returns the facade's refusals as data the model can explain", async () => {
    const untrusted = makeHandle({
      writeFile: jest.fn(async () => {
        throw new LightweightSshTrustError("Build:/srv/app", "write", "restricted")
      }),
      exec: jest.fn(async () => {
        throw new LightweightSshTrustError("Build:/srv/app", "exec", "restricted")
      }),
      readFile: jest.fn(async () => {
        throw new RemoteWorkspaceConfinementError("../etc/passwd", "/srv/app")
      }),
    })
    await expect(
      runSshWorkspaceTool("ssh_workspace_write", { path: "a", content: "x" }, CALL, deps(untrusted))
    ).resolves.toMatchObject({ ok: false, code: "lightweight_ssh_workspace_untrusted" })
    await expect(
      runSshWorkspaceTool("ssh_workspace_exec", { command: "rm -rf ." }, CALL, deps(untrusted))
    ).resolves.toMatchObject({ ok: false, code: "lightweight_ssh_workspace_untrusted" })
    await expect(
      runSshWorkspaceTool("ssh_workspace_read", { path: "../etc/passwd" }, CALL, deps(untrusted))
    ).resolves.toMatchObject({ ok: false, code: "remote_workspace_outside_root" })
    const broken = makeHandle({
      list: jest.fn(async () => {
        throw new Error("connection reset")
      }),
    })
    await expect(
      runSshWorkspaceTool("ssh_workspace_list", {}, CALL, deps(broken))
    ).resolves.toEqual({ ok: false, code: "ssh_workspace_failed", reason: "connection reset" })
  })

  it("reports paths against the root as the machine resolves it", async () => {
    const handle = makeHandle({
      resolve: jest.fn(async (path?: string) => (path ? `/data/app/${path}` : "/data/app")),
      list: jest.fn(async () => [
        {
          name: "a",
          path: "/data/app/a",
          kind: "file",
          size: 1,
          modified: null,
          permissions: null,
        },
      ]),
    } as never)
    const result = await runSshWorkspaceTool("ssh_workspace_list", {}, CALL, deps(handle))
    expect(result).toMatchObject({
      ok: true,
      root: "/data/app",
      path: ".",
      entries: [{ path: "a" }],
    })
  })

  it("reads a room member's binding from its room, whose sub-session has no row", async () => {
    const context = createSshWorkspaceExecutionContext(BINDING, "t-room")
    mockSessionRows.set("room-1", { id: "room-1", executionContext: context })
    try {
      await expect(
        DEFAULT_SSH_WORKSPACE_TOOL_DEPS.loadExecutionContext("room-1::char::coder::turn-9")
      ).resolves.toEqual(context)
      await expect(DEFAULT_SSH_WORKSPACE_TOOL_DEPS.loadExecutionContext("room-1")).resolves.toEqual(
        context
      )
      await expect(
        DEFAULT_SSH_WORKSPACE_TOOL_DEPS.loadExecutionContext("missing::char::coder::turn-9")
      ).resolves.toBeNull()
    } finally {
      mockSessionRows.clear()
    }
  })
})
