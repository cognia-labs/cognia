const invoke = jest.fn()
jest.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}))
const warn = jest.fn()
jest.mock("@cognia/logging", () => ({
  loggers: { app: { warn: (...args: unknown[]) => warn(...args) } },
}))
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: async (namespace: string) => (key: string) => `${namespace}.${key}`,
}))

import { askAboutProcessesAtQuit, relaunchKeepingProcesses } from "./process-handover"

const COMMAND = "plugin_persistent_process_plan_handover"

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(undefined)
})

describe("relaunchKeepingProcesses", () => {
  it("announces the restart before it happens", async () => {
    const steps: string[] = []
    invoke.mockImplementation(async (_command, { plan }) => steps.push(plan.kind))
    await relaunchKeepingProcesses(async () => void steps.push("relaunch"))
    expect(steps).toEqual(["restart", "relaunch"])
  })

  it("takes the announcement back when the app did not restart", async () => {
    const relaunch = async () => {
      throw new Error("denied")
    }
    await expect(relaunchKeepingProcesses(relaunch)).rejects.toThrow("denied")
    expect(invoke.mock.calls).toEqual([
      [COMMAND, { plan: { kind: "restart" } }],
      [COMMAND, { plan: { kind: "cancelRestart" } }],
    ])
  })

  it("restarts even when the announcement fails", async () => {
    invoke.mockRejectedValue(new Error("no such command"))
    const relaunch = jest.fn(async () => {})
    await relaunchKeepingProcesses(relaunch)
    expect(relaunch).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith("could not announce how the app ends", {
      error: "no such command",
    })
  })
})

describe("askAboutProcessesAtQuit", () => {
  it("hands over the question in the user's language", async () => {
    await askAboutProcessesAtQuit()
    const text = (key: string) => `plugins.persistentProcesses.handover.${key}`
    expect(invoke).toHaveBeenCalledWith(COMMAND, {
      plan: {
        kind: "update",
        question: {
          title: text("title"),
          message: text("message"),
          keep: text("keep"),
          stop: text("stop"),
        },
      },
    })
  })
})
