import { render, renderHook, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import type { AppSettings, ChatSession } from "@cognia/agent-config-types"

import agentComposition from "@/i18n/messages/en/agentComposition.json"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import agentRuntimeMessages from "@/i18n/messages/en/agentRuntime.json"
import { builtinRuntimeRef, type AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { useSettingsStore } from "@/stores/settings"
import { ThreadEngineModeControl, useThreadEngineMode } from "./thread-engine-mode-control"

const mockChoose = jest.fn(async (_sessionId: string, _mode: string) => undefined)
jest.mock("@/lib/agent/session-runtime-choice", () => ({
  chooseSessionEngineMode: (sessionId: string, mode: string) => mockChoose(sessionId, mode),
}))

const session = (engineMode?: ChatSession["engineMode"]) =>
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

function pair(operations = ["host_state_submit", "host_state_ai_sdk_minimal"]) {
  setRuntimeSnapshot({
    target: { id: "target", kind: "companion", platform: "mobile", hostKind: "desktop" },
    vaultState: "unlocked",
    connectionState: "online",
    host: { compatible: true, operations },
  })
}

afterEach(() => __resetRuntimeSnapshotForTesting())

describe("useThreadEngineMode", () => {
  it("resolves a direct thread on the paired Host and drops stale modes on a lane switch", () => {
    pair()
    const sdk = builtinRuntimeRef("ai-sdk")
    expect(modeOn(session("minimal"), sdk)).toBe("minimal")
    expect(modeOn(session("pure"), sdk)).toBe("enhanced")
    expect(modeOn(session("minimal"), claudeCode)).toBe("enhanced")
    expect(modeOn({ ...session(), kind: "team" }, sdk)).toBeNull()
    expect(modeOn({ ...session(), characterId: "char_builtin_support" }, sdk)).toBeNull()
  })

  it("honors the runtime default and independent kill switch on desktop", () => {
    const desktop = window as typeof window & { __TAURI_INTERNALS__?: unknown }
    desktop.__TAURI_INTERNALS__ = {}
    try {
      const sdk = builtinRuntimeRef("ai-sdk")
      useSettingsStore.setState({
        settings: { id: "singleton", aiSdkRuntime: { engineMode: "minimal" } } as AppSettings,
      })
      expect(modeOn(session(), sdk)).toBe("minimal")
      expect(modeOn(session("enhanced"), sdk)).toBe("enhanced")
      useSettingsStore.setState({
        settings: { id: "singleton", aiSdkRuntime: { minimalDisabled: true } } as AppSettings,
      })
      expect(modeOn(session("minimal"), sdk)).toBe("enhanced")
    } finally {
      delete desktop.__TAURI_INTERNALS__
    }
  })

  it("shows the effective standard mode on standalone clients and older Hosts", () => {
    const sdk = builtinRuntimeRef("ai-sdk")
    expect(modeOn(session("minimal"), sdk)).toBe("enhanced")
    pair(["host_state_submit"])
    expect(modeOn(session("minimal"), sdk)).toBe("enhanced")
  })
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
  it("disables minimal on an older Host and explains the requirement", async () => {
    pair(["host_state_submit"])
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider
        locale="en"
        messages={{ agentRuntime: agentRuntimeMessages, agentComposition }}
      >
        <ThreadEngineModeControl sessionId="s1" lane="ai-sdk" mode="enhanced" />
      </NextIntlClientProvider>
    )
    await user.click(screen.getByRole("combobox", { name: "Mode" }))
    expect(screen.getByRole("option", { name: /Minimal.*desktop/i })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  })
  it("shows the thread's mode and writes a pick to the thread", async () => {
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider
        locale="en"
        messages={{ agentRuntime: agentRuntimeMessages, agentComposition }}
      >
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
