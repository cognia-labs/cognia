/** @jest-environment node */
jest.mock("../renderer-subagent-registry", () => ({
  settleWaitingRendererBackgroundRun: jest.fn(() => true),
}))

import { settleWaitingRendererBackgroundRun } from "../renderer-subagent-registry"
import { port } from "./background-runs"

const settleWaitingMock = settleWaitingRendererBackgroundRun as jest.Mock

beforeEach(() => settleWaitingMock.mockClear())

describe("background-runs port", () => {
  it("settles the waiting run in the renderer registry with the job's outcome", () => {
    const settlement = { status: "done" as const, resultText: "answer" }
    expect(port.settleWaiting("child-1", settlement)).toBe(true)
    expect(settleWaitingMock).toHaveBeenCalledWith("child-1", settlement)
  })

  it("reports a run that is not waiting here", () => {
    settleWaitingMock.mockReturnValueOnce(false)
    expect(
      port.settleWaiting("child-2", { status: "error", error: "Cancelled.", interrupted: true })
    ).toBe(false)
  })
})
