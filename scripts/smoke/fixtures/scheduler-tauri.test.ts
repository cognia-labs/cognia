/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { armTask, disarmTask, listenTaskDue } from "@/lib/scheduler/daemon-bridge"

jest.mock("@/lib/scheduler/daemon-bridge", () => ({
  armTask: jest.fn(),
  disarmTask: jest.fn().mockResolvedValue(undefined),
  listenTaskDue: jest.fn().mockResolvedValue(() => {}),
}))

it("retains the original resume receipt and cancels the latest alarm after a clock rollback and reload", async () => {
  const id = crypto.randomUUID()
  Object.assign(globalThis, { __SCHEDULER_SMOKE_ID__: id })
  const original = await import("./scheduler-tauri")
  jest.mocked(armTask).mockResolvedValueOnce(17).mockResolvedValueOnce(23)
  const receipt = await original.armSchedulerResumeSmoke()
  const key = receipt.database + ":resume-generation"
  try {
    expect(receipt.generation).toBe(17)
    const slot = Date.parse(receipt.scheduledFor)
    for (const [listener] of jest.mocked(listenTaskDue).mock.calls)
      listener({ taskId: receipt.taskId, scheduledForMs: slot, firedAtMs: slot, generation: 17 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(armTask).toHaveBeenLastCalledWith(receipt.taskId, slot)
    expect(armTask).toHaveBeenCalledTimes(2)
    await jest.isolateModulesAsync(async () => {
      const afterReload = await import("./scheduler-tauri")
      const { default: Dexie } = await import("dexie")
      const remove = jest.spyOn(Dexie, "delete").mockResolvedValue(undefined)
      const cancel = jest.mocked((await import("@/lib/scheduler/daemon-bridge")).disarmTask)
      const saved = localStorage.getItem(key)!
      for (const incomplete of [null, JSON.stringify({ generation: 17 })]) {
        if (incomplete) localStorage.setItem(key, incomplete)
        else localStorage.removeItem(key)
        await expect(
          afterReload.cleanupSchedulerResumeSmoke({ ...receipt, sameProcess: true })
        ).rejects.toThrow("matching arm receipt")
      }
      localStorage.setItem(key, saved)
      await expect(
        afterReload.cleanupSchedulerResumeSmoke({ ...receipt, generation: 23, sameProcess: true })
      ).rejects.toThrow("matching arm receipt")
      expect(cancel).not.toHaveBeenCalled()
      expect(remove).not.toHaveBeenCalled()
      await afterReload.cleanupSchedulerResumeSmoke({ ...receipt, sameProcess: true })
      expect(cancel).toHaveBeenCalledWith(receipt.taskId, 23)
      expect(remove).toHaveBeenCalledWith(receipt.database)
      expect(localStorage.getItem(key)).toBeNull()
      localStorage.setItem(key, "{")
    })
  } finally {
    await original.cleanupSchedulerResumeSmoke()
    Reflect.deleteProperty(globalThis, "__SCHEDULER_SMOKE_ID__")
  }
  expect(localStorage.getItem(key)).toBeNull()
  expect(disarmTask).toHaveBeenCalledWith(receipt.taskId, 23)
})
