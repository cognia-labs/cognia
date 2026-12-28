import { HostClock } from "./host-clock"

beforeEach(() => jest.useFakeTimers({ now: 1_000_000 }))
afterEach(() => jest.useRealTimers())

it.each([-6_000, 0, 6_000])("counts down a Host time whose clock is off by %i ms", (skew) => {
  const clock = new HostClock()
  const host = () => Date.now() + skew
  const made = host()
  jest.advanceTimersByTime(40)
  clock.observe(made)
  expect(clock.until(made + 5_000)).toBe(5_000)
  jest.advanceTimersByTime(4_999)
  expect(clock.until(made + 5_000)).toBe(1)
  jest.advanceTimersByTime(2)
  expect(clock.until(made + 5_000)).toBe(-1)
})

it("reads a delay that grows as lateness, not as another clock", () => {
  const clock = new HostClock()
  clock.observe(Date.now())
  const made = Date.now()
  jest.advanceTimersByTime(5_200)
  clock.observe(made)
  expect(clock.until(made + 5_000)).toBe(-200)
  // The next one is on time again.
  clock.observe(Date.now())
  expect(clock.until(Date.now() + 5_000)).toBe(5_000)
})

it("does not follow this device's wall clock when that is set", () => {
  const clock = new HostClock()
  const made = Date.now()
  clock.observe(made)
  jest.setSystemTime(Date.now() + 3_600_000)
  expect(clock.until(made + 5_000)).toBe(5_000)
})
