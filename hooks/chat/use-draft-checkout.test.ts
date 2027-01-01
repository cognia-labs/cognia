/** @jest-environment jsdom */

import { act, renderHook } from "@testing-library/react"

jest.mock("@/lib/db/projects", () => ({
  getAllProjects: jest.fn(async () => []),
  loadActiveProjectId: jest.fn(async () => null),
  putProject: jest.fn(async () => undefined),
  changeProject: jest.fn(async () => undefined),
  deleteProjectRow: jest.fn(async () => undefined),
  persistActiveProjectId: jest.fn(async () => undefined),
}))
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => ({ dispatchProjectSwitch: jest.fn() }),
}))
const mockGitBranches = jest.fn()
const mockGitCheckoutBranch = jest.fn()
jest.mock("@/lib/git/commands", () => ({
  gitBranches: (...a: unknown[]) => mockGitBranches(...a),
  gitCheckoutBranch: (...a: unknown[]) => mockGitCheckoutBranch(...a),
}))
// Which conversations count as running in a checkout is that hook's suite.
let mockPeers = 0
const mockPeerRoots: (string | undefined)[] = []
jest.mock("@/hooks/chat/use-local-checkout-peers", () => ({
  useLocalCheckoutPeers: (root: string | undefined) => {
    mockPeerRoots.push(root)
    return mockPeers
  },
}))

import { useDraftCheckout, type DraftCheckoutAsk } from "./use-draft-checkout"
import { useProjectStore } from "@/stores/project/project-store"
import type { NewChatExecutionSelection } from "@/components/chat/new-chat-execution-picker"

const LOCAL_DEV: NewChatExecutionSelection = {
  location: "local",
  base: { kind: "workingState" },
  checkoutBranch: "dev",
}

const branch = (name: string, isCurrent = false) => ({ name, isCurrent, isRemote: false })

function seed() {
  act(() => {
    useProjectStore.setState({
      projects: [
        {
          id: "p1",
          name: "A",
          roots: [
            { id: "r1", path: "/repo", isPrimary: true },
            { id: "r2", path: "/repo/api" },
          ],
        },
      ] as never,
      activeProjectId: "p1",
      loaded: true,
    })
  })
}

function setup(execution: NewChatExecutionSelection = LOCAL_DEV) {
  const { result } = renderHook(() => useDraftCheckout(execution))
  return result
}

const neverAsked: DraftCheckoutAsk = jest.fn(async () => {
  throw new Error("asked without a busy checkout")
})

beforeEach(() => {
  jest.clearAllMocks()
  mockPeers = 0
  mockPeerRoots.length = 0
  mockGitBranches.mockResolvedValue([branch("main", true), branch("dev")])
  mockGitCheckoutBranch.mockResolvedValue(undefined)
  seed()
})

describe("useDraftCheckout", () => {
  it("switches the checkout to the picked branch and drops the draft field", async () => {
    const prepare = setup().current
    const outcome = await prepare(LOCAL_DEV, neverAsked)
    expect(mockGitBranches).toHaveBeenCalledWith("/repo")
    expect(mockGitCheckoutBranch).toHaveBeenCalledWith("/repo", "dev")
    expect(outcome).toEqual({
      ok: true,
      execution: { location: "local", base: { kind: "workingState" } },
    })
  })

  it("uses the root the draft points at", async () => {
    const draft = { ...LOCAL_DEV, rootId: "r2" }
    const prepare = setup(draft).current
    await prepare(draft, neverAsked)
    expect(mockPeerRoots).toContain("/repo/api")
    expect(mockGitCheckoutBranch).toHaveBeenCalledWith("/repo/api", "dev")
  })

  it("does nothing without a pick", async () => {
    const draft: NewChatExecutionSelection = { location: "local", base: { kind: "workingState" } }
    const outcome = await setup(draft).current(draft, neverAsked)
    expect(outcome).toEqual({ ok: true, execution: draft })
    expect(mockGitBranches).not.toHaveBeenCalled()
    expect(mockGitCheckoutBranch).not.toHaveBeenCalled()
  })

  it("ignores a pick outside local mode, where nothing runs in the checkout", async () => {
    const draft: NewChatExecutionSelection = { ...LOCAL_DEV, location: "managedWorktree" }
    const outcome = await setup(draft).current(draft, neverAsked)
    expect(outcome).toEqual({
      ok: true,
      execution: { location: "managedWorktree", base: { kind: "workingState" } },
    })
    expect(mockGitCheckoutBranch).not.toHaveBeenCalled()
  })

  it("skips the switch when the checkout is already on that branch", async () => {
    mockGitBranches.mockResolvedValue([branch("main"), branch("dev", true)])
    mockPeers = 3
    const outcome = await setup().current(LOCAL_DEV, neverAsked)
    expect(outcome.ok).toBe(true)
    expect(neverAsked).not.toHaveBeenCalled()
    expect(mockGitCheckoutBranch).not.toHaveBeenCalled()
  })

  it("asks first when other conversations run in the checkout", async () => {
    mockPeers = 2
    const ask = jest.fn<ReturnType<DraftCheckoutAsk>, Parameters<DraftCheckoutAsk>>(
      async () => "switch"
    )
    const outcome = await setup().current(LOCAL_DEV, ask)
    expect(ask).toHaveBeenCalledWith({ branch: "dev", current: "main", peers: 2 })
    expect(mockGitCheckoutBranch).toHaveBeenCalledWith("/repo", "dev")
    expect(outcome.ok).toBe(true)
  })

  it("starts in a new worktree from the picked branch instead, leaving the checkout alone", async () => {
    mockPeers = 1
    const outcome = await setup().current(LOCAL_DEV, async () => "worktree")
    expect(mockGitCheckoutBranch).not.toHaveBeenCalled()
    expect(outcome).toEqual({
      ok: true,
      execution: { location: "managedWorktree", base: { kind: "gitRef", gitRef: "dev" } },
    })
  })

  it("cancels the send when the question is dismissed", async () => {
    mockPeers = 1
    const outcome = await setup().current(LOCAL_DEV, async () => null)
    expect(outcome).toEqual({ ok: false, reason: "cancelled" })
    expect(mockGitCheckoutBranch).not.toHaveBeenCalled()
  })

  it("refuses the send when the checkout cannot switch", async () => {
    mockGitCheckoutBranch.mockRejectedValue(new Error("local changes would be overwritten"))
    const outcome = await setup().current(LOCAL_DEV, neverAsked)
    expect(outcome).toEqual({
      ok: false,
      reason: "failed",
      branch: "dev",
      message: "local changes would be overwritten",
    })
  })

  it("refuses the send when the checkout's branch cannot be read", async () => {
    mockGitBranches.mockRejectedValue(new Error("not a git repository"))
    const outcome = await setup().current(LOCAL_DEV, neverAsked)
    expect(outcome).toEqual({
      ok: false,
      reason: "failed",
      branch: "dev",
      message: "not a git repository",
    })
    expect(mockGitCheckoutBranch).not.toHaveBeenCalled()
  })

  it("keeps one identity across renders", () => {
    const { result, rerender } = renderHook(() => useDraftCheckout(LOCAL_DEV))
    const first = result.current
    rerender()
    expect(result.current).toBe(first)
  })
})
