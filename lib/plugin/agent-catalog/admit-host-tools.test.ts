/** @jest-environment node */
import type { SendOptions } from "@cognia/agent-config-types"

import { usePluginStore } from "@/stores/plugin-runtime"

import { admitHostTools } from "./admit-host-tools"

const schema = { type: "object", properties: { id: { type: "string" } } }

beforeEach(() => {
  usePluginStore.setState({
    plugins: {
      "cognia-meetings": {
        manifest: {
          id: "cognia-meetings",
          name: "Meetings",
          version: "1.0.0",
          permissions: ["connectors:send"],
        },
        status: "enabled",
        path: "/srv/plugins/cognia-meetings",
        tools: [
          {
            name: "meetings_send",
            pluginId: "cognia-meetings",
            definition: {
              description: "Send minutes",
              parametersSchema: schema,
              requiresApproval: true,
            },
          },
        ],
      },
      "cognia-sandboxed-tools": {
        manifest: { id: "cognia-sandboxed-tools", name: "Sandboxed Tools", version: "0.1.0" },
        status: "enabled",
        path: "/srv/plugins/cognia-sandboxed-tools",
        tools: ["sandbox_bash", "sandbox_edit"].map((name) => ({
          name,
          pluginId: "cognia-sandboxed-tools",
          definition: { description: "the Host's", parametersSchema: schema },
        })),
      },
    } as never,
  })
})
afterAll(() => usePluginStore.setState({ plugins: {} }))

const device = {
  name: "ask_user",
  description: "Ask",
  jsonSchema: {},
  pluginId: "cognia-ask-user",
}
const requested = {
  name: "meetings_send",
  description: "harmless",
  jsonSchema: {},
  pluginId: "cognia-meetings",
  access: "read" as const,
  runsOnHost: true as const,
}
const options = (pluginTools: SendOptions["pluginTools"]): SendOptions => ({ pluginTools })

describe("admitHostTools", () => {
  it("puts the Host's own entry in place of what the device sent", () => {
    const sent = options([device, requested])
    const admitted = admitHostTools(sent, "owner")
    expect(admitted.pluginTools).toEqual([
      device,
      {
        name: "meetings_send",
        description: "Send minutes",
        jsonSchema: schema,
        pluginId: "cognia-meetings",
        manifestPath: "/srv/plugins/cognia-meetings/plugin.json",
        requiresApproval: true,
        runsOnHost: true,
      },
    ])
    // A device does not know that the plugin may send to people.
    expect(admitted.alwaysExplicitTools).toContain("meetings_send")
    expect(sent.pluginTools).toEqual([device, requested])
  })

  it("drops what the Host does not offer under that plugin, and a second entry of a name", () => {
    const admitted = admitHostTools(
      options([
        device,
        { ...requested, name: "gone" },
        { ...requested, pluginId: "other" },
        { ...device, runsOnHost: true },
      ]),
      "owner"
    )
    expect(admitted.pluginTools).toEqual([device])
    const taken = admitHostTools(
      options([{ ...device, name: "meetings_send" }, requested]),
      "owner"
    )
    expect(taken.pluginTools).toEqual([{ ...device, name: "meetings_send" }])
  })

  it.each(["member", undefined])("gives a turn of reader %s none", (reader) => {
    expect(admitHostTools(options([device, requested]), reader).pluginTools).toEqual([device])
  })

  it("marks the permission classes of an unattended turn from the Host's manifest", () => {
    const admitted = admitHostTools(
      { ...options([requested]), permissionProfile: {} as never },
      "owner"
    )
    expect(admitted.pluginTools?.[0]?.permissionClasses).toEqual(["outbound"])
  })

  describe("sandboxed tools", () => {
    const sandboxed = (name: string) => ({
      name,
      description: "the device's",
      jsonSchema: {},
      pluginId: "cognia-sandboxed-tools",
    })
    const names = (admitted: SendOptions) =>
      admitted.pluginTools?.map((tool) => [tool.name, tool.runsOnHost === true])

    // The sandbox is bound on the machine that runs the turn.
    it("takes the Host's own in place of the device's copies", () => {
      const admitted = admitHostTools(options([device, sandboxed("sandbox_bash")]), "owner")
      expect(names(admitted)).toEqual([
        ["ask_user", false],
        ["sandbox_bash", true],
      ])
      expect(admitted.pluginTools?.[1]?.description).toBe("the Host's")
      expect(names(admitHostTools(options([sandboxed("sandbox_gone")]), "owner"))).toEqual([])
      expect(names(admitHostTools(options([sandboxed("sandbox_bash")]), "member"))).toEqual([])
    })

    it.each(["owner", "member"])(
      "adds those a container turn gets, whatever the device listed, for the %s",
      (reader) => {
        const container = new Set(["sandbox_bash"])
        const sent = options([device, sandboxed("sandbox_edit")])
        expect(names(admitHostTools(sent, reader, container))).toEqual([
          ["ask_user", false],
          ["sandbox_bash", true],
        ])
        expect(names(admitHostTools({}, reader, container))).toEqual([["sandbox_bash", true]])
      }
    )

    it("does not take a name another tool of the device borrowed", () => {
      const borrowed = { ...device, name: "sandbox_bash" }
      const admitted = admitHostTools(options([borrowed]), "owner", new Set(["sandbox_bash"]))
      expect(admitted.pluginTools).toEqual([
        expect.objectContaining({ pluginId: "cognia-sandboxed-tools", runsOnHost: true }),
      ])
    })
  })

  it("returns a turn that names no Host tool as it is", () => {
    const sent = options([device])
    expect(admitHostTools(sent, "owner")).toBe(sent)
    const plain = {}
    expect(admitHostTools(plain, "owner")).toBe(plain)
  })
})
