/** @jest-environment jsdom */
import {
  registerSkill,
  getSkill,
  __resetSkillsForTesting,
} from "@/lib/plugin/registries/skill-registry"
import {
  __resetRuntimeSnapshotForTesting,
  getRuntimeSnapshot,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"

import {
  __resetPairedAgentCatalogForTesting,
  followPairedAgentCatalog,
  pairedHostTools,
  preparePairedAgentCatalog,
  refreshPairedAgentCatalog,
  withPairedHostTools,
} from "./paired-catalog"
import type { HostAgentCatalogAnswer } from "./protocol"

let mirrored = true
jest.mock("@/lib/plugin/core/mirrored-client", () => ({
  isMirroredPluginClient: () => mirrored,
}))

const call = jest.fn<Promise<unknown>, [string, Record<string, unknown>]>()
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (command: string, args: Record<string, unknown>) => call(command, args) },
}))

const tool = { pluginId: "meetings", name: "meetings_list", description: "List", jsonSchema: {} }
const skill = {
  pluginId: "notes",
  id: "notes",
  name: "Notes",
  description: "Write notes",
  markdown: "Write a note.",
}
const catalog = (over: Partial<HostAgentCatalogAnswer> = {}): HostAgentCatalogAnswer => ({
  revision: "r1",
  tools: [tool],
  skills: [skill],
  ...over,
})

function connect(operations: string[] = ["plugin_agent_catalog_get"], targetId = "host-one") {
  setActiveRuntimeTargetContext("account-1", targetId)
  setRuntimeSnapshot({
    ...getRuntimeSnapshot(),
    target: { kind: "companion", id: targetId } as never,
    host: { compatible: true, operations } as never,
  })
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
}

beforeEach(() => {
  mirrored = true
  call.mockReset().mockResolvedValue(catalog())
  connect()
})
afterEach(() => {
  jest.useRealTimers()
  __resetPairedAgentCatalogForTesting()
  __resetSkillsForTesting()
  __resetRuntimeSnapshotForTesting()
  clearActiveRuntimeTargetContext()
})

describe("the paired Host's plugin catalog on a device", () => {
  it("offers the Host's tools, marked as the Host's, and its skills", async () => {
    await preparePairedAgentCatalog()
    expect(call).toHaveBeenCalledWith("plugin_agent_catalog_get", {})
    expect(pairedHostTools()).toEqual([{ ...tool, runsOnHost: true }])
    expect(getSkill("notes")).toEqual({
      id: "notes",
      name: "Notes",
      description: "Write notes",
      source: { kind: "inline", markdown: "Write a note." },
    })
  })

  it("keeps a tool and a skill this device has itself", async () => {
    const own = {
      id: "notes",
      name: "Mine",
      description: "",
      source: { kind: "inline", markdown: "x" },
    }
    registerSkill("notes", own as never, { pluginId: "local" })
    await preparePairedAgentCatalog()
    const local = { name: "meetings_list", pluginId: "local" }
    expect(withPairedHostTools([local])).toEqual([local])
    expect(withPairedHostTools([{ name: "other" }])).toHaveLength(2)
    __resetPairedAgentCatalogForTesting()
    expect(getSkill("notes")).toBe(own)
  })

  it.each([
    ["is not a paired client", () => (mirrored = false)],
    ["has a Host that does not offer it", () => connect([])],
  ])("asks nothing when the device %s", async (_name, arrange) => {
    arrange()
    await preparePairedAgentCatalog()
    expect(call).not.toHaveBeenCalled()
    expect(pairedHostTools()).toEqual([])
  })

  it("asks once for turns that start together, then only by revision", async () => {
    await Promise.all([preparePairedAgentCatalog(), preparePairedAgentCatalog()])
    expect(call).toHaveBeenCalledTimes(1)
    await preparePairedAgentCatalog()
    expect(call).toHaveBeenCalledTimes(1)
    call.mockResolvedValue({ revision: "r1", unchanged: true })
    await refreshPairedAgentCatalog()
    expect(call).toHaveBeenLastCalledWith("plugin_agent_catalog_get", { knownRevision: "r1" })
    expect(pairedHostTools()).toHaveLength(1)
  })

  it("reads an old catalog again behind the turn that finds it", async () => {
    const now = jest.spyOn(Date, "now")
    await preparePairedAgentCatalog()
    now.mockReturnValue(Date.now() + 61_000)
    let answer!: (value: unknown) => void
    call.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await preparePairedAgentCatalog()
    // The turn goes on with what is held while the read runs.
    expect(pairedHostTools()).toHaveLength(1)
    await flush()
    expect(call).toHaveBeenCalledTimes(2)
    answer(catalog({ revision: "r2", tools: [], skills: [] }))
    await flush()
    expect(pairedHostTools()).toEqual([])
    expect(getSkill("notes")).toBeUndefined()
    now.mockRestore()
  })

  it("does not hold a turn for a Host that does not answer", async () => {
    jest.useFakeTimers()
    call.mockReturnValue(new Promise(() => {}))
    const ready = preparePairedAgentCatalog()
    await jest.advanceTimersByTimeAsync(3_000)
    await expect(ready).resolves.toBeUndefined()
    expect(pairedHostTools()).toEqual([])
  })

  it("keeps what it has when a read fails or answers something else", async () => {
    await preparePairedAgentCatalog()
    call.mockRejectedValueOnce(new Error("offline"))
    await refreshPairedAgentCatalog()
    call.mockResolvedValueOnce({ revision: 3 })
    await refreshPairedAgentCatalog()
    expect(pairedHostTools()).toHaveLength(1)
  })

  it("forgets one Host's plugins on the way to another, late answers included", async () => {
    await preparePairedAgentCatalog()
    let late!: (value: unknown) => void
    call.mockReturnValueOnce(new Promise((resolve) => (late = resolve)))
    const stale = refreshPairedAgentCatalog()
    await flush()
    call.mockResolvedValue(catalog({ revision: "other", tools: [], skills: [] }))
    connect(undefined, "host-two")
    expect(pairedHostTools()).toEqual([])
    await refreshPairedAgentCatalog()
    expect(getSkill("notes")).toBeUndefined()
    late(catalog({ revision: "late" }))
    await stale
    expect(pairedHostTools()).toEqual([])
    expect(getSkill("notes")).toBeUndefined()
  })
})

describe("followPairedAgentCatalog", () => {
  it("reads on connection and after plugin rows change, and cleans up", async () => {
    connect([])
    let rowsChanged!: () => void
    const unwatch = jest.fn()
    const stop = followPairedAgentCatalog({
      watchPlugins: (onChange) => {
        rowsChanged = onChange
        return unwatch
      },
    })
    await flush()
    expect(call).not.toHaveBeenCalled()
    connect()
    await flush()
    expect(call).toHaveBeenCalledTimes(1)

    jest.useFakeTimers()
    rowsChanged()
    rowsChanged()
    await jest.advanceTimersByTimeAsync(500)
    expect(call).toHaveBeenCalledTimes(2)

    rowsChanged()
    stop()
    await jest.advanceTimersByTimeAsync(500)
    expect(call).toHaveBeenCalledTimes(2)
    expect(unwatch).toHaveBeenCalledTimes(1)
    expect(getSkill("notes")).toBeUndefined()
  })
})
