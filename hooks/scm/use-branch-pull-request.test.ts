import { act, renderHook } from "@testing-library/react"
import type { BranchPullRequestSession, BranchPullRequestView } from "@/lib/scm/branch-pull-request"
import {
  PULL_REQUEST_ACTIVE_POLL_MS,
  PULL_REQUEST_POLL_MS,
  useBranchPullRequest,
} from "./use-branch-pull-request"

const found = (over: Record<string, unknown> = {}) =>
  ({
    kind: "found",
    pullRequest: { id: "PR", state: "open", headSha: "s1", checks: [], queue: null, ...over },
  }) as unknown as BranchPullRequestView

const session = {
  read: jest.fn<Promise<BranchPullRequestView>, [string | null]>(),
  write: jest.fn(async () => undefined),
  open: jest.fn(),
  searchReviewers: jest.fn(async () => ["bob"]),
}
const create = jest.fn(() => session as unknown as BranchPullRequestSession)

const settle = (ms = 0) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)))

async function mount(props = { rootDir: "/a", branch: "feature" as string | null, headOid: "s1" }) {
  const hook = renderHook((next) => useBranchPullRequest(next, create), { initialProps: props })
  await settle()
  return hook
}

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  session.read.mockResolvedValue(found())
  session.write.mockResolvedValue(undefined)
})
afterEach(() => jest.useRealTimers())

it("reads the branch, again on a timer, and sooner while something moves", async () => {
  const { result } = await mount()
  expect(result.current.view).toEqual(found())
  expect(session.read).toHaveBeenCalledTimes(1)
  session.read.mockResolvedValue(found({ checks: [{ state: "running" }] }))
  await settle(PULL_REQUEST_POLL_MS)
  expect(session.read).toHaveBeenCalledTimes(2)
  session.read.mockResolvedValue(found({ queue: { entry: { state: "unmergeable" } } }))
  await settle(PULL_REQUEST_ACTIVE_POLL_MS)
  expect(session.read).toHaveBeenCalledTimes(3)
  // Nothing to wait for any more.
  await settle(PULL_REQUEST_ACTIVE_POLL_MS)
  expect(session.read).toHaveBeenCalledTimes(3)
})

it("leaves GitHub alone when nothing there can change the answer", async () => {
  session.read.mockResolvedValue({ kind: "no_credentials", repository: "acme/app" })
  await mount()
  await settle(PULL_REQUEST_POLL_MS * 3)
  expect(session.read).toHaveBeenCalledTimes(1)
})

it("looks again when a commit is made or another branch is checked out", async () => {
  const { result, rerender } = await mount()
  rerender({ rootDir: "/a", branch: "feature", headOid: "s2" })
  expect(result.current.view).toEqual(found())
  await settle()
  expect(session.read).toHaveBeenCalledTimes(2)
  session.read.mockReturnValue(new Promise(() => undefined))
  rerender({ rootDir: "/a", branch: "other", headOid: "s2" })
  // The pull request of the branch that was left is not this one's.
  expect(result.current.view).toBeNull()
  await settle()
  expect(session.read).toHaveBeenLastCalledWith("other")
})

it("ignores an answer about the branch that was left", async () => {
  let answer: (view: BranchPullRequestView) => void = () => undefined
  session.read.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
  const { result, rerender } = await mount()
  session.read.mockResolvedValue({ kind: "default_branch", repository: "acme/app", branch: "main" })
  rerender({ rootDir: "/a", branch: "main", headOid: "s1" })
  await settle()
  await act(async () => answer(found()))
  expect(result.current.view?.kind).toBe("default_branch")
})

it("keeps what it knew when a read fails, and says why", async () => {
  const { result } = await mount()
  session.read.mockRejectedValueOnce(new Error("offline"))
  await act(() => result.current.refresh())
  expect(result.current).toMatchObject({ error: "offline", loading: false, view: found() })
  await act(() => result.current.refresh())
  expect(result.current.error).toBeNull()
})

it("reads again after a write, whether it went through or not", async () => {
  const { result } = await mount()
  await act(async () => {
    await expect(result.current.write("ready", { kind: "ready" })).resolves.toBeNull()
  })
  expect(session.write).toHaveBeenCalledWith(expect.objectContaining({ id: "PR" }), {
    kind: "ready",
  })
  session.write.mockRejectedValueOnce(new Error("refused"))
  await act(async () => {
    await expect(result.current.write("ready", { kind: "ready" })).resolves.toBe("refused")
  })
  expect(session.read).toHaveBeenCalledTimes(3)
  expect(result.current.writing).toBeNull()
})

it("says what is being written meanwhile", async () => {
  const { result } = await mount()
  let finish: () => void = () => undefined
  session.write.mockReturnValueOnce(new Promise((resolve) => (finish = () => resolve(undefined))))
  act(() => void result.current.write("reply:T", { kind: "reply", threadId: "T", body: "x" }))
  expect(result.current.writing).toBe("reply:T")
  await act(async () => finish())
  await settle()
  expect(result.current.writing).toBeNull()
})

it("opens a pull request and looks for it, and searches only in an existing one", async () => {
  const { result } = await mount()
  const refused = { outcome: "refused", reason: "default_branch" }
  session.open.mockResolvedValue(refused)
  await act(async () => {
    await expect(result.current.open({} as never)).resolves.toBe(refused)
  })
  expect(session.read).toHaveBeenCalledTimes(2)
  await expect(result.current.searchReviewers("bo")).resolves.toEqual(["bob"])
  session.read.mockResolvedValue({ kind: "no_remote" })
  await act(() => result.current.refresh())
  await expect(result.current.searchReviewers("bo")).resolves.toEqual([])
})
