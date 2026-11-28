import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
jest.mock("@/lib/i18n/runtime-translator", () => ({
  currentLocale: jest.fn(async () => "en"),
}))
/**
 * Tests for lib/auth-providers/feishu/cli/exec-lark-cli.ts.
 *
 * Overrides the bounded process port so the wrapper can be exercised without
 * an actual lark-cli binary on PATH. Auth bridge is bypassed via the
 * `__authOverride` escape hatch on every call.
 */

import { execLarkCli, __setLarkCliBinaryForTests } from "./exec-lark-cli"
import { resolveLarkAuth, type LarkAuthBridgeResult } from "./auth-bridge"
jest.mock("./auth-bridge", () => ({ resolveLarkAuth: jest.fn() }))
import { __setLarkCliProcessRunnerForTests } from "./process"
import { getConnectionManager } from "@/lib/plugin/auth/connection-manager"
jest.mock("@/lib/plugin/auth/connection-manager", () => ({ getConnectionManager: jest.fn() }))

const mockProcessRunner = jest.fn()

const okAuth: LarkAuthBridgeResult = {
  ok: true,
  adapterId: "lark-1",
  identity: "user",
  env: {
    LARKSUITE_CLI_APP_ID: "cli_x",
    LARKSUITE_CLI_APP_SECRET: "s-x",
    LARKSUITE_CLI_USER_ACCESS_TOKEN: "uat-x",
  },
}

beforeEach(() => {
  mockProcessRunner.mockReset()
  __setLarkCliProcessRunnerForTests(mockProcessRunner)
  __setLarkCliBinaryForTests("/fake/lark-cli")
})

it("drops a calendar read when its Host connection moved while the CLI was running", async () => {
  const fence = jest.fn(async () => {
    throw new Error("connection-revision-changed")
  })
  jest.mocked(getConnectionManager).mockReturnValue({ getConnection: fence } as never)
  mockProcessRunner.mockResolvedValue({ stdout: '{"events":["stale"]}', stderr: "" })
  await expect(
    execLarkCli({
      args: ["calendar", "+agenda"],
      __authOverride: {
        ...okAuth,
        connection: { ref: "host-ref", revision: 3 },
      } as LarkAuthBridgeResult,
    })
  ).rejects.toThrow("connection-revision-changed")
  expect(fence).toHaveBeenCalledWith("host-ref", 3)
})

afterAll(() => {
  __setLarkCliProcessRunnerForTests(null)
  __setLarkCliBinaryForTests(null)
})

describe("execLarkCli — happy path", () => {
  it("threads the complete skill context to authentication", async () => {
    jest.mocked(resolveLarkAuth).mockResolvedValueOnce({
      ok: false,
      reason: "personal_access_refused",
      adapterId: "lark-1",
      message: "personal_access_refused",
    })
    const context = { sessionId: "im-session", actingSenders: "unknown" as const }
    const result = await execLarkCli({ args: ["calendar", "+agenda"], context })
    expect(resolveLarkAuth).toHaveBeenCalledWith(expect.objectContaining({ context }))
    expect(result).toMatchObject({ status: "error", message: "personal_access_refused" })
    expect(mockProcessRunner).not.toHaveBeenCalled()
  })
  it("parses JSON stdout and returns ok", async () => {
    mockProcessRunner.mockResolvedValue({
      stdout: JSON.stringify({ events: [{ id: "e1" }] }),
      stderr: "",
    })
    const r = await execLarkCli({
      args: ["calendar", "+list-events"],
      __authOverride: okAuth,
    })
    expect(r.status).toBe("ok")
    if (r.status === "ok") {
      expect(r.data).toEqual({ events: [{ id: "e1" }] })
      expect(r.adapterId).toBe("lark-1")
      expect(r.identity).toBe("user")
    }
  })

  it("returns raw string when stdout is not JSON", async () => {
    mockProcessRunner.mockResolvedValue({ stdout: "hello world\n", stderr: "" })
    const r = await execLarkCli({ args: ["version"], __authOverride: okAuth })
    expect(r.status).toBe("ok")
    if (r.status === "ok") expect(r.data).toBe("hello world")
  })

  it("returns null data for empty stdout", async () => {
    mockProcessRunner.mockResolvedValue({ stdout: "  \n  ", stderr: "" })
    const r = await execLarkCli({ args: ["noop"], __authOverride: okAuth })
    expect(r.status).toBe("ok")
    if (r.status === "ok") expect(r.data).toBeNull()
  })
})

