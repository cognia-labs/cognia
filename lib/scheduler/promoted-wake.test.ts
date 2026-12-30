import { handlePromotedTaskWake } from "./promoted-wake"
import { parseSchedulerQuery } from "./page-query"
import { parseCogniaDeeplink } from "@/lib/navigation/cognia-deeplink"

function deps() {
  const selectTask = jest.fn()
  const initialize = jest.fn(async () => undefined)
  const run = jest.fn<Promise<unknown>, [string, string]>(async () => ({ id: "exec" }))
  const navigate = jest.fn()
  const warn = jest.fn()
  return {
    selectTask,
    initialize,
    run,
    navigate,
    warn,
    d: {
      navigate,
      warn,
      loadStore: async () => ({ selectTask, initialize }),
      loadRunner: async () => run,
    },
  }
}

describe("handlePromotedTaskWake", () => {
  it.each(["task-42", "bucket: job%2F / 3"])(
    "keeps %s selected after route hydration without disclosing the wake token",
    async (id) => {
      const route = parseCogniaDeeplink(
        `cognia://scheduler/task/${encodeURIComponent(id)}?run=private-token`
      )
      if (route.kind !== "open_scheduler_task" || !route.taskId) throw new Error("Missing task ID")
      const x = deps()
      await handlePromotedTaskWake({ taskId: route.taskId, runToken: route.runToken }, x.d)
      const url = new URL(x.navigate.mock.calls[0][0], "https://app.local")
      expect(parseSchedulerQuery(url.searchParams)).toEqual({ legacyTaskId: id })
      expect(url.href).not.toContain("private-token")
      expect(x.run).toHaveBeenCalledWith(id, "private-token")
    }
  )
  it("selects the task and navigates without running when no token is present", async () => {
    const x = deps()
    await expect(handlePromotedTaskWake({ taskId: "t1" }, x.d)).resolves.toEqual({ ran: false })
    expect(x.selectTask).toHaveBeenCalledWith("t1")
    expect(x.navigate).toHaveBeenCalledWith("/scheduler?taskId=t1")
    expect(x.initialize).not.toHaveBeenCalled()
    expect(x.run).not.toHaveBeenCalled()
  })

  it("initialises the store then runs the promoted task when a token is present", async () => {
    const x = deps()
    await expect(handlePromotedTaskWake({ taskId: "t1", runToken: "tok" }, x.d)).resolves.toEqual({
      ran: true,
    })
    expect(x.initialize).toHaveBeenCalledTimes(1)
    expect(x.run).toHaveBeenCalledWith("t1", "tok")
    expect(x.warn).not.toHaveBeenCalled()
  })

  it("reports a rejected or early wake as not run", async () => {
    const x = deps()
    x.run.mockResolvedValueOnce(null)
    await expect(handlePromotedTaskWake({ taskId: "t1", runToken: "tok" }, x.d)).resolves.toEqual({
      ran: false,
    })
    expect(x.warn).not.toHaveBeenCalled()
  })

  it("logs and reports ran=false when the run fails", async () => {
    const x = deps()
    x.run.mockRejectedValueOnce(new Error("bad token"))
    await expect(handlePromotedTaskWake({ taskId: "t1", runToken: "tok" }, x.d)).resolves.toEqual({
      ran: false,
    })
    expect(x.warn).toHaveBeenCalledWith(
      "promoted task wake-up failed",
      expect.objectContaining({ taskId: "t1" })
    )
  })

  it("falls back to console.warn and the real module loaders", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const selectTask = jest.fn()
    const initialize = jest.fn(async () => {
      throw new Error("no db")
    })
    jest.doMock("@/stores/scheduler/scheduler-store", () => ({
      useSchedulerStore: { getState: () => ({ selectTask, initialize }) },
    }))
    const runPromotedTask = jest.fn()
    jest.doMock("@/lib/scheduler/task-scheduler", () => ({
      getTaskScheduler: () => ({ runPromotedTask }),
    }))
    const navigate = jest.fn()
    await expect(
      handlePromotedTaskWake({ taskId: "t2", runToken: "tok" }, { navigate })
    ).resolves.toEqual({ ran: false })
    expect(selectTask).toHaveBeenCalledWith("t2")
    expect(warnSpy).toHaveBeenCalled()
    expect(runPromotedTask).not.toHaveBeenCalled()
    warnSpy.mockRestore()
    jest.dontMock("@/stores/scheduler/scheduler-store")
    jest.dontMock("@/lib/scheduler/task-scheduler")
  })
})
