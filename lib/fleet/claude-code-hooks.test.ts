/**
 * Tests for the fleet hook catalog + settings.json patch logic.
 * The pure group builders are exercised directly; the install/uninstall
 * orchestration mocks the settings wrappers and the Tauri invoke boundary.
 */

import {
  FLEET_HOOKS,
  buildFleetHookGroups,
  classifyFleetInstall,
  fleetHookCommand,
  installFleetHooks,
  isFleetHookHandler,
  readFleetHooksStatus,
  stripFleetGroups,
  uninstallFleetHooks,
  withFleetGroups,
} from "./claude-code-hooks"

const invokeMock = jest.fn()
jest.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}))

const readUserMock = jest.fn()
const patchMock = jest.fn()
jest.mock("@/lib/ai/agent/execution/claude-settings", () => ({
  readClaudeUserSettings: (...args: unknown[]) => readUserMock(...args),
  patchClaudeSettings: (...args: unknown[]) => patchMock(...args),
  hookEventPatches: jest.requireActual("@/lib/ai/agent/execution/claude-settings").hookEventPatches,
  isClaudeSettingsConflict: (e: unknown) => String(e).includes("settings_conflict"),
}))

type Patch = { field: { event: string }; expected: unknown; value: unknown }

/** The hooks block after applying one patch call to `base`. */
function patched(base: Record<string, unknown>, call: number): Record<string, unknown> {
  const out = { ...base }
  for (const p of (patchMock.mock.calls[call][0] as { patches: Patch[] }).patches) {
    if (p.value === null) delete out[p.field.event]
    else out[p.field.event] = p.value
  }
  return out
}

const SCRIPT = "/Users/x/.cognia/agent-monitor/claude-hook.sh"

const scriptsStatus = {
  claudeScript: "installed" as const,
  claudeScriptPath: SCRIPT,
  monitorConfigPresent: true,
}

beforeEach(() => {
  invokeMock.mockReset()
  readUserMock.mockReset()
  patchMock.mockReset()
  patchMock.mockResolvedValue({ path: "~/.claude/settings.json", settings: {} })
})

describe("fleetHookCommand / isFleetHookHandler", () => {
  it("builds a quoted command with event and mode args", () => {
    const def = FLEET_HOOKS.find((d) => d.event === "PermissionRequest")!
    expect(fleetHookCommand(SCRIPT, def)).toBe(`"${SCRIPT}" PermissionRequest wait`)
  })

  it("recognizes its own handlers by script path and by stable filename", () => {
    const handler = { type: "command", command: `"${SCRIPT}" PreToolUse fire` }
    expect(isFleetHookHandler(handler, SCRIPT)).toBe(true)
    expect(isFleetHookHandler(handler)).toBe(true)
    expect(isFleetHookHandler({ type: "command", command: "node other.mjs" })).toBe(false)
    expect(isFleetHookHandler({ type: "webhook", url: "https://x" })).toBe(false)
    expect(isFleetHookHandler(null)).toBe(false)
  })
})

describe("buildFleetHookGroups", () => {
  it("creates one group per catalog event with the wait timeout on PermissionRequest", () => {
    const groups = buildFleetHookGroups(SCRIPT)
    expect(Object.keys(groups).sort()).toEqual([...FLEET_HOOKS.map((d) => d.event)].sort())
    const perm = groups.PermissionRequest![0].hooks[0]
    expect(perm).toMatchObject({ type: "command", timeout: 30 })
    const fire = groups.PreToolUse![0].hooks[0]
    expect("timeout" in fire).toBe(false)
  })
})

describe("withFleetGroups / stripFleetGroups", () => {
  const userGroup = {
    matcher: "Bash",
    hooks: [{ type: "command", command: "node /home/me/my-guard.mjs" }],
  }

  it("appends fleet groups after user groups and is idempotent", () => {
    const base = { PreToolUse: [userGroup] }
    const once = withFleetGroups(base, SCRIPT)
    const twice = withFleetGroups(once, SCRIPT)
    expect(twice).toEqual(once)
    const pre = once.PreToolUse as unknown[]
    expect(pre).toHaveLength(2)
    expect(pre[0]).toEqual(userGroup)
  })

  it("strip removes only fleet groups and drops emptied events", () => {
    const merged = withFleetGroups({ PreToolUse: [userGroup] }, SCRIPT)
    const stripped = stripFleetGroups(merged, SCRIPT)
    expect(stripped.PreToolUse).toEqual([userGroup])
    expect(stripped.SessionStart).toBeUndefined()
    expect(stripped.PermissionRequest).toBeUndefined()
  })

  it("strip works without a script path via the stable filename marker", () => {
    const merged = withFleetGroups({}, "/elsewhere/.cognia/agent-monitor/claude-hook.sh")
    expect(Object.keys(stripFleetGroups(merged))).toHaveLength(0)
  })

  it("passes through non-array event values untouched", () => {
    const weird = { PreToolUse: "corrupted" as unknown }
    expect(stripFleetGroups(weird as Record<string, unknown>)).toEqual(weird)
  })
})

describe("classifyFleetInstall", () => {
  it("classifies not-installed / partial / installed", () => {
    expect(classifyFleetInstall(undefined, SCRIPT)).toBe("not-installed")
    expect(classifyFleetInstall({}, SCRIPT)).toBe("not-installed")

    const full = withFleetGroups({}, SCRIPT)
    expect(classifyFleetInstall(full, SCRIPT)).toBe("installed")

    const partial = { ...full }
    delete partial.PermissionRequest
    expect(classifyFleetInstall(partial, SCRIPT)).toBe("partial")
  })
})