describe("execLarkCli — argv composition", () => {
  it.each([
    ["--as", "bot"],
    ["--as=bot"],
    ["--as", "auto"],
    ["--as", "user", "--as=user"],
    ["--profile", "work"],
    ["--profile=work"],
    ["sheets", "+cells-search", "--match-case", "--profile=work"],
    ["task", "+get-my-tasks", "--complete", "--as=bot"],
    ["drive", "+list-comments", "--need-relation", "--profile=work"],
    ["drive", "+add-comment", "--full-comment", "--as=bot"],
  ])("rejects conflicting or independent identity selectors: %j", async (...args) => {
    mockProcessRunner.mockResolvedValue({ stdout: "{}", stderr: "" })
    const result = await execLarkCli({ args, __authOverride: okAuth })
    expect(result).toMatchObject({ status: "error", reason: "invalid_account_selection" })
    expect(mockProcessRunner).not.toHaveBeenCalled()
  })

  it.each(["--profile", "--as=bot"])(
    "keeps selector-like document content as data: %s",
    async (content) => {
      mockProcessRunner.mockResolvedValue({ stdout: "{}", stderr: "" })
      await execLarkCli({ args: ["docs", "+create", "--content", content], __authOverride: okAuth })
      expect(mockProcessRunner.mock.calls[0][1]).toEqual([
        "--as",
        "user",
        "docs",
        "+create",
        "--content",
        content,
      ])
    }
  )

  it("normalizes a matching equals-form identity to one canonical flag", async () => {
    mockProcessRunner.mockResolvedValue({ stdout: "{}", stderr: "" })
    await execLarkCli({ args: ["calendar", "+agenda", "--as=user"], __authOverride: okAuth })
    expect(mockProcessRunner.mock.calls[0][1]).toEqual(["--as", "user", "calendar", "+agenda"])
  })

  it("prepends --as <identity> when caller omitted it", async () => {
    mockProcessRunner.mockResolvedValue({ stdout: "{}", stderr: "" })
    await execLarkCli({
      args: ["calendar", "+list-events"],
      __authOverride: okAuth,
    })
    const argv = mockProcessRunner.mock.calls[0][1] as string[]
    expect(argv.slice(0, 2)).toEqual(["--as", "user"])
    expect(argv).toContain("+list-events")
  })

  it("does not duplicate --as when caller already supplied it", async () => {
    mockProcessRunner.mockResolvedValue({ stdout: "{}", stderr: "" })
    await execLarkCli({
      args: ["--as", "user", "calendar", "+list-events"],
      __authOverride: okAuth,
    })
    const argv = mockProcessRunner.mock.calls[0][1] as string[]
    expect(argv.filter((a) => a === "--as")).toHaveLength(1)
  })

  it("appends --yes when confirmed=true", async () => {
    mockProcessRunner.mockResolvedValue({ stdout: "{}", stderr: "" })
    await execLarkCli({
      args: ["calendar", "+delete-event"],
      confirmed: true,
      __authOverride: okAuth,
    })
    const argv = mockProcessRunner.mock.calls[0][1] as string[]
    expect(argv).toContain("--yes")
  })

  it("does not append --yes when confirmed not set", async () => {
    mockProcessRunner.mockResolvedValue({ stdout: "{}", stderr: "" })
    await execLarkCli({ args: ["calendar", "+x"], __authOverride: okAuth })
    const argv = mockProcessRunner.mock.calls[0][1] as string[]
    expect(argv).not.toContain("--yes")
  })
})

describe("execLarkCli — env injection", () => {
  it("merges auth env onto process.env", async () => {
    mockProcessRunner.mockResolvedValue({ stdout: "{}", stderr: "" })
    await execLarkCli({ args: ["calendar"], __authOverride: okAuth })
    const opts = mockProcessRunner.mock.calls[0][2] as { env: Record<string, string> }
    expect(opts.env.LARKSUITE_CLI_APP_ID).toBe("cli_x")
    expect(opts.env.LARKSUITE_CLI_USER_ACCESS_TOKEN).toBe("uat-x")
    expect(opts.env.LARKSUITE_CLI_APP_SECRET).toBe("s-x")
  })
})

