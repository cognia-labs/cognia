import { render, renderHook, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import type { AppSettings, ChatSession } from "@cognia/agent-config-types"

import agentRuntimeMessages from "@/i18n/messages/en/agentRuntime.json"
import { builtinRuntimeRef, type AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { useSettingsStore } from "@/stores/settings"
import { ThreadEngineModeControl, useThreadEngineMode } from "./thread-engine-mode-control"

const mockChoose = jest.fn(async (_sessionId: string, _mode: string) => undefined)
jest.mock("@/lib/agent/session-runtime-choice", () => ({
  chooseSessionEngineMode: (sessionId: string, mode: string) => mockChoose(sessionId, mode),
}))

const session = (engineMode?: "enhanced" | "pure") =>
  ({ id: "s1", title: "t", createdAt: 0, updatedAt: 0, engineMode }) as ChatSession

const claudeCode = builtinRuntimeRef("claude-agent-sdk")

function modeOn(thread: ChatSession | null, ref: AgentRuntimeRef) {
  return renderHook(() => useThreadEngineMode(thread, ref)).result.current
}

beforeEach(() => {
  mockChoose.mockClear()
  useSettingsStore.setState({ settings: { id: "singleton" } as AppSettings })
  useExternalAgentStore.setState({
    agents: {
      codex: { id: "codex", protocol: "codex-app-server", codexOptions: { engineMode: "pure" } },
      gemini: { id: "gemini", protocol: "acp" },
    } as never,
  })
})

describe("useThreadEngineMode", () => {
  it("reads a Claude Code thread's engine default, enhanced when none is set", () => {
    expect(modeOn(session(), claudeCode)).toBe("enhanced")
    useSettingsStore.setState({
      settings: { id: "singleton", claudeCodeRuntime: { engineMode: "pure" } } as AppSettings,
    })
    expect(modeOn(session(), claudeCode)).toBe("pure")
  })

  it("prefers the thread's own pick over the engine default", () => {
    useSettingsStore.setState({
      settings: { id: "singleton", claudeCodeRuntime: { engineMode: "pure" } } as AppSettings,
    })
    expect(modeOn(session("enhanced"), claudeCode)).toBe("enhanced")
  })

  it("reads a local Codex configuration's default", () => {
    expect(modeOn(session(), { kind: "external", agentId: "codex" })).toBe("pure")
  })

  it("is null on a lane without engine modes or without a thread", () => {
    expect(modeOn(session(), builtinRuntimeRef("ai-sdk"))).toBeNull()
    expect(modeOn(session(), { kind: "external", agentId: "gemini" })).toBeNull()
    expect(modeOn(session(), { kind: "external", agentId: "missing" })).toBeNull()
    expect(modeOn(null, claudeCode)).toBeNull()
  })

  // The resolver runs Claude Code modes only on a person's own thread.
  it("is null for a Claude Code session that is not a person's own thread", () => {
    const team = { ...session(), kind: "team" } as ChatSession
    expect(modeOn(team, claudeCode)).toBeNull()
    expect(modeOn({ ...session(), kind: "direct" } as ChatSession, claudeCode)).toBe("enhanced")
  })
})

describe("ThreadEngineModeControl", () => {
  it("shows the thread's mode and writes a pick to the thread", async () => {
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={{ agentRuntime: agentRuntimeMessages }}>
        <ThreadEngineModeControl sessionId="s1" mode="pure" />
      </NextIntlClientProvider>
    )
    const select = screen.getByRole("combobox", { name: "Mode" })
    expect(select).toHaveTextContent("Pure")
    await user.click(select)
    await user.click(screen.getByRole("option", { name: "Enhanced" }))
    expect(mockChoose).toHaveBeenCalledWith("s1", "enhanced")
  })
})
