/** @jest-environment jsdom */
import { useState } from "react"
import { act, renderHook } from "@testing-library/react"

import type { ChatSession } from "@cognia/agent-config-types"
import type { LimitsMeter } from "@cognia/plugin-contract/types/subscription/index"

let mockRuntime: { kind: string; agentId?: string } = { kind: "builtin" }
jest.mock("@/stores/agent/agent-runtime-store", () => ({
  useRuntimeRefForSession: () => mockRuntime,
}))

let mockPersonAgents: object | null = null
jest.mock("@/hooks/chat/use-person-agents", () => ({
  usePersonAgents: () => ({ agents: mockPersonAgents }),
}))

let mockCharacterId: string | undefined
let mockCharacter: { model?: string; providerId?: string; accountIdOverride?: string } | undefined
let mockDraftModel: { model?: string; providerOverride?: string } | null = null
jest.mock("@/stores/chat/new-chat-draft-store", () => ({
  useComposerCharacterId: (session: { characterId?: string } | null) =>
    session ? session.characterId : mockCharacterId,
  useNewChatDraftModelFields: () => mockDraftModel,
}))
jest.mock("@/lib/data-hooks/context", () => ({
  useCharacter: () => mockCharacter,
}))

const accountHook = jest.fn()
jest.mock("@/lib/subscription/core/hooks", () => ({
  useEffectiveSubscriptionAccount: (input: unknown) => accountHook(input),
}))

const limitsHook = jest.fn()
jest.mock("@/lib/subscription/limits/hooks", () => ({
  useProviderLimits: (provider: string, accountId: string) => limitsHook(provider, accountId),
}))

import { useWelcomeQuotaNotice, type WelcomeQuotaNoticeInput } from "./use-welcome-quota-notice"

const HOUR = 60 * 60_000

function exceeded(resetAt: number | null): LimitsMeter {
  return { id: "five_hour", kind: "window", usedPct: 101, status: "exceeded", resetAt }
}

function reading(meters: LimitsMeter[], ageMs = 60_000, error?: string) {
  return { snapshot: { provider: "anthropic", meters, fetchedAt: Date.now() - ageMs, error } }
}

const onSwitchModel = jest.fn()
const input = (overrides: Partial<WelcomeQuotaNoticeInput> = {}): WelcomeQuotaNoticeInput => ({
  enabled: true,
  session: null,
  appSettings: { defaultModel: "claude-sonnet-5", defaultProvider: "anthropic" },
  room: false,
  onSwitchModel,
  ...overrides,
})

beforeEach(() => {
  mockRuntime = { kind: "builtin" }
  mockPersonAgents = null
  mockCharacterId = undefined
  mockCharacter = undefined
  mockDraftModel = null
  onSwitchModel.mockClear()
  accountHook.mockReset().mockReturnValue({
    definition: { id: "anthropic", name: "Anthropic" },
    subscriptionProvider: "anthropic",
    accounts: [{ id: "acct-1", label: "Personal" }],
    effectiveAccountId: "acct-1",
  })
  limitsHook.mockReset().mockReturnValue(reading([exceeded(Date.now() + 2 * HOUR)]))
})

const render = (overrides?: Partial<WelcomeQuotaNoticeInput>) =>
  renderHook(() => useWelcomeQuotaNotice(input(overrides))).result.current

