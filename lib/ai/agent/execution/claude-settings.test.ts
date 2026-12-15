import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"

import {
  readHookPreview,
  readClaudeEffectiveSettings,
  readClaudeLocalSettings,
  readClaudeProjectSettings,
  readClaudeUserSettings,
  subscribeClaudeSettings,
  hookEventPatches,
  isClaudeSettingsBusy,
  isClaudeSettingsConflict,
  patchClaudeSettings,
  type ClaudeSettings,
  type ClaudeSettingsChangedEvent,
  type EffectiveSettings,
} from "./claude-settings"

jest.mock("@/lib/ai/agent/execution/hooks/lifecycle-firer", () => ({
  defaultLifecycleFirer: jest.fn(async () => null),
}))
import { defaultLifecycleFirer } from "@/lib/ai/agent/execution/hooks/lifecycle-firer"
const mockedFirer = defaultLifecycleFirer as unknown as jest.Mock

const mockedInvoke = invoke as unknown as jest.Mock
const mockedListen = listen as unknown as jest.Mock

beforeEach(() => {
  mockedInvoke.mockReset()
  mockedListen?.mockReset()
  mockedFirer.mockClear()
})

describe("readClaudeUserSettings", () => {
  it("delegates to the Tauri command and returns the response", async () => {
    const value: ClaudeSettings = { model: "claude-opus-4-7" }
    mockedInvoke.mockResolvedValueOnce(value)
    await expect(readClaudeUserSettings()).resolves.toEqual(value)
    expect(mockedInvoke).toHaveBeenCalledWith("read_claude_user_settings")
  })

  it("propagates a null response when the file is missing", async () => {
    mockedInvoke.mockResolvedValueOnce(null)
    await expect(readClaudeUserSettings()).resolves.toBeNull()
  })
})

describe("readClaudeProjectSettings / readClaudeLocalSettings", () => {
  it("forwards the cwd to the project-scope command", async () => {
    mockedInvoke.mockResolvedValueOnce(null)
    await readClaudeProjectSettings("/work/proj")
    expect(mockedInvoke).toHaveBeenCalledWith("read_claude_project_settings", {
      cwd: "/work/proj",
    })
  })

  it("forwards the cwd to the local-scope command", async () => {
    mockedInvoke.mockResolvedValueOnce(null)
    await readClaudeLocalSettings("/work/proj")
    expect(mockedInvoke).toHaveBeenCalledWith("read_claude_local_settings", {
      cwd: "/work/proj",
    })
  })
})

describe("readClaudeEffectiveSettings", () => {
  it("requests the saved event from the Host without sending a sample or executing it", async () => {
    const hookPreview = { entries: [], projectTrusted: false }
    mockedInvoke.mockResolvedValueOnce({ hookPreview, hookDiagnostics: [] })
    expect(await readHookPreview("PreToolUse", "/repo")).toEqual({
      ...hookPreview,
      diagnostics: [],
    })
    expect(mockedInvoke).toHaveBeenCalledTimes(1)
    expect(mockedInvoke).toHaveBeenCalledWith("read_claude_effective_settings", {
      cwd: "/repo",
      hookPreviewEvent: "PreToolUse",
    })
  })

  const eff: EffectiveSettings = {
    user: { model: "user-model" },
    project: null,
    local: null,
    merged: { model: "user-model" },
    hookDiagnostics: [],
  }

  it("forwards an explicit cwd verbatim", async () => {
    mockedInvoke.mockResolvedValueOnce(eff)
    await expect(readClaudeEffectiveSettings("/x")).resolves.toEqual(eff)
    expect(mockedInvoke).toHaveBeenCalledWith("read_claude_effective_settings", {
      cwd: "/x",
    })
  })

  it("requests hook resolution only when the caller needs diagnostics", async () => {
    mockedInvoke.mockResolvedValueOnce(eff)
    await readClaudeEffectiveSettings("/x", { hookDiagnostics: true })
    expect(mockedInvoke).toHaveBeenCalledWith("read_claude_effective_settings", {
      cwd: "/x",
      hookDiagnostics: true,
    })
  })

  it("substitutes null when cwd is omitted", async () => {
    mockedInvoke.mockResolvedValueOnce(eff)
    await readClaudeEffectiveSettings()
    expect(mockedInvoke).toHaveBeenCalledWith("read_claude_effective_settings", {
      cwd: null,
    })
  })

  it("substitutes null for an explicit null cwd", async () => {
    mockedInvoke.mockResolvedValueOnce(eff)
    await readClaudeEffectiveSettings(null)
    expect(mockedInvoke).toHaveBeenCalledWith("read_claude_effective_settings", {
      cwd: null,
    })
  })
})

