/**
 * @jest-environment jsdom
 */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { SkillCard } from "./skill-card"
import type { Skill } from "@cognia/agent-config-types"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("@/lib/db/skills", () => ({
  setSkillStatus: jest.fn().mockResolvedValue(undefined),
}))

jest.mock("@/components/skills/skill-resource-manager", () => ({
  SkillResourceManager: () => null,
}))
jest.mock("@/components/skills/skill-validation-section", () => ({
  SkillValidationSection: () => null,
}))
jest.mock("@/components/skills/skill-detail", () => ({
  SkillUpdateBanner: () => null,
}))

import { setSkillStatus } from "@/lib/db/skills"

const setSkillStatusMock = setSkillStatus as jest.Mock

const mkSkill = (p: Partial<Skill> = {}): Skill =>
  ({
    id: "s1",
    name: "Summarize",
    description: "condense text",
    content: "body",
    status: "enabled",
    createdAt: 0,
    updatedAt: 0,
    ...p,
  }) as unknown as Skill

describe("SkillCard", () => {
  beforeEach(() => setSkillStatusMock.mockClear())

  it("renders the name, description and enabled state", () => {
    render(<SkillCard skill={mkSkill()} />)
    expect(screen.getByText("Summarize")).toBeInTheDocument()
    expect(screen.getByText("condense text")).toBeInTheDocument()
    expect(screen.getByTestId("skill-card-s1")).toHaveAttribute("data-enabled", "true")
    // `Button` is `whitespace-nowrap`, which cut the text to one line.
    expect(screen.getByTestId("skill-card-s1")).toHaveClass("whitespace-normal")
  })

  it("marks disabled skills via data-enabled", () => {
    render(<SkillCard skill={mkSkill({ status: "disabled" })} />)
    expect(screen.getByTestId("skill-card-s1")).toHaveAttribute("data-enabled", "false")
  })

  it("shows the built-in badge only for built-in skills", () => {
    render(<SkillCard skill={mkSkill({ isBuiltIn: true })} />)
    expect(screen.getByText("builtInBadge")).toBeInTheDocument()
  })

  it("opens the skill sheet when the card body is clicked", async () => {
    const user = userEvent.setup()
    render(<SkillCard skill={mkSkill()} />)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    await user.click(screen.getByTestId("skill-card-s1"))
    expect(screen.getByRole("dialog", { name: "Summarize" })).toBeInTheDocument()
  })

  it("routes the switch to onToggle when provided (not setSkillStatus)", async () => {
    const onToggle = jest.fn()
    const user = userEvent.setup()
    const skill = mkSkill()
    render(<SkillCard skill={skill} onToggle={onToggle} />)
    await user.click(screen.getByRole("switch"))
    expect(onToggle).toHaveBeenCalledWith(skill)
    expect(setSkillStatusMock).not.toHaveBeenCalled()
  })

  it("keeps the sheet action and switch separate when navigating by keyboard", async () => {
    const onToggle = jest.fn()
    const user = userEvent.setup()
    const skill = mkSkill()
    render(<SkillCard skill={skill} onToggle={onToggle} />)
    const open = screen.getByRole("button", { name: "openSheet" })
    const toggle = screen.getByRole("switch", { name: "toggleEnabled" })
    expect(open).not.toContainElement(toggle)
    expect(toggle).toHaveAccessibleDescription(skill.name)
    await user.tab()
    expect(open).toHaveFocus()
    await user.tab()
    expect(toggle).toHaveFocus()
    await user.keyboard(" ")
    expect(onToggle).toHaveBeenCalledWith(skill)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    await user.tab({ shift: true })
    expect(open).toHaveFocus()
    await user.keyboard("{Enter}")
    expect(screen.getByRole("dialog", { name: "Summarize" })).toBeInTheDocument()
    expect(onToggle).toHaveBeenCalledTimes(1)
    await user.keyboard("{Escape}")
    await waitFor(() => expect(open).toHaveFocus())
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("falls back to setSkillStatus when no onToggle is supplied", async () => {
    const user = userEvent.setup()
    render(<SkillCard skill={mkSkill({ status: "enabled" })} />)
    await user.click(screen.getByRole("switch"))
    expect(setSkillStatusMock).toHaveBeenCalledWith("s1", "disabled")
  })
})
