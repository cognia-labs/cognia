const uiAvailable = jest.fn()
jest.mock("@/lib/git/commands", () => ({ isSourceControlUiAvailable: () => uiAvailable() }))

import { act, renderHook } from "@testing-library/react"

import { useGitStore } from "@/stores/git/git-store"
import { useWorkspaceBranchVisible } from "./use-workspace-branch-visible"

const STATUS = {
  branch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  staged: [],
  changes: [],
  merge: [],
  isRebasing: false,
  isMerging: false,
} as never

beforeEach(() => {
  uiAvailable.mockReturnValue(true)
  act(() => useGitStore.setState({ rootDir: null, status: null }))
})

test("needs a bound repository that has been read", () => {
  const { result } = renderHook(() => useWorkspaceBranchVisible())
  expect(result.current).toBe(false)
  act(() => useGitStore.setState({ rootDir: "/repo" }))
  expect(result.current).toBe(false)
  act(() => useGitStore.setState({ status: STATUS }))
  expect(result.current).toBe(true)
})

test("is false where Source Control does not run", () => {
  uiAvailable.mockReturnValue(false)
  act(() => useGitStore.setState({ rootDir: "/repo", status: STATUS }))
  expect(renderHook(() => useWorkspaceBranchVisible()).result.current).toBe(false)
})
