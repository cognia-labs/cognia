/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react"

const listSkillsMock = jest.fn()
const checkUpdatesMock = jest.fn()
const itemFromSkillMock = jest.fn()
const installMock = jest.fn()

jest.mock("@/lib/db/skills", () => ({
  listSkills: () => listSkillsMock(),
}))
jest.mock("@/lib/skills/skillssh-updates", () => ({
  checkSkillsShUpdates: (skills: unknown) => checkUpdatesMock(skills),
  marketplaceItemFromSkill: (skill: unknown) => itemFromSkillMock(skill),
}))
jest.mock("@/lib/skills/marketplace-install", () => ({
  installMarketplaceItem: (item: unknown, opts?: unknown) => installMock(item, opts),
}))

import type { Skill } from "@cognia/agent-config-types"
import { useSkillsStore } from "@/stores/skills/skills-store"
import { useSkillUpdate } from "./use-skill-update"

const SKILL = { id: "s1", name: "find-skills", content: "x" } as Skill

beforeEach(() => {
  listSkillsMock.mockReset().mockResolvedValue([SKILL])
  checkUpdatesMock.mockReset().mockResolvedValue([])
  itemFromSkillMock.mockReset().mockReturnValue({ id: "skillssh:o/r/s" })
  installMock.mockReset().mockResolvedValue({ skill: SKILL, created: false })
  useSkillsStore.setState({ updateAvailable: {}, updateRemoteHashes: {} })
})

describe("useSkillUpdate", () => {
  it("checkAll records statuses and returns the update count", async () => {
    checkUpdatesMock.mockResolvedValue([
      { skillId: "s1", canonicalId: "skillssh:o/r/a", hasUpdate: true, remoteHash: "h2" },
      { skillId: "s2", canonicalId: "skillssh:o/r/b", hasUpdate: false },
    ])
    const { result } = renderHook(() => useSkillUpdate())
    let count = 0
    await act(async () => {
      count = await result.current.checkAll()
    })
    expect(count).toBe(1)
    expect(result.current.hasUpdate("s1")).toBe(true)
    expect(result.current.hasUpdate("s2")).toBe(false)
    expect(result.current.statuses.s1.remoteHash).toBe("h2")
  })

  it("checking flag toggles around checkAll", async () => {
    let release: () => void = () => undefined
    checkUpdatesMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve([])
        })
    )
    const { result } = renderHook(() => useSkillUpdate())
    let p!: Promise<number>
    act(() => {
      p = result.current.checkAll()
    })
    await waitFor(() => expect(result.current.checking).toBe(true))
    await act(async () => {
      release()
      await p
    })
    expect(result.current.checking).toBe(false)
  })

  it("updateOne re-installs and clears the skill's update flag", async () => {
    checkUpdatesMock.mockResolvedValue([
      { skillId: "s1", canonicalId: "skillssh:o/r/s", hasUpdate: true, remoteHash: "h2" },
    ])
    const { result } = renderHook(() => useSkillUpdate())
    await act(async () => {
      await result.current.checkAll()
    })
    await act(async () => {
      await result.current.updateOne(SKILL)
    })
    expect(installMock).toHaveBeenCalledWith(
      { id: "skillssh:o/r/s" },
      expect.objectContaining({
        expectedHash: "h2",
        updateOnlySkillId: "s1",
        preserveExistingStatus: true,
      })
    )
    expect(result.current.hasUpdate("s1")).toBe(false)
    expect(result.current.statuses.s1.currentHash).toBe("h2")
  })

  it("updateOne throws on non-marketplace skills", async () => {
    itemFromSkillMock.mockReturnValue(null)
    const { result } = renderHook(() => useSkillUpdate())
    await expect(result.current.updateOne(SKILL)).rejects.toThrow(/not installed from skills\.sh/)
    expect(installMock).not.toHaveBeenCalled()
  })

  it("updatingId tracks the in-flight update", async () => {
    useSkillsStore.setState({ updateAvailable: { s1: true }, updateRemoteHashes: { s1: "h2" } })
    let release: () => void = () => undefined
    installMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(undefined)
        })
    )
    const { result } = renderHook(() => useSkillUpdate())
    let p!: Promise<void>
    act(() => {
      p = result.current.updateOne(SKILL)
    })
    await waitFor(() => expect(result.current.updatingId).toBe("s1"))
    await act(async () => {
      release()
      await p
    })
    expect(result.current.updatingId).toBeNull()
  })

  it("refuses to install without a reviewed hash from checkAll and keeps the update badge on drift (HU-20)", async () => {
    const { result } = renderHook(() => useSkillUpdate())
    await expect(result.current.updateOne(SKILL)).rejects.toMatchObject({
      code: "skill_check_required",
    })
    expect(installMock).not.toHaveBeenCalled()

    // Check in one hook instance, update from a separate instance (detail pane)
    checkUpdatesMock.mockResolvedValue([
      { skillId: "s1", canonicalId: "skillssh:o/r/s", hasUpdate: true, remoteHash: "hash-v3" },
    ])
    await act(async () => {
      await result.current.checkAll()
    })
    installMock.mockRejectedValueOnce(
      Object.assign(new Error("changed"), { code: "skill_content_changed" })
    )
    const detailHook = renderHook(() => useSkillUpdate())
    let driftErr: unknown
    await act(async () => {
      try {
        await detailHook.result.current.updateOne(SKILL)
      } catch (err) {
        driftErr = err
      }
    })
    expect(driftErr).toMatchObject({ code: "skill_content_changed" })
    expect(installMock).toHaveBeenCalledWith(
      { id: "skillssh:o/r/s" },
      expect.objectContaining({ expectedHash: "hash-v3" })
    )
    // Badge remains visible so the user knows to re-check.
    expect(useSkillsStore.getState().updateAvailable.s1).toBe(true)
  })
})
