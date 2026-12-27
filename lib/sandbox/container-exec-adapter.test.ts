import type { MicrovmExecPayload } from "@cognia/plugin-sdk/api/sandbox"

import {
  __setContainerExecForTesting,
  CONTAINER_DEFAULT_TIMEOUT_SECONDS,
  createContainerExecAdapter,
  getContainerExec,
  type TaskShellResultWire,
} from "./container-exec-adapter"

const placement = {
  kind: "container",
  spec: { specDigest: "sha256:abc", egress: { tier: "off" } },
  isolationMandatory: true,
} as never

function payload(overrides: Partial<MicrovmExecPayload["command"]> = {}): MicrovmExecPayload {
  return {
    tool: "sandbox_bash",
    command: {
      argv: ["bash", "-c", "ls"],
      cwd: "/workspaces/p/src",
      env: { LANG: "C" },
      stdin: null,
      timeout: 30,
      ...overrides,
    },
    request: {
      writable: [],
      readable: [],
      targetFiles: [],
      maxCpuSeconds: 0,
      maxMemoryMb: 0,
      network: "off",
      networkHosts: [],
    },
  } as MicrovmExecPayload
}

function wire(overrides: Partial<TaskShellResultWire> = {}): TaskShellResultWire {
  return {
    exitCode: 0,
    stdout: "out",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    durationMs: 12,
    provider: "local",
    containerId: "runtime-1",
    tier: "container",
    memoryMib: 1024,
    cpuMillis: 2000,
    timeoutMs: 30_000,
    diskMib: null,
    ...overrides,
  }
}

function setup() {
  const call = jest.fn(async (command: string, _args: Record<string, unknown>) =>
    command === "environment_task_shell_exec" ? wire() : { removed: [] }
  )
  const resolvePlacement = jest.fn(async () => placement)
  const adapter = createContainerExecAdapter({
    call: call as never,
    resolvePlacement,
  })
  return { adapter, call, resolvePlacement }
}

afterEach(() => __setContainerExecForTesting(undefined))

