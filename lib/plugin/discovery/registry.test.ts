import {
  getDiscoverySource,
  registerDiscoverySource,
  unregisterDiscoverySourcesByPlugin,
} from "./registry"

const def = (id: string) => ({ id, label: id, endpoint: "tool", reads: [] })
const adapter = { read: async () => ({ records: [], complete: true }) }

it("keeps the sources of each plugin until that plugin stops", () => {
  registerDiscoverySource("a", def("one"), adapter)
  registerDiscoverySource("a", def("two"), adapter)
  registerDiscoverySource("b", def("one"), adapter)
  const one = getDiscoverySource("a", "one")
  expect(one).toMatchObject({ def: def("one"), adapter })

  unregisterDiscoverySourcesByPlugin("a")
  expect(one?.signal.aborted).toBe(true)
  expect(getDiscoverySource("a", "two")).toBeUndefined()
  expect(getDiscoverySource("b", "one")?.signal.aborted).toBe(false)

  registerDiscoverySource("a", def("one"), adapter)
  expect(getDiscoverySource("a", "one")?.signal.aborted).toBe(false)
  unregisterDiscoverySourcesByPlugin("a")
  unregisterDiscoverySourcesByPlugin("b")
})
