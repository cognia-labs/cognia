/**
 * Tests for the `cognia-agent rpc` command.
 */

import { rpcCommand } from "./rpc-command"
import type { ParsedArgs } from "./args"
import { VERSION } from "../version"

function makeArgs(overrides: Partial<ParsedArgs> = {}): ParsedArgs {
  return {
    command: "rpc",
    positionals: [],
    rest: [],
    flags: {},
    help: false,
    version: false,
    ...overrides,
  }
}

describe("rpcCommand", () => {
  it("prints help and exits 0 with --help", async () => {
    const lines: string[] = []
    const out = {
      write: (s: string) => {
        lines.push(s)
      },
      error: (_s: string) => {},
      json: (_value: unknown) => {},
    }
    const code = await rpcCommand(makeArgs({ help: true }), { out })
    expect(code).toBe(0)
    expect(lines.join("")).toContain("JSON-RPC 2.0")
  })

  it("reports its own version, not the version of the project it was started in", async () => {
    const before = process.env.npm_package_version
    process.env.npm_package_version = "9.9.91"
    const createServer = jest.fn((_options: { hostVersion: string; runtimeVersion: string }) => ({
      serve: async () => undefined,
    }))
    try {
      await rpcCommand(makeArgs(), {
        loadConfig: () => ({}) as never,
        createService: () => ({ close: jest.fn() }) as never,
        createServer: createServer as never,
      })
    } finally {
      if (before === undefined) delete process.env.npm_package_version
      else process.env.npm_package_version = before
    }
    expect(createServer.mock.calls[0]![0]).toMatchObject({
      hostVersion: VERSION,
      runtimeVersion: VERSION,
    })
  })

  it("starts the RPC service with CLI model, provider, and backend overrides", async () => {
    const serve = jest.fn(async () => undefined)
    const createService = jest.fn(() => ({ close: jest.fn() }) as never)
    const createServer = jest.fn(() => ({ serve }) as never)
    const loadConfig = jest.fn(
      () =>
        ({
          model: "base-model",
          provider: "base-provider",
          agentBackend: "builtin",
        }) as never
    )

    const code = await rpcCommand(
      makeArgs({
        flags: {
          model: "sdk-model",
          provider: "sdk-provider",
          backend: "external-host",
        },
      }),
      { loadConfig, createService, createServer }
    )

    expect(code).toBe(0)
    expect(createService).toHaveBeenCalledWith({
      config: expect.objectContaining({
        model: "sdk-model",
        provider: "sdk-provider",
        agentBackend: "external-host",
      }),
      home: expect.any(String),
    })
    expect(createServer).toHaveBeenCalledWith(
      expect.objectContaining({
        service: createService.mock.results[0]!.value,
        hostVersion: VERSION,
        runtimeVersion: VERSION,
        instanceId: expect.any(String),
      })
    )
    expect(serve).toHaveBeenCalledTimes(1)
  })

  it("routes library logs to stderr for the life of the server", async () => {
    // stdout is the JSON-RPC wire — a single `[INFO]` from the plugin or
    // external-agent stack on it breaks client framing. The command must
    // install the CLI sink before the service boots.
    const calls: string[] = []
    const restore = jest.fn(() => {
      calls.push("restore")
    })
    const configureLogging = jest.fn(() => {
      calls.push("configure")
      return restore
    })
    const serve = jest.fn(async () => {
      calls.push("serve")
    })
    const createService = jest.fn(() => {
      calls.push("service")
      return { close: jest.fn() } as never
    })

    const code = await rpcCommand(makeArgs({ flags: { verbose: true } }), {
      loadConfig: () => ({}) as never,
      configureLogging,
      createService,
      createServer: () => ({ serve }) as never,
    })

    expect(code).toBe(0)
    expect(configureLogging).toHaveBeenCalledWith({ surface: "headless", verbose: true })
    // Never restored: a late log line on stdout would break the framing.
    expect(calls).toEqual(["configure", "service", "serve"])
  })

  it("returns 1 and emits a structured diagnostic when startup fails", async () => {
    const write = jest.spyOn(process.stderr, "write").mockImplementation(() => true)
    const close = jest.fn(async () => undefined)
    const createService = jest.fn(() => ({ close }) as never)
    const createServer = jest.fn(
      () => ({ serve: jest.fn(async () => Promise.reject(new Error("startup failed"))) }) as never
    )

    try {
      await expect(
        rpcCommand(makeArgs(), {
          loadConfig: () => ({}) as never,
          createService,
          createServer,
        })
      ).resolves.toBe(1)
      expect(write).toHaveBeenCalledWith(expect.stringContaining('"message":"startup failed"'))
      expect(close).toHaveBeenCalledTimes(1)
    } finally {
      write.mockRestore()
    }
  })
})
