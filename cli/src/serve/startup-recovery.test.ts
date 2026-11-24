/** @jest-environment node */

import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import type { StartupDecision } from "@cognia/logging/startup-policy"
import { openActivation } from "@/lib/plugin/core/startup-admission"
import { bootReplayAllowed, whenBootReplayAllowed } from "@/lib/runtime/boot-replay"
import { __resetTopicsForTesting, publishTopic, readTopic } from "@/lib/runtime/topics"

import {
  ACTIVATION_LOG_FILE,
  RECOVERY_BOOT_EVENT,
  RECOVERY_DIR_ENV,
  STARTUP_DECISION_ENV,
  bootGateFor,
  brainStartupAdmission,
  installBrainBootGate,
  readBrainStartup,
  startupHoldCounts,
  type BootGateBridge,
} from "./startup-recovery"

const normal: StartupDecision = {
  bootId: "boot-1",
  revision: 3,
  mode: "normal",
  skipUserPlugins: false,
  plugins: [],
  replaysHeld: false,
}

const safe: StartupDecision = {
  ...normal,
  mode: "safe",
  skipUserPlugins: true,
  skipUserPluginsReason: "safeBoot",
  plugins: [{ pluginId: "fault", state: "quarantined", reasonCode: "recovery.quarantined" }],
  replaysHeld: true,
  safeBoot: { reason: "restartBudget", enteredAt: 1, entry: "automatic" },
}

/** A bridge that records listeners and lets the test fire server events. */
function fakeBridge() {
  const handlers = new Map<string, Set<(event: { payload: unknown }) => void>>()
  const bridge: BootGateBridge = {
    async listen<T>(event: string, handler: (event: { payload: T }) => void) {
      const set = handlers.get(event) ?? new Set()
      handlers.set(event, set)
      const entry = handler as (event: { payload: unknown }) => void
      set.add(entry)
      return () => void set.delete(entry)
    },
  }
  return {
    bridge,
    fire: (event: string, payload: unknown) => {
      for (const handler of handlers.get(event) ?? []) handler({ payload })
    },
    listeners: (event: string) => handlers.get(event)?.size ?? 0,
  }
}

afterEach(() => __resetTopicsForTesting())

describe("readBrainStartup", () => {
  it("has no decision when the server handed none", () => {
    expect(readBrainStartup({})).toBeNull()
    expect(readBrainStartup({ [STARTUP_DECISION_ENV]: "" })).toBeNull()
  })

  it("reads the decision and the activation directory the server handed this start", () => {
    const startup = readBrainStartup({
      [STARTUP_DECISION_ENV]: JSON.stringify(safe),
      [RECOVERY_DIR_ENV]: "/data/diagnostics/recovery",
    })
    expect(startup).toEqual({ decision: safe, recoveryDir: "/data/diagnostics/recovery" })
  })

  it("holds every user plugin and all interrupted work when the decision cannot be read", () => {
    for (const raw of ["{nope", JSON.stringify({ ...normal, mode: "turbo" }), "{}"]) {
      const startup = readBrainStartup({ [STARTUP_DECISION_ENV]: raw })
      expect(startup?.unreadable).toBeTruthy()
      expect(startup?.decision).toMatchObject({
        mode: "minimal",
        skipUserPlugins: true,
        skipUserPluginsReason: "minimal",
        replaysHeld: true,
        bootId: "",
      })
      expect(startup?.recoveryDir).toBeNull()
    }
  })
})

describe("brainStartupAdmission", () => {
  it("appends each mark as one line in the native log's format, readable only by this account", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "brain-recovery-"))
    try {
      const recoveryDir = path.join(dir, "diagnostics", "recovery")
      const port = brainStartupAdmission({ decision: normal, recoveryDir })
      let now = 100
      const bracket = await openActivation(port, { id: "demo", version: "1.2.0" }, () => now++)
      await bracket.finish()
      const file = path.join(recoveryDir, ACTIVATION_LOG_FILE)
      const lines = readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      expect(lines).toEqual([
        { bootId: "boot-1", pluginId: "demo", phase: "started", at: 100, version: "1.2.0" },
        { bootId: "boot-1", pluginId: "demo", phase: "finished", at: 101, version: "1.2.0" },
      ])
      if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("writes nothing for a start without a directory or a boot id, and leaves finishing to the server", async () => {
    const write = jest.fn(async () => {})
    const dirless = brainStartupAdmission({ decision: normal, recoveryDir: null }, write)
    await (await openActivation(dirless, { id: "demo" })).finish()
    const untrusted = readBrainStartup({
      [STARTUP_DECISION_ENV]: "{nope",
      [RECOVERY_DIR_ENV]: "/r",
    })!
    await (await openActivation(brainStartupAdmission(untrusted, write), { id: "demo" })).finish()
    expect(write).not.toHaveBeenCalled()
    await expect(dirless.finish("boot-1")).resolves.toBeUndefined()
    expect(dirless.decision).toBe(normal)
  })
})

describe("the boot replay gate", () => {
  it("is open when nothing is held and shut, with no resume, in safe boot or minimal", () => {
    expect(bootGateFor(normal)).toEqual({ allowed: true })
    expect(bootGateFor(safe)).toEqual({ allowed: false, reason: "safeBoot" })
    expect(bootGateFor({ ...safe, mode: "minimal" })).toEqual({
      allowed: false,
      reason: "minimal",
    })
  })

  it("is published before the runtimes start and opens when the server releases the work", async () => {
    const { bridge, fire, listeners } = fakeBridge()
    const stop = await installBrainBootGate(safe, bridge)
    expect(bootReplayAllowed()).toBe(false)
    const waiting = whenBootReplayAllowed("scheduler-catch-up")
    let resumed = false
    void waiting.then(() => (resumed = true))

    fire(RECOVERY_BOOT_EVENT, { replaysHeld: true, revision: 3 })
    fire(RECOVERY_BOOT_EVENT, "garbage")
    await Promise.resolve()
    expect(resumed).toBe(false)

    fire(RECOVERY_BOOT_EVENT, { replaysHeld: false, revision: 4 })
    await waiting
    expect(readTopic("recovery.boot")).toEqual({ allowed: true })

    stop()
    expect(listeners(RECOVERY_BOOT_EVENT)).toBe(0)
  })

  it("listens for nothing when this start holds no work", async () => {
    const { bridge, listeners } = fakeBridge()
    const stop = await installBrainBootGate(normal, bridge)
    expect(readTopic("recovery.boot")).toEqual({ allowed: true })
    expect(listeners(RECOVERY_BOOT_EVENT)).toBe(0)
    stop()
  })
})

describe("startupHoldCounts", () => {
  const plugins = [
    { manifest: { id: "fault" }, source: "builtin" as const },
    { manifest: { id: "web-tools" }, source: "builtin" as const },
    { manifest: { id: "mine" }, source: "local" as const },
  ]

  it("counts the plugins the decision holds and what the replay entries hold", () => {
    publishTopic("recovery.bootReplayHolds", { "scheduler-catch-up": 4, "workflow-resume": 2 })
    // A quarantined built-in and every user plugin in safe boot.
    expect(startupHoldCounts(safe, plugins)).toEqual({ plugins: 2, replays: 6 })
  })

  it("counts nothing on a normal start", () => {
    expect(startupHoldCounts(normal, plugins)).toEqual({ plugins: 0, replays: 0 })
  })
})
