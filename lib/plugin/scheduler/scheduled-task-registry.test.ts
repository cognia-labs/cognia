import {
  beginScheduledTaskRegistration,
  commitScheduledTaskDefs,
  scheduledTaskRegistrationId,
  rollbackScheduledTaskDefs,
  registerScheduledTaskDefsForPlugin,
  unregisterScheduledTaskDefsByPlugin,
  listScheduledTaskDefs,
  subscribeScheduledTaskDefs,
  __resetScheduledTaskRegistryForTesting,
} from "./scheduled-task-registry"
import type { PluginScheduledTaskDef } from "@cognia/plugin-contract/types/plugin/plugin"

const def = (name: string): PluginScheduledTaskDef => ({
  name,
  handler: "run",
  trigger: { type: "interval", seconds: 60 },
})

afterEach(() => {
  __resetScheduledTaskRegistryForTesting()
})

describe("scheduled-task-registry", () => {
  it("clears current and prior definitions when the account locks", async () => {
    const { clearAccountDatabaseSelection } = await import("@/lib/db/schema")
    registerScheduledTaskDefsForPlugin("p", [def("old")])
    const id = beginScheduledTaskRegistration("p")
    registerScheduledTaskDefsForPlugin("p", [def("new")], id)
    const changed = jest.fn()
    const unsubscribe = subscribeScheduledTaskDefs(changed)
    try {
      clearAccountDatabaseSelection()
      expect(listScheduledTaskDefs()).toEqual([])
      rollbackScheduledTaskDefs("p", id)
      expect(listScheduledTaskDefs()).toEqual([])
      expect(changed).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
    }
  })

  it("publishes an empty replacement and restores only the prior generation of that plugin", () => {
    registerScheduledTaskDefsForPlugin("other", [def("other")])
    const first = beginScheduledTaskRegistration("p")
    registerScheduledTaskDefsForPlugin("p", [def("first")], first)
    commitScheduledTaskDefs("p", first)
    const second = beginScheduledTaskRegistration("p")
    registerScheduledTaskDefsForPlugin("p", [], second)
    rollbackScheduledTaskDefs("p", first)
    expect(() => registerScheduledTaskDefsForPlugin("p", [], first)).toThrow(/newer/)
    expect(listScheduledTaskDefs().map(({ def }) => def.name)).toEqual(["other"])
    rollbackScheduledTaskDefs("p", second)
    expect(scheduledTaskRegistrationId("p")).toBe(first)
    expect(listScheduledTaskDefs().map(({ def }) => def.name)).toEqual(["other", "first"])
    expect(() => registerScheduledTaskDefsForPlugin("p", [], second)).toThrow(/newer/)
    expect(listScheduledTaskDefs().map(({ def }) => def.name)).toEqual(["other", "first"])
  })
  it("keys by source identity and validates the replacement before clearing old definitions", () => {
    const initial = [
      { ...def("same"), id: "one" },
      { ...def("same"), id: "two" },
    ]
    expect(registerScheduledTaskDefsForPlugin("p", initial)).toBe(2)
    expect(() =>
      registerScheduledTaskDefsForPlugin("p", [def("duplicate"), def(" duplicate ")])
    ).toThrow(/duplicate/i)
    expect(listScheduledTaskDefs().map((entry) => entry.def)).toEqual(initial)
  })

  it("registers defs and replaces the plugin's prior set", () => {
    expect(registerScheduledTaskDefsForPlugin("p1", [def("a"), def("b")])).toBe(2)
    expect(listScheduledTaskDefs()).toHaveLength(2)
    expect(registerScheduledTaskDefsForPlugin("p1", [def("c")])).toBe(1)
    expect(listScheduledTaskDefs().map((t) => t.def.name)).toEqual(["c"])
  })

  it("skips defs with a blank name", () => {
    expect(registerScheduledTaskDefsForPlugin("p1", [def("  ")])).toBe(0)
    expect(listScheduledTaskDefs()).toHaveLength(0)
  })

  it("scopes removal to the named plugin", () => {
    registerScheduledTaskDefsForPlugin("p1", [def("a")])
    registerScheduledTaskDefsForPlugin("p2", [def("b")])
    expect(unregisterScheduledTaskDefsByPlugin("p1")).toBe(1)
    expect(listScheduledTaskDefs().map((t) => t.pluginId)).toEqual(["p2"])
    expect(unregisterScheduledTaskDefsByPlugin("ghost")).toBe(0)
  })

  it("notifies subscribers and caches the snapshot", () => {
    const fires: number[] = []
    const unsub = subscribeScheduledTaskDefs(() => fires.push(listScheduledTaskDefs().length))
    const first = listScheduledTaskDefs()
    expect(listScheduledTaskDefs()).toBe(first)
    registerScheduledTaskDefsForPlugin("p1", [def("a")])
    expect(fires).toEqual([1])
    unsub()
  })
})