describe("createContainerExecAdapter", () => {
  it("attests only an already bound network-off placement", async () => {
    const { adapter, resolvePlacement } = setup()
    expect(adapter.enforcesNetworkOff!("ref-1")).toBe(false)
    await adapter.preflight!("ref-1", "/workspaces/p", "s1")
    expect(adapter.enforcesNetworkOff!("ref-1")).toBe(true)
    resolvePlacement.mockResolvedValueOnce({
      ...(placement as object),
      spec: { egress: { tier: "allowlist" } },
    } as never)
    await adapter.preflight!("ref-2", "/workspaces/p", "s2")
    expect(adapter.enforcesNetworkOff!("ref-2")).toBe(false)
  })

  it("claims the session's placement at preflight and runs each command there", async () => {
    const { adapter, call, resolvePlacement } = setup()
    await adapter.preflight!("ref-1", "/workspaces/p", "s1")
    expect(resolvePlacement).toHaveBeenCalledWith({
      sessionId: "s1",
      workspaceRoot: "/workspaces/p",
    })

    const result = await adapter.execute("ref-1", payload({ stdin: "input" }))

    expect(call).toHaveBeenCalledWith("environment_task_shell_exec", {
      placement,
      owner: "session:s1",
      workspaceRoot: "/workspaces/p",
      cwd: "/workspaces/p/src",
      argv: ["bash", "-c", "ls"],
      env: { LANG: "C" },
      stdin: "input",
      timeoutMs: 30_000,
      network: { kind: "off" },
    })
    expect(result).toEqual({
      exit_code: 0,
      stdout: "out",
      stderr: "",
      duration: 12,
      timed_out: false,
      confinement: {
        networkEnforced: true,
        backend: "container:container",
        platform: "linux",
        maxMemoryMb: 1024,
      },
    })
  })

  it("accepts secret references only from the bound session, never the tool payload", async () => {
    const { adapter, call } = setup()
    const attached = [{ variable: "TOKEN", keyringRef: "project-token" }]
    await adapter.preflight!("ref-1", "/workspaces/p", "s1", attached)
    const untrusted = {
      ...payload(),
      secretRefs: [{ variable: "TOKEN", keyringRef: "tool-supplied" }],
    }
    await adapter.execute("ref-1", untrusted)
    expect(call.mock.calls[0][1].secretRefs).toEqual(attached)
    await adapter.preflight!("ref-2", "/workspaces/p", "s1")
    await adapter.execute("ref-2", untrusted)
    expect(call.mock.calls[1][1]).not.toHaveProperty("secretRefs")
  })

  it("defaults the cwd and timeout and omits absent input", async () => {
    const { adapter, call } = setup()
    await adapter.preflight!("ref-1", "/workspaces/p", "s1")
    await adapter.execute("ref-1", payload({ cwd: "", timeout: 0 }))
    const args = call.mock.calls[0][1]
    expect(args.cwd).toBe("/workspaces/p")
    expect(args.timeoutMs).toBe(CONTAINER_DEFAULT_TIMEOUT_SECONDS * 1000)
    expect(args).not.toHaveProperty("stdin")
  })

  it.each(["on", "allowlist"])(
    "refuses an offline command in an egress-%s placement",
    async (tier) => {
      const { adapter, call, resolvePlacement } = setup()
      resolvePlacement.mockResolvedValueOnce({
        kind: "container",
        spec: { egress: { tier } },
      } as never)
      await adapter.preflight!("ref-1", "/workspaces/p", "s1")
      await expect(adapter.execute("ref-1", payload())).rejects.toMatchObject({
        code: "policy-not-attested",
      })
      expect(call).not.toHaveBeenCalled()
    }
  )

  it("does not dispatch an offline file helper into a network-enabled placement", async () => {
    const { adapter, call, resolvePlacement } = setup()
    resolvePlacement.mockResolvedValueOnce({
      kind: "container",
      spec: { egress: { tier: "on" } },
    } as never)
    await adapter.preflight!("ref-1", "/workspaces/p", "s1")
    await expect(
      adapter.execute("ref-1", {
        ...payload({ argv: ["/bin/cat", "/workspaces/p/note.txt"] }),
        tool: "sandbox_text_editor",
      })
    ).rejects.toMatchObject({ code: "policy-not-attested" })
    expect(call).not.toHaveBeenCalled()
  })

  it("reports truncation, a timeout without status and an environment with egress", async () => {
    const call = jest.fn(async () =>
      wire({ exitCode: null, timedOut: true, stdoutTruncated: true, stderrTruncated: true })
    )
    const adapter = createContainerExecAdapter({
      call: call as never,
      resolvePlacement: async () =>
        ({ kind: "container", spec: { egress: { tier: "allowlist" } } }) as never,
    })
    await adapter.preflight!("ref-1", "/w", "s1")
    const base = payload()
    const result = await adapter.execute("ref-1", {
      ...base,
      request: { ...base.request, network: "allowlist", networkHosts: ["example.com"] },
    })
    expect(result.exit_code).toBe(124)
    expect(result.timed_out).toBe(true)
    expect(result.stdout_truncated).toBe(true)
    expect(result.stderr_truncated).toBe(true)
    expect(result.confinement?.networkEnforced).toBe(false)
    expect(call).toHaveBeenCalledWith(
      "environment_task_shell_exec",
      expect.objectContaining({ network: { kind: "allowlist", hosts: ["example.com"] } })
    )
  })

  it("refuses without a workspace, a session, or a bound ref, and never calls the Host", async () => {
    const { adapter, call, resolvePlacement } = setup()
    await expect(adapter.preflight!("ref-1", undefined, "s1")).rejects.toMatchObject({
      code: "placement-unavailable",
    })
    await expect(adapter.preflight!("ref-1", "/w", undefined)).rejects.toMatchObject({
      code: "placement-unavailable",
    })
    await expect(adapter.execute("ref-1", payload())).rejects.toMatchObject({
      code: "runtime-released",
    })
    expect(resolvePlacement).not.toHaveBeenCalled()
    expect(call).not.toHaveBeenCalled()
  })

  it("a refused placement leaves nothing bound", async () => {
    const adapter = createContainerExecAdapter({
      call: jest.fn() as never,
      resolvePlacement: async () => {
        throw new Error("environment_approval_pending")
      },
    })
    await expect(adapter.preflight!("ref-1", "/w", "s1")).rejects.toThrow(
      "environment_approval_pending"
    )
    await expect(adapter.execute("ref-1", payload())).rejects.toMatchObject({
      code: "runtime-released",
    })
  })

  it("releases every runtime a generation used, once, by provider", async () => {
    const { adapter, call } = setup()
    await adapter.preflight!("ref-1", "/w", "s1")
    call.mockResolvedValueOnce(wire({ containerId: "a" }) as never)
    await adapter.execute("ref-1", payload())
    call.mockResolvedValueOnce(wire({ containerId: "a" }) as never)
    await adapter.execute("ref-1", payload())
    call.mockResolvedValueOnce(wire({ containerId: "b", provider: "local-2" }) as never)
    await adapter.execute("ref-1", payload())

    await adapter.release!("ref-1")
    const releases = call.mock.calls.filter(([name]) => name === "environment_task_shell_release")
    expect(releases.map(([, args]) => args)).toEqual([
      { provider: "local", containerIds: ["a"] },
      { provider: "local-2", containerIds: ["b"] },
    ])
    await adapter.release!("ref-1")
    expect(
      call.mock.calls.filter(([name]) => name === "environment_task_shell_release")
    ).toHaveLength(2)
  })

  it("releases a runtime first seen after its generation was released", async () => {
    const { adapter, call } = setup()
    await adapter.preflight!("ref-1", "/w", "s1")
    let finish!: (value: TaskShellResultWire) => void
    call.mockImplementationOnce(
      () => new Promise((resolve) => (finish = resolve as never)) as never
    )
    const running = adapter.execute("ref-1", payload())
    await adapter.release!("ref-1")
    finish(wire({ containerId: "late" }))
    await running
    expect(call).toHaveBeenCalledWith("environment_task_shell_release", {
      provider: "local",
      containerIds: ["late"],
    })
  })

  it("surfaces a failed release, retains unreleased runtimes for retry (X15), and dispose releases every binding", async () => {
    const { adapter, call } = setup()
    await adapter.preflight!("ref-1", "/w", "s1")
    await adapter.execute("ref-1", payload())
    call.mockRejectedValueOnce(new Error("host gone"))
    await expect(adapter.release!("ref-1")).rejects.toThrow("host gone")

    // New executes are refused while the retiring binding waits for cleanup,
    // and retrying release() retries the container that failed earlier.
    await expect(adapter.execute("ref-1", payload())).rejects.toMatchObject({
      code: "runtime-released",
    })
    await adapter.release!("ref-1")
    expect(
      call.mock.calls.filter(([name]) => name === "environment_task_shell_release")
    ).toHaveLength(2)

    await adapter.preflight!("ref-2", "/w", "s2")
    await adapter.execute("ref-2", payload())
    await adapter.dispose!()
    expect(call).toHaveBeenLastCalledWith("environment_task_shell_release", {
      provider: "local",
      containerIds: ["runtime-1"],
    })
  })

  it("enforces per-call memory ceiling, writable paths, Host-converted CPU budget (X7), and cancel RPC (X8)", async () => {
    const { adapter, call, resolvePlacement } = setup()
    // A real placement: its spec names the size class only by id.
    resolvePlacement.mockResolvedValueOnce({
      kind: "container",
      spec: { specDigest: "sha256:abc", egress: { tier: "off" }, sizeClassId: "small" },
      isolationMandatory: true,
    } as never)
    await adapter.preflight!("ref-1", "/workspaces/p", "s1")

    // The Host attests the ceiling against the size class it admits: one
    // tighter than that class's memory comes back refused.
    const base = payload()
    call.mockImplementationOnce(async () => {
      throw Object.assign(new Error("the size class allows 1024 MiB"), {
        code: "sandbox_task_shell_memory_unattested",
      })
    })
    await expect(
      adapter.execute("ref-1", { ...base, request: { ...base.request, maxMemoryMb: 512 } })
    ).rejects.toMatchObject({ code: "policy-not-attested" })
    expect(call).toHaveBeenLastCalledWith(
      "environment_task_shell_exec",
      expect.objectContaining({ maxMemoryMib: 512 })
    )

    // One it allows runs, and the receipt names the ceiling the Host attested.
    const allowed = await adapter.execute("ref-1", {
      ...base,
      request: { ...base.request, maxMemoryMb: 4096 },
    })
    expect(allowed.confinement).toMatchObject({ maxMemoryMb: 1024 })

    // No ceiling: nothing is asked of the Host.
    await adapter.execute("ref-1", base)
    expect(call.mock.lastCall?.[1]).not.toHaveProperty("maxMemoryMib")

    // Writable path outside workspace is refused.
    await expect(
      adapter.execute("ref-1", { ...base, request: { ...base.request, writable: ["/etc"] } })
    ).rejects.toMatchObject({ code: "policy-not-attested" })

    // maxCpuSeconds travels to the Host as a CPU-time budget; the command
    // keeps its own timeout (the Host converts the budget with the admitted
    // CPU quota), and AbortSignal fires environment_task_shell_cancel.
    const controller = new AbortController()
    let finish!: (value: TaskShellResultWire) => void
    call.mockImplementationOnce(
      () => new Promise((resolve) => (finish = resolve as never)) as never
    )
    const pending = adapter.execute("ref-1", {
      ...base,
      command: { ...base.command, timeout: 120 },
      request: { ...base.request, maxMemoryMb: 2048, maxCpuSeconds: 10 },
      signal: controller.signal,
    } as never)
    const execCall = call.mock.lastCall
    expect(execCall?.[0]).toBe("environment_task_shell_exec")
    expect(execCall?.[1]).toEqual(
      expect.objectContaining({
        timeoutMs: 120_000,
        maxCpuMs: 10_000,
        operationId: expect.any(String),
      })
    )
    controller.abort()
    expect(call).toHaveBeenCalledWith("environment_task_shell_cancel", {
      operationId: execCall?.[1].operationId,
    })
    finish(wire({ timeoutMs: 5_000 }))
    // The receipt attests the budget the Host bound the command to.
    await expect(pending).resolves.toMatchObject({
      confinement: { maxCpuSeconds: 10, maxMemoryMb: 1024 },
    })

    // Without a budget nothing is asked of the Host and nothing is attested.
    const unbudgeted = await adapter.execute("ref-1", base)
    expect(call.mock.lastCall?.[1]).not.toHaveProperty("maxCpuMs")
    expect(unbudgeted.confinement).not.toHaveProperty("maxCpuSeconds")

    // A runtime without a CPU quota cannot bound CPU time: refused.
    call.mockImplementationOnce(async () => {
      throw Object.assign(new Error("no CPU quota"), {
        code: "sandbox_task_shell_cpu_unattested",
      })
    })
    await expect(
      adapter.execute("ref-1", { ...base, request: { ...base.request, maxCpuSeconds: 3 } })
    ).rejects.toMatchObject({ code: "policy-not-attested" })

    // The receipt names a root disk cap only when the Host saw it enforced.
    expect(unbudgeted.confinement).not.toHaveProperty("maxDiskMb")
    call.mockImplementationOnce(async () => wire({ diskMib: 20_480 }))
    const capped = await adapter.execute("ref-1", base)
    expect(capped.confinement).toMatchObject({ maxDiskMb: 20_480 })
  })
})

describe("getContainerExec", () => {
  it("is null outside a headless Host", () => {
    __setContainerExecForTesting(undefined)
    expect(getContainerExec()).toBeNull()
  })

  it("is an adapter on a headless Host", () => {
    __setContainerExecForTesting(undefined)
    const globals = globalThis as Record<string, unknown>
    globals.__COGNIA_HEADLESS__ = true
    try {
      const adapter = getContainerExec()
      expect(adapter).not.toBeNull()
      expect(getContainerExec()).toBe(adapter)
    } finally {
      delete globals.__COGNIA_HEADLESS__
    }
  })

  it("is an adapter on a Desktop Tauri shell (D3.2)", () => {
    __setContainerExecForTesting(undefined)
    const globals = globalThis as Record<string, unknown>
    const prevWindow = globals.window
    globals.window = { __TAURI_INTERNALS__: {} }
    try {
      const adapter = getContainerExec()
      expect(adapter).not.toBeNull()
      expect(getContainerExec()).toBe(adapter)
    } finally {
      if (prevWindow === undefined) delete globals.window
      else globals.window = prevWindow
      __setContainerExecForTesting(undefined)
    }
  })
})
