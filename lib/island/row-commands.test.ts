import { registerIslandRowRunner, runIslandRow } from "./row-commands"

it("runs through the registered island and reports whether it happened", async () => {
  expect(await runIslandRow("r", "open-owner")).toBe(false)
  const runner = jest.fn(async () => ({
    requestId: "x",
    revision: 1,
    outcome: "completed" as "completed" | "rejected",
  }))
  const stop = registerIslandRowRunner(runner)
  expect(await runIslandRow("r", "acknowledge")).toBe(true)
  expect(runner).toHaveBeenCalledWith("r", "acknowledge")
  runner.mockResolvedValueOnce({ requestId: "x", revision: 1, outcome: "rejected" })
  expect(await runIslandRow("r", "open-owner")).toBe(false)
  runner.mockRejectedValueOnce(new Error("gone"))
  expect(await runIslandRow("r", "open-owner")).toBe(false)
  stop()
  expect(await runIslandRow("r", "open-owner")).toBe(false)
})

it("keeps a newer island when an older one unregisters late", async () => {
  const answering = () => async () => ({
    requestId: "x",
    revision: 1,
    outcome: "completed" as const,
  })
  const stopOld = registerIslandRowRunner(answering())
  const stopNew = registerIslandRowRunner(answering())
  stopOld()
  expect(await runIslandRow("r", "open-owner")).toBe(true)
  stopNew()
})
