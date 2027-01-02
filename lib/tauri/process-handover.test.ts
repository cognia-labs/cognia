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
    await relaunchKeepingProcesses()
    expect(invoke.mock.calls).toEqual([[COMMAND, { plan: { kind: "restart" } }], ["app_restart"]])
  })

  it("takes the announcement back when the app did not restart", async () => {
    invoke.mockImplementation(async (command) => {
      if (command === "app_restart") throw new Error("denied")
    })
    await expect(relaunchKeepingProcesses()).rejects.toThrow("denied")
    expect(invoke.mock.calls).toEqual([
      [COMMAND, { plan: { kind: "restart" } }],
      ["app_restart"],
      [COMMAND, { plan: { kind: "cancelRestart" } }],
    ])
  })

  it("restarts even when the announcement fails", async () => {
    invoke.mockImplementation(async (command) => {
      if (command === COMMAND) throw new Error("no such command")
    })
    await relaunchKeepingProcesses()
    expect(invoke).toHaveBeenLastCalledWith("app_restart")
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
