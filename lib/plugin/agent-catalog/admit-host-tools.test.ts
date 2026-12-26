/** @jest-environment node */
import type { SendOptions } from "@cognia/agent-config-types"

import { usePluginStore } from "@/stores/plugin-runtime"

import { admitHostTools, asksForHostTools } from "./admit-host-tools"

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

  it("returns a turn that names no Host tool as it is", () => {
    const sent = options([device])
    expect(asksForHostTools(sent)).toBe(false)
    expect(admitHostTools(sent, "owner")).toBe(sent)
    expect(asksForHostTools(undefined)).toBe(false)
  })
})
