/**
 * @jest-environment jsdom
 */

import { act, renderHook } from "@testing-library/react"

const canRun = jest.fn()
const runProgramInstall = jest.fn()
jest.mock("@/hooks/plugins/run-program-install", () => ({
  canRunProgramInstall: () => canRun(),
  runProgramInstall: (...args: unknown[]) => runProgramInstall(...args),
}))
const findProgramInstall = jest.fn()
jest.mock("@/lib/plugin/cli-tools/binary-status", () => ({
  findProgramInstall: (...args: unknown[]) => findProgramInstall(...args),
}))

import { CHECK_INTERVAL_MS, CHECK_LIMIT_MS, useProgramInstall } from "./use-program-install"

/** A started command whose shell never says that it ended. */
const running = (sessionId: string) => ({ sessionId, ended: Promise.resolve(false) })
const jq = { name: "jq", packages: { homebrew: "jq" } }

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  canRun.mockReturnValue(true)
  runProgramInstall.mockResolvedValue(running("session-1"))
  findProgramInstall.mockImplementation(async ({ packages }) =>
    packages ? { manager: "homebrew", command: "brew install jq" } : null
  )
})
afterEach(() => jest.useRealTimers())

async function start(check = jest.fn().mockResolvedValue(undefined)) {
  const hook = renderHook(({ missing }) => useProgramInstall(missing, check), {
    initialProps: { missing: [jq, { name: "adb" }] },
  })
  await act(async () => {})
  return { hook, check }
}

describe("useProgramInstall", () => {
  it("offers a command only where one can be composed and run", async () => {
    const { hook } = await start()
    expect(hook.result.current.commands).toEqual({
      jq: { manager: "homebrew", command: "brew install jq" },
    })
    await act(() => hook.result.current.install("adb"))
    expect(runProgramInstall).not.toHaveBeenCalled()

    canRun.mockReturnValue(false)
    const elsewhere = await start()
    expect(elsewhere.hook.result.current.commands).toEqual({})
  })

  it("starts one install for two clicks, and checks until the program is there", async () => {
    const { hook, check } = await start()
    await act(async () => {
      void hook.result.current.install("jq")
      void hook.result.current.install("jq")
    })
    expect(runProgramInstall).toHaveBeenCalledTimes(1)
    expect(hook.result.current).toMatchObject({
      waiting: true,
      run: { program: "jq", command: "brew install jq", sessionId: "session-1" },
    })
    await act(async () => jest.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 2))
    expect(check).toHaveBeenCalledTimes(2)

    hook.rerender({ missing: [{ name: "adb" }] as never })
    expect(hook.result.current.waiting).toBe(false)
    await act(async () => jest.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 2))
    expect(check).toHaveBeenCalledTimes(2)
  })

  it("stops checking after a while, and allows another try", async () => {
    const { hook, check } = await start()
    await act(() => hook.result.current.install("jq"))
    await act(async () => jest.advanceTimersByTimeAsync(CHECK_LIMIT_MS))
    expect(hook.result.current.waiting).toBe(false)
    const checks = check.mock.calls.length
    await act(async () => jest.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 3))
    expect(check).toHaveBeenCalledTimes(checks)

    runProgramInstall.mockResolvedValue(running("session-2"))
    await act(() => hook.result.current.install("jq"))
    expect(hook.result.current).toMatchObject({ waiting: true, run: { sessionId: "session-2" } })
  })

  it("stops checking when the view closes", async () => {
    const { hook, check } = await start()
    await act(() => hook.result.current.install("jq"))
    hook.unmount()
    await jest.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 2)
    expect(check).not.toHaveBeenCalled()
  })

  it("frees the buttons as soon as a command ended without its program", async () => {
    let end!: (seen: boolean) => void
    runProgramInstall.mockResolvedValue({
      sessionId: "session-1",
      ended: new Promise((resolve) => (end = resolve)),
    })
    const { hook, check } = await start()
    await act(() => hook.result.current.install("jq"))
    expect(hook.result.current).toMatchObject({ waiting: true, notFound: false })
    await act(async () => end(true))
    // It looks once more first: the install may have worked.
    expect(check).toHaveBeenCalledTimes(1)
    expect(hook.result.current).toMatchObject({ waiting: false, notFound: true })

    runProgramInstall.mockResolvedValue(running("session-2"))
    await act(() => hook.result.current.install("jq"))
    expect(hook.result.current).toMatchObject({ waiting: true, notFound: false })
    hook.rerender({ missing: [] })
    expect(hook.result.current).toMatchObject({ waiting: false, notFound: false })
  })

  it("lets the user stop waiting when the shell reports nothing", async () => {
    const { hook } = await start()
    await act(() => hook.result.current.install("jq"))
    act(() => hook.result.current.stop())
    expect(hook.result.current).toMatchObject({ waiting: false, notFound: false })
  })

  it("takes the command from the caller, for a program no plugin declares", async () => {
    const find = jest.fn(async ({ name }: { name: string }) => ({ command: `get ${name}` }))
    const { result } = renderHook(() =>
      useProgramInstall([{ name: "Engine" }], jest.fn().mockResolvedValue(undefined), find)
    )
    await act(async () => {})
    expect(findProgramInstall).not.toHaveBeenCalled()
    await act(() => result.current.install("Engine"))
    expect(runProgramInstall).toHaveBeenCalledWith("Engine", "get Engine", CHECK_LIMIT_MS)
  })

  it("offers an install once a package manager is there, with the same programs missing", async () => {
    findProgramInstall.mockResolvedValue(null)
    const { hook, check } = await start()
    expect(hook.result.current.commands).toEqual({})
    findProgramInstall.mockResolvedValue({ manager: "homebrew", command: "brew install jq" })
    await act(() => hook.result.current.checkNow())
    expect(check).toHaveBeenCalledTimes(1)
    expect(hook.result.current.commands).toHaveProperty("jq")
  })
})
