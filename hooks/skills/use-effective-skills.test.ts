/**
 * @jest-environment jsdom
 */

import type { Skill } from "@cognia/agent-config-types"

// useLiveQuery is mocked to INVOKE its querier (so the ids-gating ternary runs)
// then return whatever rows the test stages — `undefined` simulates the initial
// loading frame. The pure resolver (resolveEffectiveSkills) stays real so
// precedence is exercised.
const rowsRef: { current: Skill[] | undefined } = { current: [] }
/** What the previous answer was for, while the next one is being read. */
const staleKeyRef: { current: string | undefined } = { current: undefined }
const listSkillsByIdsMock = jest.fn(async () => rowsRef.current ?? [])
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (fn: () => unknown, [idsKey]: unknown[]) => {
    void fn()
    return rowsRef.current && { idsKey: staleKeyRef.current ?? idsKey, rows: rowsRef.current }
  },
}))
jest.mock("@/lib/db/skills", () => ({
  ...jest.requireActual("@/lib/db/skills"),
  listSkillsByIds: (...a: unknown[]) => listSkillsByIdsMock(...(a as [])),
}))

import { renderHook } from "@testing-library/react"
import { useEffectiveSkills } from "./use-effective-skills"

const mkSkill = (id: string, name = id): Skill =>
  ({ id, name, content: "x", createdAt: 0, updatedAt: 0, source: "custom" }) as Skill

beforeEach(() => {
  rowsRef.current = []
  staleKeyRef.current = undefined
  listSkillsByIdsMock.mockClear()
})

describe("useEffectiveSkills", () => {
  it("hydrates + tags character and ephemeral entries", () => {
    rowsRef.current = [mkSkill("a", "Alpha"), mkSkill("c", "Cee")]
    const { result } = renderHook(() =>
      useEffectiveSkills({ characterSkillIds: ["a"], ephemeralSkillIds: ["c"] })
    )
    expect(result.current.items.map((i) => [i.id, i.source])).toEqual([
      ["a", "character"],
      ["c", "ephemeral"],
    ])
    expect(result.current.activeCount).toBe(2)
    expect(result.current.totalCount).toBe(2)
  })

  it("marks disabled ids inert and excludes them from activeCount", () => {
    rowsRef.current = [mkSkill("a"), mkSkill("c")]
    const { result } = renderHook(() =>
      useEffectiveSkills({
        characterSkillIds: ["a"],
        ephemeralSkillIds: ["c"],
        disabledIds: ["c"],
      })
    )
    expect(result.current.items.find((i) => i.id === "c")?.inert).toBe(true)
    expect(result.current.activeCount).toBe(1)
    expect(result.current.totalCount).toBe(2)
  })

  it("keeps an attachment that no longer exists, and drops the character's own", () => {
    rowsRef.current = [mkSkill("a")] // "gone" and "gone too" have no row
    const { result } = renderHook(() =>
      useEffectiveSkills({ characterSkillIds: ["gone too"], ephemeralSkillIds: ["a", "gone"] })
    )
    expect(result.current.items.map((i) => [i.id, i.unavailable])).toEqual([
      ["a", undefined],
      ["gone", "not_found"],
    ])
    expect(result.current.activeCount).toBe(1)
  })

  it("does not call a new pick missing while its row is still being read", () => {
    rowsRef.current = [mkSkill("a")]
    staleKeyRef.current = "a"
    const { result } = renderHook(() => useEffectiveSkills({ ephemeralSkillIds: ["a", "new"] }))
    expect(result.current.items.map((i) => i.id)).toEqual(["a"])
  })

  it("queries Dexie only when there are ids to resolve", () => {
    renderHook(() => useEffectiveSkills({ ephemeralSkillIds: ["a"] }))
    expect(listSkillsByIdsMock).toHaveBeenCalledWith(["a"])
    listSkillsByIdsMock.mockClear()
    renderHook(() => useEffectiveSkills({}))
    expect(listSkillsByIdsMock).not.toHaveBeenCalled()
  })

  it("yields an empty view on the initial loading frame (rows undefined)", () => {
    rowsRef.current = undefined
    const { result } = renderHook(() => useEffectiveSkills({ characterSkillIds: ["a"] }))
    expect(result.current.items).toEqual([])
    expect(result.current.activeCount).toBe(0)
  })
})

describe("useEffectiveSkills with plugin skills", () => {
  const { registerSkill, unregisterSkillsByPlugin } = jest.requireActual<
    typeof import("@/lib/plugin/registries/skill-registry")
  >("@/lib/plugin/registries/skill-registry")

  afterEach(() => {
    unregisterSkillsByPlugin("acme")
  })

  it("hydrates a picked plugin skill from the registry so its chip renders", () => {
    registerSkill(
      "acme:review",
      {
        id: "acme:review",
        name: "Code review",
        description: "Reviews a diff",
        source: { kind: "inline", markdown: "# review" },
      },
      { pluginId: "acme" }
    )
    rowsRef.current = [mkSkill("a", "Alpha")]
    const { result } = renderHook(() =>
      useEffectiveSkills({ ephemeralSkillIds: ["a", "acme:review"] })
    )
    expect(result.current.items.map((i) => [i.skill.id, i.skill.name, i.origin])).toEqual([
      ["a", "Alpha", "chat"],
      ["acme:review", "Code review", "plugin"],
    ])
  })

  it("marks a picked skill that Anthropic hosts", () => {
    registerSkill(
      "acme:hosted",
      {
        id: "acme:hosted",
        name: "Hosted",
        description: "d",
        source: { kind: "anthropic-managed", containerSkillId: "skill_01" },
      },
      { pluginId: "acme" }
    )
    const { result } = renderHook(() => useEffectiveSkills({ ephemeralSkillIds: ["acme:hosted"] }))
    expect(result.current.items).toMatchObject([{ origin: "plugin", unavailable: "managed" }])
    expect(result.current.activeCount).toBe(0)
  })
})
