/**
 * @jest-environment jsdom
 */

import type { Skill } from "@cognia/agent-config-types"

const rowsRef: { current: Skill[] | undefined } = { current: [] }
const listEnabledSkillsMock = jest.fn(async () => rowsRef.current ?? [])
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (fn: () => unknown) => {
    void fn()
    return rowsRef.current
  },
}))
jest.mock("@/lib/db/skills", () => ({
  ...jest.requireActual("@/lib/db/skills"),
  listEnabledSkills: () => listEnabledSkillsMock(),
}))

import { renderHook } from "@testing-library/react"
import { registerSkill, unregisterSkillsByPlugin } from "@/lib/plugin/registries/skill-registry"
import { useMentionableSkills } from "./use-mentionable-skills"

const mkSkill = (id: string, name: string, over: Partial<Skill> = {}): Skill =>
  ({ id, name, content: "x", createdAt: 0, updatedAt: 0, source: "custom", ...over }) as Skill

beforeEach(() => {
  rowsRef.current = []
  listEnabledSkillsMock.mockClear()
})

describe("useMentionableSkills", () => {
  it("projects enabled skills into mention targets", () => {
    rowsRef.current = [mkSkill("a", "Alpha", { description: "first" }), mkSkill("b", "Beta")]
    const { result } = renderHook(() => useMentionableSkills())
    expect(result.current).toEqual([
      { id: "a", name: "Alpha", description: "first" },
      { id: "b", name: "Beta", description: undefined },
    ])
  })

  it("offers a plugin's skills, except one no run here can use", () => {
    for (const [id, source] of [
      ["acme:review", { kind: "inline", markdown: "# body" }],
      ["acme:hosted", { kind: "anthropic-managed", containerSkillId: "skill_01" }],
    ] as const)
      registerSkill(id, { id, name: id, description: "d", source }, { pluginId: "acme" })
    try {
      const { result } = renderHook(() => useMentionableSkills())
      expect(result.current.map((s) => s.id)).toEqual(["acme:review"])
    } finally {
      unregisterSkillsByPlugin("acme")
    }
  })

  it("returns an empty list while the query is loading (undefined)", () => {
    rowsRef.current = undefined
    const { result } = renderHook(() => useMentionableSkills())
    expect(result.current).toEqual([])
  })

  it("does not query Dexie when disabled", () => {
    rowsRef.current = []
    renderHook(() => useMentionableSkills(false))
    // The querier's disabled branch returns Promise.resolve([]) — listEnabledSkills is
    // never invoked.
    expect(listEnabledSkillsMock).not.toHaveBeenCalled()
  })
})
