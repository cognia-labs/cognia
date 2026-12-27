/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"

jest.mock("@/hooks/chat/use-effective-cwd", () => ({
  useEffectiveCwd: (session: { workingDir?: string } | null | undefined) =>
    session === undefined ? null : (session?.workingDir ?? mockDefaultCwd),
}))
jest.mock("dexie-react-hooks", () => ({ useLiveQuery: () => mockSession }))
jest.mock("@/lib/browser/local-content-client", () => ({
  detectDevServers: jest.fn(),
  servedLocalFiles: () => mockServed,
  subscribeServedLocalFiles: () => () => undefined,
}))
jest.mock("@/lib/browser/launch-config", () => ({
  ...jest.requireActual("@/lib/browser/launch-config"),
  loadLaunchConfigs: jest.fn(),
  startLaunchConfiguration: jest.fn(),
}))

import { loadLaunchConfigs, startLaunchConfiguration } from "@/lib/browser/launch-config"
import { detectDevServers } from "@/lib/browser/local-content-client"

import { useLocalPreviews } from "./use-local-previews"

let mockSession: { id: string; workingDir?: string } | null | undefined
let mockDefaultCwd: string | null = null
const mockServed = [{ path: "/site", root: "r", url: "http://127.0.0.1:9/x/" }]

const web = {
  name: "web",
  runtimeExecutable: "pnpm",
  runtimeArgs: ["dev"],
  port: 3000,
  url: null,
  cwd: null,
  env: {},
}
const docs = { ...web, name: "docs", port: 3001 }
const admin = { ...web, name: "admin", port: 3001, url: "http://localhost:3001/admin" }
const worker = { ...web, name: "worker", port: null }

const server = (port: number) => ({
  url: `http://localhost:${port}/`,
  port,
  pid: null,
  process: null,
  title: null,
})

beforeEach(() => {
  jest.clearAllMocks()
  mockSession = { id: "s1", workingDir: "/repo" }
  mockDefaultCwd = null
  jest.mocked(detectDevServers).mockResolvedValue([server(5173), server(3001)])
  jest.mocked(loadLaunchConfigs).mockResolvedValue({
    path: "/repo/.claude/launch.json",
    configurations: [web, docs, admin, worker],
    invalid: 1,
  })
})

it("reads the task's launch file and the listeners together, as one list", async () => {
  const { result } = renderHook(() => useLocalPreviews("s1"))
  expect(result.current.loading).toBe(true)
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(loadLaunchConfigs).toHaveBeenCalledWith("/repo")
  expect(result.current.servers.map((entry) => entry.port)).toEqual([3001, 5173])
  // docs already answers on 3001, so its server is its row; admin opens a page
  // of its own there and stays.
  expect(result.current.configurations.map((entry) => entry.name)).toEqual([
    "web",
    "admin",
    "worker",
  ])
  expect(result.current.listening.has(3001)).toBe(true)
  expect(result.current.invalid).toBe(1)
  expect(result.current.hasProject).toBe(true)
  expect(result.current.served).toBe(mockServed)
})

it("waits for the task's row before deciding it has no directory", async () => {
  mockSession = undefined
  const view = renderHook(() => useLocalPreviews("s1"))
  await act(async () => undefined)
  expect(detectDevServers).not.toHaveBeenCalled()
  expect(view.result.current.loading).toBe(true)

  mockSession = { id: "s1", workingDir: "/repo" }
  view.rerender()
  await waitFor(() => expect(view.result.current.loading).toBe(false))
  expect(detectDevServers).toHaveBeenCalledTimes(1)
  expect(loadLaunchConfigs).toHaveBeenCalledWith("/repo")
})

it("offers no launch file outside a task, even with a default directory", async () => {
  mockSession = null
  mockDefaultCwd = "/home/me"
  const { result } = renderHook(() => useLocalPreviews(null))
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(loadLaunchConfigs).not.toHaveBeenCalled()
  expect(result.current.hasProject).toBe(false)
  expect(result.current.servers).toHaveLength(2)
})

it("reports each source's failure without losing the other", async () => {
  jest.mocked(detectDevServers).mockRejectedValue(new Error("lsof missing"))
  const first = renderHook(() => useLocalPreviews("s1"))
  await waitFor(() => expect(first.result.current.serversFailed).toBe(true))
  expect(first.result.current.configurations).toHaveLength(4)
  first.unmount()

  jest.mocked(detectDevServers).mockResolvedValue([server(5173)])
  jest.mocked(loadLaunchConfigs).mockRejectedValue(new Error("ValueExpected at offset 0"))
  const second = renderHook(() => useLocalPreviews("s1"))
  await waitFor(() => expect(second.result.current.launchError).toBe("ValueExpected at offset 0"))
  expect(second.result.current.servers).toHaveLength(1)
})

it("drops what an earlier directory's slower read answers", async () => {
  let answerOld: (file: null) => void = () => undefined
  jest
    .mocked(loadLaunchConfigs)
    .mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)))
    .mockResolvedValueOnce({ path: "/new/x", configurations: [web], invalid: 0 })
  const view = renderHook(() => useLocalPreviews("s1"))
  mockSession = { id: "s1", workingDir: "/new" }
  view.rerender()
  await waitFor(() => expect(view.result.current.configurations).toEqual([web]))
  await act(async () => answerOld(null))
  expect(view.result.current.configurations).toEqual([web])
})

describe("starting a configuration", () => {
  it("starts one at a time in the task's directory, then reads the listeners again", async () => {
    let finish: (outcome: { kind: "ready"; url: string }) => void = () => undefined
    jest
      .mocked(startLaunchConfiguration)
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    const { result } = renderHook(() => useLocalPreviews("s1"))
    await waitFor(() => expect(result.current.loading).toBe(false))

    let outcome: Promise<unknown> = Promise.resolve()
    act(() => {
      outcome = result.current.start(web)
    })
    expect(result.current.starting).toBe("web")
    expect(await result.current.start(docs)).toBeNull()
    expect(startLaunchConfiguration).toHaveBeenCalledTimes(1)
    expect(startLaunchConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({ config: web, root: "/repo", chatSessionId: "s1" })
    )

    await act(async () => {
      finish({ kind: "ready", url: "http://localhost:3000/" })
      expect(await outcome).toEqual({ kind: "ready", url: "http://localhost:3000/" })
    })
    expect(result.current.starting).toBeNull()
    await waitFor(() => expect(detectDevServers).toHaveBeenCalledTimes(2))
  })

  it("stops waiting for the port, and opens nothing, once the view is gone", async () => {
    let signal: AbortSignal | undefined
    let finish: (outcome: { kind: "timeout"; port: number }) => void = () => undefined
    jest.mocked(startLaunchConfiguration).mockImplementationOnce((input) => {
      signal = input.signal
      return new Promise((resolve) => (finish = resolve))
    })
    const { result, unmount } = renderHook(() => useLocalPreviews("s1"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    let outcome: Promise<unknown> = Promise.resolve()
    act(() => {
      outcome = result.current.start(web)
    })
    unmount()
    expect(signal?.aborted).toBe(true)
    finish({ kind: "timeout", port: 3000 })
    expect(await outcome).toBeNull()
  })
})