describe("useWelcomeQuotaNotice", () => {
  it("says the route's account is out of quota, when it resets, and offers another model", () => {
    const entry = render()
    expect(entry).toMatchObject({ id: "quota", priority: 900 })
    expect(entry?.notice).toMatchObject({
      title: "Personal is out of quota",
      blocksSend: false,
      action: { kind: "run", label: "Pick another model" },
    })
    expect(entry?.notice.description).toMatch(/^Resets /)
    if (entry?.notice.action?.kind !== "run") throw new Error("expected a run action")
    entry.notice.action.onSelect()
    expect(onSwitchModel).toHaveBeenCalledTimes(1)
  })

  it("reads the account the route's send uses and that account's quota", () => {
    mockDraftModel = { model: "gpt-5", providerOverride: "codex" }
    mockCharacterId = "char-1"
    mockCharacter = { accountIdOverride: "pinned" }
    render()
    expect(accountHook).toHaveBeenCalledWith({
      providerId: "codex",
      sessionAccountId: undefined,
      characterAccountIdOverride: "pinned",
      enabled: true,
    })
    expect(limitsHook).toHaveBeenCalledWith("anthropic", "acct-1")
  })

  it("follows an empty conversation's own route and pin, not the welcome draft's", () => {
    mockDraftModel = { model: "gpt-5", providerOverride: "codex" }
    render({
      session: {
        id: "s1",
        kind: "direct",
        model: "claude-opus-5",
        providerOverride: "anthropic",
        accountId: "acct-9",
      } as ChatSession,
    })
    expect(accountHook).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "anthropic", sessionAccountId: "acct-9" })
    )
  })

  it("names the provider when the account has no label yet", () => {
    accountHook.mockReturnValue({
      definition: { id: "anthropic", name: "Anthropic" },
      subscriptionProvider: "anthropic",
      accounts: [],
      effectiveAccountId: "acct-1",
    })
    expect(render()?.notice.title).toBe("Anthropic is out of quota")
  })

  it("says when the provider gives no reset time", () => {
    limitsHook.mockReturnValue(reading([exceeded(null)]))
    expect(render()?.notice.description).toBe("The provider did not say when it resets")
  })

  it.each([
    ["the pane does not draw the welcome", { enabled: false }],
    ["the welcome starts a group chat", { room: true }],
    ["the conversation is a group chat", { session: { id: "t", kind: "team" } as ChatSession }],
  ])("draws nothing when %s", (_label, overrides) => {
    expect(render(overrides as Partial<WelcomeQuotaNoticeInput>)).toBeNull()
  })

  it("draws nothing off the built-in runtime, or on a Host that owns the credentials", () => {
    mockRuntime = { kind: "external", agentId: "codex-cli" }
    expect(render()).toBeNull()
    mockRuntime = { kind: "builtin" }
    mockPersonAgents = { agents: [] }
    expect(render()).toBeNull()
  })

  it("draws nothing while Auto picks the model each turn", () => {
    mockDraftModel = { model: "auto" }
    expect(
      render({
        appSettings: {
          defaultModel: "claude-sonnet-5",
          autoRouting: { enabled: true },
        } as WelcomeQuotaNoticeInput["appSettings"],
      })
    ).toBeNull()
  })

  it("draws nothing while the character is still loading", () => {
    mockCharacterId = "char-1"
    mockCharacter = undefined
    expect(render()).toBeNull()
  })

  it("draws nothing on a key, or with no subscription provider", () => {
    accountHook.mockReturnValue({
      definition: undefined,
      subscriptionProvider: "anthropic",
      accounts: [],
      effectiveAccountId: undefined,
    })
    expect(render()).toBeNull()
    accountHook.mockReturnValue({
      definition: undefined,
      subscriptionProvider: null,
      accounts: [],
      effectiveAccountId: undefined,
    })
    expect(render()).toBeNull()
    expect(limitsHook).toHaveBeenLastCalledWith("anthropic", "")
  })

  it("draws nothing for a stale or errored reading, or one with quota left", () => {
    limitsHook.mockReturnValue(reading([exceeded(Date.now() + HOUR)], 16 * 60_000))
    expect(render()).toBeNull()
    limitsHook.mockReturnValue(reading([exceeded(Date.now() + HOUR)], 60_000, "401"))
    expect(render()).toBeNull()
    limitsHook.mockReturnValue(
      reading([{ id: "five_hour", kind: "window", usedPct: 40, status: "ok" }])
    )
    expect(render()).toBeNull()
    limitsHook.mockReturnValue({ snapshot: null })
    expect(render()).toBeNull()
  })

  it("draws nothing once the exceeded window has reset", () => {
    limitsHook.mockReturnValue(reading([exceeded(Date.now() - 1000)]))
    expect(render()).toBeNull()
  })

  it("skips account IPC and limits queries when disabled or ineligible", () => {
    render({ enabled: false })
    expect(accountHook).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }))
    expect(limitsHook).toHaveBeenLastCalledWith("anthropic", "")
  })

  it("does not start a recurring timer for stale or already-reset readings, and clears the timer on reset", () => {
    jest.useFakeTimers()
    try {
      const start = new Date("2026-12-16T12:00:00Z").getTime()
      jest.setSystemTime(start)

      // Stale reading starts no interval.
      limitsHook.mockReturnValue(reading([exceeded(start + HOUR)], 16 * 60_000))
      const stale = renderHook(() => useWelcomeQuotaNotice(input()))
      expect(stale.result.current).toBeNull()
      expect(jest.getTimerCount()).toBe(0)
      stale.unmount()

      // Active reading starts one 30s interval and clears it once resetAt passes.
      limitsHook.mockReturnValue({
        snapshot: {
          provider: "anthropic",
          meters: [exceeded(start + 45_000)],
          fetchedAt: start - 10_000,
        },
      })
      const active = renderHook(() => useWelcomeQuotaNotice(input()))
      expect(active.result.current).not.toBeNull()
      expect(jest.getTimerCount()).toBe(1)

      act(() => {
        jest.advanceTimersByTime(60_000)
      })
      expect(active.result.current).toBeNull()
      expect(jest.getTimerCount()).toBe(0)
      active.unmount()
    } finally {
      jest.useRealTimers()
    }
  })

  it("floors reset formatting against snapshot.fetchedAt on a long-mounted pane", () => {
    jest.useFakeTimers()
    // The shared next-intl stub reads the clock on every render and formats a
    // relative time without its `now`. Both matter here: the real `useNow` keeps
    // the time of the mount, and the text is relative to the `now` it is given.
    const intl = jest.requireMock<typeof import("next-intl")>("next-intl")
    const useNow = jest
      .spyOn(intl, "useNow")
      .mockImplementation(() => useState(() => new Date())[0])
    const useFormatter = jest.spyOn(intl, "useFormatter").mockReturnValue({
      relativeTime: (date: Date, now: Date) =>
        `in ${Math.round((date.getTime() - now.getTime()) / 60_000)} minutes`,
    } as unknown as ReturnType<typeof intl.useFormatter>)
    try {
      const mountTime = new Date("2026-12-16T12:00:00Z").getTime()
      jest.setSystemTime(mountTime)
      limitsHook.mockReturnValue({ snapshot: null })
      const { result, rerender } = renderHook(() => useWelcomeQuotaNotice(input()))
      expect(result.current).toBeNull()

      // Three hours later, a fresh exhausted snapshot arrives resetting in 30 minutes.
      const later = mountTime + 3 * HOUR
      jest.setSystemTime(later)
      limitsHook.mockReturnValue({
        snapshot: {
          provider: "anthropic",
          meters: [exceeded(later + 30 * 60_000)],
          fetchedAt: later,
        },
      })
      rerender()
      expect(result.current?.notice.description).toBe("Resets in 30 minutes")
    } finally {
      useNow.mockRestore()
      useFormatter.mockRestore()
      jest.useRealTimers()
    }
  })
})