describe("patchClaudeSettings", () => {
  const patches = [
    {
      field: { kind: "builtinHookOverride" as const, id: "pii-safety-guard" },
      expected: null,
      value: false,
    },
  ]

  it("sends only the named fields with the scope and folder", async () => {
    const written = { path: "/repo/.claude/settings.local.json", settings: {} }
    mockedInvoke.mockResolvedValueOnce(written)
    await expect(patchClaudeSettings({ scope: "local", cwd: "/repo", patches })).resolves.toBe(
      written
    )
    expect(mockedInvoke).toHaveBeenCalledWith("patch_claude_settings", {
      scope: "local",
      cwd: "/repo",
      patches,
    })
  })

  it("sends no folder for the user scope", async () => {
    mockedInvoke.mockResolvedValueOnce({ path: "/p", settings: {} })
    await patchClaudeSettings({ scope: "user", patches })
    expect(mockedInvoke).toHaveBeenCalledWith("patch_claude_settings", {
      scope: "user",
      cwd: null,
      patches,
    })
  })

  it("fires ConfigChange after a successful write, not after a refusal", async () => {
    mockedInvoke.mockResolvedValueOnce({ path: "/p", settings: {} })
    await patchClaudeSettings({ scope: "project", cwd: "/repo", patches })
    expect(mockedFirer).toHaveBeenCalledWith(
      "ConfigChange",
      expect.objectContaining({ sessionId: "project", cwd: "/repo" }),
      expect.objectContaining({ payload: { scope: "project" } })
    )
    mockedFirer.mockClear()
    mockedInvoke.mockRejectedValueOnce("settings_conflict: builtinHookOverrides.x changed")
    await expect(patchClaudeSettings({ scope: "user", patches })).rejects.toMatch(
      /settings_conflict/
    )
    expect(mockedFirer).not.toHaveBeenCalled()
  })
})

describe("patch refusals", () => {
  it("tell a conflict and a busy file from other failures", () => {
    expect(isClaudeSettingsConflict("settings_conflict: hooks.Stop changed")).toBe(true)
    expect(isClaudeSettingsConflict(new Error("settings_conflict: x"))).toBe(true)
    expect(isClaudeSettingsConflict("parse /x: eof")).toBe(false)
    expect(isClaudeSettingsBusy("settings_busy: another Cognia process")).toBe(true)
    expect(isClaudeSettingsBusy("settings_conflict: x")).toBe(false)
  })
})

describe("hookEventPatches", () => {
  const stop = [{ hooks: [{ type: "command", command: "stop.sh" }] }]
  const guard = [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }]

  it("patches only the events whose groups changed, expecting what was read", () => {
    expect(
      hookEventPatches({ Stop: stop, PreToolUse: guard }, { Stop: stop, PreToolUse: [] })
    ).toEqual([{ field: { kind: "hookEvent", event: "PreToolUse" }, expected: guard, value: null }])
  })

  it("adds a new event against an absent one", () => {
    expect(hookEventPatches(undefined, { Stop: stop })).toEqual([
      { field: { kind: "hookEvent", event: "Stop" }, expected: null, value: stop },
    ])
  })

  it("keeps an empty list on disk as the expected value when replacing it", () => {
    expect(hookEventPatches({ Stop: [] }, { Stop: stop })).toEqual([
      { field: { kind: "hookEvent", event: "Stop" }, expected: [], value: stop },
    ])
  })

  it("writes nothing when an event goes from absent to empty", () => {
    expect(hookEventPatches({}, { Stop: [] })).toEqual([])
    expect(hookEventPatches(null, null)).toEqual([])
  })
})

describe("subscribeClaudeSettings", () => {
  it("registers a Tauri listener and unwraps the payload before handing to the caller", async () => {
    const handler = jest.fn()
    let captured: ((e: { payload: unknown }) => void) | undefined
    mockedListen.mockImplementationOnce((_name: string, fn: (e: { payload: unknown }) => void) => {
      captured = fn
      return Promise.resolve(() => undefined)
    })
    await subscribeClaudeSettings(handler)
    expect(mockedListen).toHaveBeenCalledWith("claude-settings-changed", expect.any(Function))
    const evt: ClaudeSettingsChangedEvent = { scope: "user", path: "/u/.claude/settings.json" }
    captured?.({ payload: evt })
    expect(handler).toHaveBeenCalledWith(evt)
  })
})

it("contains native unregister rejections", async () => {
  const failures: Promise<void>[] = []
  const spies: jest.SpyInstance[] = []
  const off = jest.fn(() => {
    const failure = Promise.reject<void>(new TypeError("listeners[eventId].handlerId"))
    failures.push(failure)
    spies.push(jest.spyOn(failure, "catch"))
    return failure
  })
  mockedListen.mockResolvedValue(off)
  const stop = await subscribeClaudeSettings(() => {})
  stop()
  const attached = spies.map((spy) => spy.mock.calls.length)
  await Promise.all(failures.map((failure) => failure.catch(() => {})))
  expect(attached).toEqual([1])
})
