import { CODING_STARTERS, GENERAL_STARTERS } from "@/components/chat/welcome/welcome-starters"
import en from "@/i18n/messages/en.json"
import zh from "@/i18n/messages/zh-CN.json"

import artifactUi from "./module.ui"

describe("artifacts UI manifest", () => {
  const [starter] = artifactUi.welcomeStarters

  it("offers one starter: a small tool that runs in the conversation, in any context", () => {
    expect(artifactUi.id).toBe("artifact")
    expect(artifactUi.welcomeStarters).toHaveLength(1)
    expect(starter).toEqual({
      id: "tool",
      icon: "Wrench",
      title: "artifacts.welcomeStarters.tool.title",
      prompt: "artifacts.welcomeStarters.tool.prompt",
      context: "any",
      // `lib/artifacts/agent-tools.ts` offers no artifact tool while it reads false.
      setting: "artifacts.agentAuthoring",
      order: 35,
    })
  })

  it("sits fourth on both rows, ahead of each set's last built-in starter", () => {
    for (const set of [CODING_STARTERS, GENERAL_STARTERS]) {
      expect(set[2].order).toBeLessThan(starter.order)
      expect(set[3].order).toBeGreaterThan(starter.order)
    }
  })

  it("has its title and prompt in both locales", () => {
    expect(en.artifacts.welcomeStarters.tool).toEqual({
      title: "Build a small tool",
      prompt: expect.stringContaining("Pomodoro"),
    })
    expect(zh.artifacts.welcomeStarters.tool).toEqual({
      title: "做个小工具",
      prompt: expect.stringContaining("番茄钟"),
    })
  })
})
