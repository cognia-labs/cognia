import { readFileSync } from "node:fs"
import { join } from "node:path"

import {
  __resetLiveBotRunsForTesting,
  cancelLiveBotInstallation,
  cancelLiveBotRun,
  getLiveBotRunSignal,
  registerLiveBotRun,
} from "./live-runs"

beforeEach(() => __resetLiveBotRunsForTesting())

describe("live Bot runs", () => {
  it("answers for a run executing here and for nothing else", () => {
    const controller = new AbortController()
    const unregister = registerLiveBotRun("run_1", "boti_1", controller)
    expect(getLiveBotRunSignal("run_1")).toBe(controller.signal)
    expect(cancelLiveBotRun("run_2")).toBe(false)
    expect(cancelLiveBotRun("run_1")).toBe(true)
    expect(controller.signal.aborted).toBe(true)
    unregister()
    expect(getLiveBotRunSignal("run_1")).toBeUndefined()
  })

  it("stops every run of one installation and leaves the others running", () => {
    const mine = [new AbortController(), new AbortController()]
    const other = new AbortController()
    registerLiveBotRun("run_1", "boti_1", mine[0])
    registerLiveBotRun("run_2", "boti_1", mine[1])
    registerLiveBotRun("run_3", "boti_2", other)
    cancelLiveBotInstallation("boti_1")
    expect(mine.map((controller) => controller.signal.aborted)).toEqual([true, true])
    expect(other.signal.aborted).toBe(false)
  })

  it("keeps a later attempt's registration when an earlier one unregisters", () => {
    const unregisterFirst = registerLiveBotRun("run_1", "boti_1", new AbortController())
    const second = new AbortController()
    registerLiveBotRun("run_1", "boti_1", second)
    unregisterFirst()
    expect(getLiveBotRunSignal("run_1")).toBe(second.signal)
  })

  it("depends on neither the driver nor the step machinery, which both read it", () => {
    const imports = readFileSync(join(__dirname, "live-runs.ts"), "utf8").match(/^import .*$/gm)
    expect(imports).toBeNull()
    expect(readFileSync(join(__dirname, "host-step.ts"), "utf8")).not.toMatch(/from "\.\/run"/)
  })
})