describe("installFleetHooks", () => {
  it("regenerates the script then patches only the fleet events of the user settings", async () => {
    invokeMock.mockResolvedValue(scriptsStatus)
    const mine = [{ hooks: [{ type: "command", command: "mine" }] }]
    readUserMock.mockResolvedValue({
      model: "opus",
      permissions: { defaultMode: "ask" },
      hooks: { PreToolUse: mine },
    })

    const status = await installFleetHooks()
    expect(status).toEqual(scriptsStatus)
    expect(invokeMock).toHaveBeenCalledWith("fleet_scripts_install")

    const request = patchMock.mock.calls[0][0] as { scope: string; patches: Patch[] }
    expect(request.scope).toBe("user")
    // Only hook events are named; model and permissions are never sent.
    expect(request.patches.every((p) => p.field && "event" in p.field)).toBe(true)
    const preToolUse = request.patches.find((p) => p.field.event === "PreToolUse")
    expect(preToolUse?.expected).toEqual(mine)
    const hooks = patched({ PreToolUse: mine }, 0)
    // User group first, fleet appended; all catalog events present.
    expect((hooks.PreToolUse as typeof mine)[0].hooks[0].command).toBe("mine")
    expect(classifyFleetInstall(hooks, SCRIPT)).toBe("installed")
  })

  it("handles a missing settings file by adding every fleet event", async () => {
    invokeMock.mockResolvedValue(scriptsStatus)
    readUserMock.mockResolvedValue(null)
    await installFleetHooks()
    const request = patchMock.mock.calls[0][0] as { patches: Patch[] }
    expect(request.patches.every((p) => p.expected === null)).toBe(true)
    expect(classifyFleetInstall(patched({}, 0), SCRIPT)).toBe("installed")
  })

  it("writes nothing when the fleet groups are already there", async () => {
    invokeMock.mockResolvedValue(scriptsStatus)
    readUserMock.mockResolvedValue({ hooks: withFleetGroups({}, SCRIPT) })
    await installFleetHooks()
    expect(patchMock).not.toHaveBeenCalled()
  })

  it("recomputes from a fresh read when another writer changed an event in between", async () => {
    invokeMock.mockResolvedValue(scriptsStatus)
    const theirs = [{ hooks: [{ type: "command", command: "theirs" }] }]
    readUserMock.mockResolvedValueOnce({ hooks: {} })
    readUserMock.mockResolvedValueOnce({ hooks: { Stop: theirs } })
    patchMock.mockRejectedValueOnce("settings_conflict: hooks.Stop changed")
    await installFleetHooks()
    expect(patchMock).toHaveBeenCalledTimes(2)
    const retried = patched({ Stop: theirs }, 1)
    expect((retried.Stop as typeof theirs)[0].hooks[0].command).toBe("theirs")
    expect(classifyFleetInstall(retried, SCRIPT)).toBe("installed")
  })

  it("gives up after repeated conflicts and passes other failures straight through", async () => {
    invokeMock.mockResolvedValue(scriptsStatus)
    readUserMock.mockResolvedValue({ hooks: {} })
    patchMock.mockRejectedValue("settings_conflict: hooks.Stop changed")
    await expect(installFleetHooks()).rejects.toMatch(/settings_conflict/)
    expect(patchMock).toHaveBeenCalledTimes(3)

    patchMock.mockReset()
    patchMock.mockRejectedValue("Claude Code is not installed")
    await expect(installFleetHooks()).rejects.toMatch(/not installed/)
    expect(patchMock).toHaveBeenCalledTimes(1)
  })

  it("throws when the script path is unavailable", async () => {
    invokeMock.mockResolvedValue({ ...scriptsStatus, claudeScriptPath: null })
    await expect(installFleetHooks()).rejects.toThrow("script path")
    expect(patchMock).not.toHaveBeenCalled()
  })
})

describe("uninstallFleetHooks", () => {
  it("strips groups from settings before removing scripts", async () => {
    const order: string[] = []
    const installed = withFleetGroups({}, SCRIPT)
    readUserMock.mockResolvedValue({ hooks: installed })
    patchMock.mockImplementation(async () => {
      order.push("patch")
      return { path: "p", settings: {} }
    })
    invokeMock.mockImplementation(async (cmd: string) => {
      order.push(cmd)
      return { ...scriptsStatus, claudeScript: "missing", monitorConfigPresent: false }
    })

    await uninstallFleetHooks()
    expect(order).toEqual(["patch", "fleet_scripts_uninstall"])
    expect(Object.keys(patched(installed, 0))).toHaveLength(0)
  })

  it("skips the settings write when no settings file exists", async () => {
    readUserMock.mockResolvedValue(null)
    invokeMock.mockResolvedValue(scriptsStatus)
    await uninstallFleetHooks()
    expect(patchMock).not.toHaveBeenCalled()
    expect(invokeMock).toHaveBeenCalledWith("fleet_scripts_uninstall")
  })
})

describe("readFleetHooksStatus", () => {
  it("reports installed when settings carry all catalog events", async () => {
    invokeMock.mockResolvedValue(scriptsStatus)
    readUserMock.mockResolvedValue({ hooks: withFleetGroups({}, SCRIPT) })
    const status = await readFleetHooksStatus()
    expect(status.install).toBe("installed")
    expect(status.scripts).toEqual(scriptsStatus)
  })

  it("reports not-installed for a missing settings file", async () => {
    invokeMock.mockResolvedValue(scriptsStatus)
    readUserMock.mockResolvedValue(null)
    expect((await readFleetHooksStatus()).install).toBe("not-installed")
  })

  it("reports unavailable when the settings reader throws (no ~/.claude)", async () => {
    invokeMock.mockResolvedValue(scriptsStatus)
    readUserMock.mockRejectedValue(new Error("no ~/.claude directory"))
    expect((await readFleetHooksStatus()).install).toBe("unavailable")
  })
})