describe("execLarkCli — error paths", () => {
  it("auth_unavailable when bridge returns ok=false", async () => {
    const r = await execLarkCli({
      args: ["x"],
      __authOverride: {
        ok: false,
        reason: "no_adapter",
        message: "no Lark adapter",
      },
    })
    expect(r.status).toBe("error")
    if (r.status === "error") {
      expect(r.reason).toBe("auth_unavailable")
      expect(r.message).toContain("no Lark adapter")
    }
  })

  it("binary_not_found when the process port reports a missing binary", async () => {
    mockProcessRunner.mockResolvedValue({ stdout: "", stderr: "no such file", notFound: true })
    const r = await execLarkCli({ args: ["x"], __authOverride: okAuth })
    expect(r.status).toBe("error")
    if (r.status === "error") expect(r.reason).toBe("binary_not_found")
  })

  it("timeout when killed/SIGTERM", async () => {
    mockProcessRunner.mockResolvedValue({ stdout: "", stderr: "", timedOut: true })
    const r = await execLarkCli({
      args: ["slow"],
      timeoutMs: 1000,
      __authOverride: okAuth,
    })
    expect(r.status).toBe("error")
    if (r.status === "error") expect(r.reason).toBe("timeout")
  })

  it("hitl_required when lark-cli exits with code 10", async () => {
    mockProcessRunner.mockResolvedValue({
      stdout: "",
      exitCode: 10,
      stderr: "Confirmation required: pass --yes",
    })
    const r = await execLarkCli({
      args: ["calendar", "+delete-event"],
      __authOverride: okAuth,
    })
    expect(r.status).toBe("error")
    if (r.status === "error") {
      expect(r.reason).toBe("hitl_required")
      expect(r.exitCode).toBe(10)
    }
  })

  it("non_zero_exit for other failures", async () => {
    mockProcessRunner.mockResolvedValue({
      stdout: "",
      exitCode: 2,
      stderr: "bad arg",
      message: "command failed",
    })
    const r = await execLarkCli({ args: ["x"], __authOverride: okAuth })
    expect(r.status).toBe("error")
    if (r.status === "error") {
      expect(r.reason).toBe("non_zero_exit")
      expect(r.exitCode).toBe(2)
      expect(r.stderr).toBe("bad arg")
    }
  })
})

describe("execLarkCli — timeout clamping", () => {
  it("clamps timeoutMs above 5min to 5min", async () => {
    mockProcessRunner.mockResolvedValue({ stdout: "{}", stderr: "" })
    await execLarkCli({
      args: ["x"],
      timeoutMs: 999_999_999,
      __authOverride: okAuth,
    })
    const opts = mockProcessRunner.mock.calls[0][2] as { timeoutMs: number }
    expect(opts.timeoutMs).toBe(5 * 60 * 1000)
  })

  it("clamps timeoutMs below 1s up to 1s", async () => {
    mockProcessRunner.mockResolvedValue({ stdout: "{}", stderr: "" })
    await execLarkCli({ args: ["x"], timeoutMs: 50, __authOverride: okAuth })
    const opts = mockProcessRunner.mock.calls[0][2] as { timeoutMs: number }
    expect(opts.timeoutMs).toBe(1000)
  })
})

it.each(["# Partial document", '{"content":"partial'])(
  "rejects truncated stdout before parsing: %s",
  async (stdout) => {
    mockProcessRunner.mockResolvedValue({ stdout, stderr: "", exitCode: 0, truncated: true })
    await expect(
      execLarkCli({ args: ["docs", "+fetch"], __authOverride: okAuth })
    ).resolves.toMatchObject({ status: "error", reason: "output_truncated" })
  }
)

it.each([
  ["base", "+title-resolve"],
  ["calendar", "+search-event"],
  ["docs", "+search"],
  ["task", "+get-my-tasks"],
  ["task", "+tasklist-search"],
])("requires the personal refusal for user-only command %s %s", async (...args) => {
  jest.mocked(resolveLarkAuth).mockResolvedValueOnce({
    ok: false,
    reason: "personal_access_refused",
    adapterId: "lark-1",
    message: "Personal Lark access needs the principal registry.",
  })
  await expect(execLarkCli({ args, context: { sessionId: "bot-topic" } })).resolves.toMatchObject({
    status: "error",
    reason: "auth_unavailable",
    message: expect.stringContaining("principal registry"),
  })
  expect(resolveLarkAuth).toHaveBeenLastCalledWith(expect.objectContaining({ identity: "user" }))
  expect(mockProcessRunner).not.toHaveBeenCalled()
})

it("forwards direct Host ingest admission to the shared auth bridge", async () => {
  const credentialContext = { localAuthorization: LOCAL_PERSON_RUN } as const
  jest.mocked(resolveLarkAuth).mockResolvedValueOnce({
    ok: false,
    reason: "personal_access_refused",
    message: "refused",
    adapterId: "a",
  })
  await execLarkCli({ args: ["docs", "+fetch"], adapterId: "a", credentialContext })
  expect(resolveLarkAuth).toHaveBeenLastCalledWith(
    expect.objectContaining({ adapterId: "a", credentialContext })
  )
})

it("refuses a user-only command forced onto the bot identity without authenticating", async () => {
  jest.mocked(resolveLarkAuth).mockClear()
  await expect(
    execLarkCli({ args: ["docs", "+search"], identity: "bot", context: { sessionId: "s1" } })
  ).resolves.toEqual({
    status: "error",
    reason: "auth_unavailable",
    message: expect.stringMatching(/^personal_access_refused: .*principal registry/),
  })
  expect(resolveLarkAuth).not.toHaveBeenCalled()
  expect(mockProcessRunner).not.toHaveBeenCalled()
})
