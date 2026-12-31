/** @jest-environment jsdom */

jest.mock("@/lib/native/utils", () => ({ isTauri: jest.fn() }))
jest.mock("@/lib/native/external-agent", () => ({
  acpTerminalCreate: jest.fn(),
  acpTerminalKill: jest.fn(),
  acpTerminalOutput: jest.fn(),
  acpTerminalRelease: jest.fn(),
  acpTerminalWaitForExit: jest.fn(),
}))

import { isTauri } from "@/lib/native/utils"
import {
  acpTerminalCreate,
  acpTerminalKill,
  acpTerminalOutput,
  acpTerminalRelease,
  acpTerminalWaitForExit,
} from "@/lib/native/external-agent"
import { __setLarkCliProcessRunnerForTests, runLarkCliProcess } from "./process"

const options = { timeoutMs: 1_000, maxOutputBytes: 4_096 }

beforeEach(() => {
  jest.clearAllMocks()
  __setLarkCliProcessRunnerForTests(null)
  jest.mocked(isTauri).mockReturnValue(false)
})

afterAll(() => __setLarkCliProcessRunnerForTests(null))

it("fails closed in a browser without a desktop process host", async () => {
  await expect(runLarkCliProcess("lark-cli", ["--version"], options)).resolves.toMatchObject({
    notFound: true,
  })
})

it("runs through the bounded Tauri terminal bridge", async () => {
  jest.mocked(isTauri).mockReturnValue(true)
  jest.mocked(acpTerminalCreate).mockResolvedValue("terminal-1")
  jest.mocked(acpTerminalWaitForExit).mockResolvedValue({
    exitStatus: { exitCode: 0, signal: null },
  })
  jest.mocked(acpTerminalOutput).mockResolvedValue({
    output: "lark-cli version 1.0.83",
    truncated: false,
    exitStatus: { exitCode: 0, signal: null },
  })
  jest.mocked(acpTerminalRelease).mockResolvedValue(undefined)

  await expect(
    runLarkCliProcess("lark-cli", ["--version"], {
      ...options,
      env: { LARK_APP_ID: "cli_test" },
    })
  ).resolves.toMatchObject({ stdout: "lark-cli version 1.0.83", exitCode: 0 })
  expect(acpTerminalCreate).toHaveBeenCalledWith(
    "cognia:lark-cli",
    "lark-cli",
    ["--version"],
    undefined,
    { LARK_APP_ID: "cli_test" },
    4_096
  )
  expect(acpTerminalWaitForExit).toHaveBeenCalledWith("terminal-1", 1)
  expect(acpTerminalRelease).toHaveBeenCalledWith("terminal-1")
})

it("supports a deterministic runner override", async () => {
  const runner = jest.fn(async () => ({ stdout: "ok", stderr: "", exitCode: 0 }))
  __setLarkCliProcessRunnerForTests(runner)
  await expect(runLarkCliProcess("custom", ["x"], options)).resolves.toMatchObject({
    stdout: "ok",
  })
  expect(runner).toHaveBeenCalledWith("custom", ["x"], options)
})

describe("a caller that stops waiting", () => {
  it("ends the process and says that its time was up", async () => {
    jest.mocked(isTauri).mockReturnValue(true)
    jest.mocked(acpTerminalCreate).mockResolvedValue("terminal-1")
    let ended!: () => void
    jest
      .mocked(acpTerminalWaitForExit)
      .mockReturnValue(
        new Promise(
          (resolve) =>
            (ended = () => resolve({ exitStatus: { exitCode: null, signal: "SIGKILL" } }))
        )
      )
    jest.mocked(acpTerminalKill).mockImplementation(async () => ended())
    jest.mocked(acpTerminalOutput).mockResolvedValue({
      output: "half",
      truncated: false,
    } as never)
    jest.mocked(acpTerminalRelease).mockResolvedValue(undefined)
    const controller = new AbortController()
    const result = runLarkCliProcess("lark-cli", ["x"], { ...options, signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(acpTerminalKill).not.toHaveBeenCalled()
    controller.abort()
    await expect(result).resolves.toMatchObject({ timedOut: true })
    expect(acpTerminalKill).toHaveBeenCalledTimes(1)
    expect(acpTerminalRelease).toHaveBeenCalledWith("terminal-1")
  })

  it("starts nothing once it has stopped", async () => {
    jest.mocked(isTauri).mockReturnValue(true)
    await expect(
      runLarkCliProcess("lark-cli", ["x"], { ...options, signal: AbortSignal.abort() })
    ).resolves.toMatchObject({ timedOut: true })
    expect(acpTerminalCreate).not.toHaveBeenCalled()
  })
})
