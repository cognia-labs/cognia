import React from "react"
import { act, render, waitFor } from "@testing-library/react"
import { __fireInput, __resetInk } from "ink"
import {
  resolveSkillSource,
  reviewSkill,
  searchSkills,
  SkillMarketError,
} from "../../skill/marketplace"
import { existingSkill, installReviewedSkill } from "../../skill/marketplace-install"
import { enableInstalledSkill, importInstalledSkill } from "../../skill/installed-skill"
import { SkillMarketplace } from "./SkillMarketplace"

jest.mock("../../skill/marketplace", () => ({
  ...jest.requireActual("../../skill/marketplace"),
  reviewSkill: jest.fn(),
  searchSkills: jest.fn(),
}))
jest.mock("../../skill/marketplace-install", () => ({
  existingSkill: jest.fn(),
  installReviewedSkill: jest.fn(),
}))
jest.mock("../../skill/installed-skill", () => ({
  enableInstalledSkill: jest.fn(),
  importInstalledSkill: jest.fn(),
}))

const ref = "owner/repo/demo"
const item = resolveSkillSource(ref)
const incoming = { dir: "/tmp/cognia/skills/demo", hash: "reviewed" }
const preview = {
  item,
  slug: "demo",
  hash: incoming.hash,
  warnings: [],
  risk: "high" as const,
  files: [
    { path: "SKILL.md", contents: "Use this skill.\u001b[31m" },
    { path: "notes.txt", contents: "hello" },
  ],
}
const ready = { status: "ready" as const, dir: incoming.dir, id: "id", enabled: false }
function key(key: string, input = "") {
  act(() => __fireInput(input, { [key]: true }))
}
function mount(props: Partial<React.ComponentProps<typeof SkillMarketplace>> = {}) {
  const onCancel = jest.fn()
  const onChanged = jest.fn()
  const view = render(
    <SkillMarketplace
      home="/tmp/cognia"
      cwd="/tmp"
      width={115}
      maxRows={25}
      onCancel={onCancel}
      onChanged={onChanged}
      {...props}
    />
  )
  const text = () => view.container.textContent
  return {
    ...view,
    text,
    onCancel,
    onChanged,
    shows: (value: string) => waitFor(() => expect(text()).toContain(value)),
  }
}
beforeEach(() => {
  __resetInk()
  jest.resetAllMocks()
  jest.mocked(reviewSkill).mockResolvedValue(preview)
  jest.mocked(searchSkills).mockResolvedValue([item])
  jest.mocked(existingSkill).mockResolvedValueOnce(null).mockResolvedValue(incoming)
  jest.mocked(installReviewedSkill).mockResolvedValue(incoming.dir)
  jest.mocked(importInstalledSkill).mockResolvedValue(ready)
  jest.mocked(enableInstalledSkill).mockResolvedValue({ ...ready, enabled: true })
})
it("browses bundled skills offline and restores the filtered online list on cancellation", async () => {
  const { text, shows } = mount()
  expect(text()).toContain("Bundled registry")
  expect(searchSkills).not.toHaveBeenCalled()
  key("tab")
  key("typed", "d")
  expect(text()).toContain("at least two")
  key("typed", "e")
  await shows(ref)
  key("return")
  await shows("Review installation")
  key("escape")
  expect(text()).toContain(ref)
  expect(installReviewedSkill).not.toHaveBeenCalled()
})
it("rejects an invalid install reference before requesting a preview", async () => {
  const { shows } = mount({ installRef: "https://other.invalid/owner/repo/demo" })
  await shows("Use owner/repo/slug")
  expect(reviewSkill).not.toHaveBeenCalled()
})
it("requires separate review and enablement, with no default opt-in", async () => {
  const { text, shows, onChanged } = mount({ installRef: ref })
  await shows("Use this skill.")
  expect(text()).not.toContain("\u001b")
  expect(text()).toContain("High risk")
  expect(text()).toContain("notes.txt")
  expect(text()).toContain("unverified")
  expect(installReviewedSkill).not.toHaveBeenCalled()
  key("return")
  await shows("Enable demo")
  expect(installReviewedSkill).toHaveBeenCalledWith("/tmp/cognia", preview, null, expect.anything())
  expect(onChanged).toHaveBeenCalledWith()
  expect(enableInstalledSkill).not.toHaveBeenCalled()
  key("return")
  await shows("Enabled demo")
  expect(onChanged).toHaveBeenCalledWith("id")
  expect(reviewSkill).toHaveBeenCalledTimes(1)
})
it("routes replacement through a separate approval and rejects cancellation without writing", async () => {
  jest
    .mocked(existingSkill)
    .mockReset()
    .mockResolvedValue({ ...incoming, hash: "old-digest" })
  const { shows, text, onCancel } = mount({ installRef: ref })
  await shows("Review installation")
  key("return")
  await shows("Replace the existing")
  expect(text()).toContain("old-digest")
  expect(text()).toContain("reviewed")
  key("escape")
  expect(onCancel).toHaveBeenCalled()
  expect(installReviewedSkill).not.toHaveBeenCalled()
})
it("retries a failed import in place without rewriting or enabling the skill", async () => {
  jest.mocked(importInstalledSkill).mockRejectedValueOnce(new Error("io"))
  const { shows } = mount({ installRef: ref })
  await shows("Review installation")
  key("return")
  await shows("Import failed")
  key("return")
  await shows("Enable demo")
  key("escape")
  expect(importInstalledSkill).toHaveBeenCalledTimes(2)
  expect(installReviewedSkill).toHaveBeenCalledTimes(1)
  expect(enableInstalledSkill).not.toHaveBeenCalled()
})
it("checks that the approved files still match before enabling", async () => {
  const { shows } = mount({ installRef: ref })
  await shows("Review installation")
  key("return")
  await shows("Enable demo")
  jest.mocked(existingSkill).mockResolvedValue({ ...incoming, hash: "changed" })
  key("return")
  await shows("Review it again")
  expect(enableInstalledSkill).not.toHaveBeenCalled()
})
it("enables the reviewed path even if discovery reports a different alias", async () => {
  jest.mocked(importInstalledSkill).mockResolvedValue({ ...ready, dir: "/alias/demo" })
  const { shows } = mount({ installRef: ref })
  await shows("Review installation")
  key("return")
  await shows("Enable demo")
  key("return")
  await shows("Enabled demo")
  expect(enableInstalledSkill).toHaveBeenCalledWith(
    expect.anything(),
    "demo",
    incoming.dir,
    ready.id,
    expect.anything()
  )
})
it("distinguishes throttling, supports retry and cancels the stale request", async () => {
  jest.mocked(searchSkills).mockRejectedValueOnce(new SkillMarketError("limited"))
  const { shows, unmount } = mount({ query: "demo" })
  await shows("Too many requests")
  key("return")
  await shows(ref)
  expect(jest.mocked(searchSkills).mock.calls[0][1]?.aborted).toBe(true)
  unmount()
  expect(jest.mocked(searchSkills).mock.calls[1][1]?.aborted).toBe(true)
})
