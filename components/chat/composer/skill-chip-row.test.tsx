/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

const skillsRef: { current: import("@cognia/agent-config-types").Skill[] } = { current: [] }
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (_read: unknown, [idsKey]: unknown[]) => ({ idsKey, rows: skillsRef.current }),
}))
jest.mock("@/lib/db/skills", () => ({
  ...jest.requireActual("@/lib/db/skills"),
  listSkillsByIds: async () => skillsRef.current,
}))

import { fireEvent, render, screen } from "@testing-library/react"
import { registerSkill, unregisterSkillsByPlugin } from "@/lib/plugin/registries/skill-registry"
import { SkillChipRow } from "./skill-chip-row"

beforeEach(() => {
  skillsRef.current = []
})

describe("SkillChipRow", () => {
  it("renders nothing when ids is empty", () => {
    const { container } = render(<SkillChipRow ids={[]} onRemove={jest.fn()} />)
    expect(container.firstChild).toBeNull()
  })

  it("renders a chip per skill", () => {
    skillsRef.current = [
      {
        id: "s1",
        name: "Alpha",
        content: "x",
        createdAt: 0,
        updatedAt: 0,
        source: "custom",
      } as import("@cognia/agent-config-types").Skill,
    ]
    render(<SkillChipRow ids={["s1"]} onRemove={jest.fn()} />)
    expect(screen.getByText("Alpha")).toBeInTheDocument()
  })

  it("calls onRemove on × click", () => {
    skillsRef.current = [
      {
        id: "s1",
        name: "Alpha",
        content: "x",
        createdAt: 0,
        updatedAt: 0,
        source: "custom",
      } as import("@cognia/agent-config-types").Skill,
    ]
    const onRemove = jest.fn()
    render(<SkillChipRow ids={["s1"]} onRemove={onRemove} />)
    fireEvent.click(screen.getByRole("button", { name: /removeChip.*Alpha/ }))
    expect(onRemove).toHaveBeenCalledWith("s1")
  })

  it("renders a disabled-for-session chip inert with a tooltip", () => {
    skillsRef.current = [
      {
        id: "s1",
        name: "Alpha",
        content: "x",
        createdAt: 0,
        updatedAt: 0,
        source: "custom",
      } as import("@cognia/agent-config-types").Skill,
    ]
    render(<SkillChipRow ids={["s1"]} onRemove={jest.fn()} disabledIds={["s1"]} />)
    const inertChip = screen.getByTitle(/inertChip/)
    expect(inertChip).toHaveClass("line-through")
    expect(screen.getByText("Alpha")).toBeInTheDocument()
  })

  it("keeps a chip to remove for a skill that is gone, and says the send is held up", () => {
    const onRemove = jest.fn()
    render(<SkillChipRow ids={["skill_gone"]} onRemove={onRemove} />)
    expect(screen.getByTitle("missingChip")).toHaveTextContent("missingSkill")
    expect(screen.queryByText("skill_gone")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /removeChip/ }))
    expect(onRemove).toHaveBeenCalledWith("skill_gone")
  })

  it("says why a skill Anthropic hosts holds up the send, unless it is switched off", () => {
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
    try {
      const { rerender } = render(<SkillChipRow ids={["acme:hosted"]} onRemove={jest.fn()} />)
      expect(screen.getByTitle('managedChip:{"name":"Hosted"}')).toBeInTheDocument()
      rerender(
        <SkillChipRow ids={["acme:hosted"]} disabledIds={["acme:hosted"]} onRemove={jest.fn()} />
      )
      expect(screen.queryByTitle(/managedChip/)).not.toBeInTheDocument()
      expect(screen.getByTitle(/inertChip/)).toBeInTheDocument()
    } finally {
      unregisterSkillsByPlugin("acme")
    }
  })
})
