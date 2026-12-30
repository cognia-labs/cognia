import { WallClockTimers } from "./wall-clock-timers"

it("rechecks the wall clock after each chunk and ignores a replaced callback", () => {
  let now = 0
  const timers: Array<{ run: () => void; delay: number }> = []
  const host = new WallClockTimers(60, {
    now: () => now,
    setTimeout: (run, delay) =>
      timers.push({ run, delay }) as unknown as ReturnType<typeof setTimeout>,
    clearTimeout: jest.fn(),
  })
  const due = jest.fn()
  host.onDue(due)
  host.arm("test", 10)
  host.arm("test", 90)
  now = 60
  timers[0].run()
  timers[1].run()
  now = 40
  timers[2].run()
  expect(due).not.toHaveBeenCalled()
  expect(timers.map(({ delay }) => delay)).toEqual([10, 60, 30, 50])
  now = 92
  timers[3].run()
  expect(due).toHaveBeenCalledWith("test", 90)
  expect(host.armedCount).toBe(0)
})
