/**
 * @jest-environment jsdom
 */
import {
  __resetStartupContentForTesting,
  holdStartupContent,
  markStartupShellReady,
  STARTUP_CONTENT_TIMEOUT_MS,
  whenStartupContentShown,
} from "./startup-content"

/** Starts waiting and reports whether the wait has ended. */
function wait(): () => boolean {
  let done = false
  void whenStartupContentShown().then(() => {
    done = true
  })
  return () => done
}

const settle = () => jest.advanceTimersByTimeAsync(100)

beforeEach(() => {
  jest.useFakeTimers()
  __resetStartupContentForTesting()
  window.history.replaceState(null, "", "/")
})
afterEach(() => jest.useRealTimers())

it("waits for the chat shell", async () => {
  const shown = wait()
  await settle()
  expect(shown()).toBe(false)
  markStartupShellReady()
  await settle()
  expect(shown()).toBe(true)
})

it("waits for every read that holds the first screen", async () => {
  const first = holdStartupContent()
  const second = holdStartupContent()
  markStartupShellReady()
  const shown = wait()
  first()
  first()
  await settle()
  expect(shown()).toBe(false)
  second()
  await settle()
  expect(shown()).toBe(true)
})

it("keeps waiting when drawing one read starts another", async () => {
  markStartupShellReady()
  const link = holdStartupContent()
  const shown = wait()
  await settle()
  link()
  const history = holdStartupContent()
  await settle()
  expect(shown()).toBe(false)
  history()
  await settle()
  expect(shown()).toBe(true)
})

it("gives up waiting after the limit", async () => {
  holdStartupContent()
  const shown = wait()
  await jest.advanceTimersByTimeAsync(STARTUP_CONTENT_TIMEOUT_MS - 1)
  expect(shown()).toBe(false)
  await settle()
  expect(shown()).toBe(true)
  expect(jest.getTimerCount()).toBe(0)
})

it("does not wait off the chat route, where no chat shell comes", async () => {
  window.history.replaceState(null, "", "/settings")
  holdStartupContent()
  const shown = wait()
  await settle()
  expect(shown()).toBe(true)
})

it("leaves no timer behind once the screen is shown", async () => {
  markStartupShellReady()
  await Promise.all([whenStartupContentShown(), settle()])
  expect(jest.getTimerCount()).toBe(0)
})
