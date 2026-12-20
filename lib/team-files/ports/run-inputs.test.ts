import { getExecutionRun } from "@/lib/db/execution-runs"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

import { prepareRunInputs } from "../run-inputs"
import { resolveTeamFilesSession } from "../session"
import { isRunLive, port } from "./run-inputs"

jest.mock("@/lib/db/execution-runs", () => ({ getExecutionRun: jest.fn() }))
jest.mock("../run-inputs", () => ({ prepareRunInputs: jest.fn(async () => undefined) }))
jest.mock("../session", () => ({ resolveTeamFilesSession: jest.fn(async () => null) }))

const run = (status: ExecutionRun["status"]) => ({ id: "run_1", status }) as ExecutionRun

describe("team-file-run-inputs port", () => {
  it("counts a run as live until it reaches an end or its record is gone", async () => {
    jest.mocked(getExecutionRun).mockResolvedValueOnce(run("running"))
    expect(await isRunLive("run_1")).toBe(true)
    jest.mocked(getExecutionRun).mockResolvedValueOnce(run("waiting"))
    expect(await isRunLive("run_1")).toBe(true)
    jest.mocked(getExecutionRun).mockResolvedValueOnce(run("completed"))
    expect(await isRunLive("run_1")).toBe(false)
    jest.mocked(getExecutionRun).mockResolvedValueOnce(run("cancelled"))
    expect(await isRunLive("run_1")).toBe(false)
    jest.mocked(getExecutionRun).mockResolvedValueOnce(undefined)
    expect(await isRunLive("run_1")).toBe(false)
  })

  it("prepares through this Host's person's session and the run record", async () => {
    const request = { runId: "run_1", root: "/run", placements: [], ignoreFile: "x" }
    await port.prepare(request)
    expect(prepareRunInputs).toHaveBeenCalledWith(request, expect.any(Object))
    const deps = jest.mocked(prepareRunInputs).mock.calls[0]![1]
    await deps.resolveSession()
    expect(resolveTeamFilesSession).toHaveBeenCalled()
    expect(deps.isRunLive).toBe(isRunLive)
  })
})
