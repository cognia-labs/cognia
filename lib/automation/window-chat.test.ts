import type { Character, ChatSession } from "@cognia/agent-config-types"
import { canUseBackgroundWindowChat } from "./window-chat"

const chat = { id: "s", kind: "direct" } as ChatSession
const agent = { enableComputerUse: true } as Character
test("permits only an enabled local direct conversation, respecting the sandbox ladder", () => {
  expect(canUseBackgroundWindowChat(chat, agent)).toBe(true)
  expect(canUseBackgroundWindowChat(chat, null)).toBe(false)
  expect(canUseBackgroundWindowChat(chat, { ...agent, enableComputerUse: false })).toBe(false)
  for (const change of [
    { kind: "team" },
    { platformBinding: {} },
    { imAuthorityBinding: {} },
    { managedAcceptance: {} },
    { sandboxEnabled: true },
    { computerUseTarget: { connectionId: "x" } },
    { surfaceBinding: { kind: "session" } },
  ])
    expect(canUseBackgroundWindowChat({ ...chat, ...change } as ChatSession, agent)).toBe(false)
  expect(canUseBackgroundWindowChat({ ...chat, sandboxTier: "cua-desktop" }, agent)).toBe(false)
  expect(canUseBackgroundWindowChat(chat, { ...agent, sandboxTier: "cua-desktop" })).toBe(false)
  expect(canUseBackgroundWindowChat(chat, agent, { sandboxDefaultEnabled: true })).toBe(false)
})
