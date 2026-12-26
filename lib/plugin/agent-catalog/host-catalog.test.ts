/** @jest-environment node */
import { registerSkill, __resetSkillsForTesting } from "@/lib/plugin/registries/skill-registry"
import { usePluginStore } from "@/stores/plugin-runtime"

import { hostAgentTools, readHostAgentCatalog } from "./host-catalog"
import { isHostAgentCatalogAnswer, type HostAgentCatalog } from "./protocol"

jest.mock("@/lib/plugin/core/plugin-user-overrides", () => ({
  isPluginToolDisabled: (_plugin: string, tool: string) => tool === "switched_off",
}))

function plugin(id: string, tools: Array<Record<string, unknown>>, status = "enabled") {
  return {
    manifest: { id, name: id, version: "1.0.0", permissions: [] },
    status,
    path: `/srv/plugins/${id}`,
    tools: tools.map(({ name, ...definition }) => ({
      name,
      pluginId: id,
      definition: { description: `${name}`, parametersSchema: { type: "object" }, ...definition },
    })),
  }
}

function install(...plugins: ReturnType<typeof plugin>[]) {
  usePluginStore.setState({
    plugins: Object.fromEntries(plugins.map((entry) => [entry.manifest.id, entry])) as never,
  })
}

const names = (catalog: unknown) => (catalog as HostAgentCatalog).tools.map((tool) => tool.name)

beforeEach(() => __resetSkillsForTesting())
afterAll(() => {
  usePluginStore.setState({ plugins: {} })
  __resetSkillsForTesting()
})

describe("the Host's plugin catalog for paired devices", () => {
  it("lists the tools of running plugins as the Host declares them", async () => {
    install(
      plugin("cognia-meetings", [
        { name: "meetings_list", access: "read" },
        { name: "meetings_send", requiresApproval: true },
        { name: "switched_off" },
      ]),
      plugin("stopped", [{ name: "stopped_tool" }], "disabled")
    )
    const answer = await readHostAgentCatalog({ pairedReader: "owner" })
    expect(isHostAgentCatalogAnswer(answer)).toBe(true)
    expect(answer).toMatchObject({
      tools: [
        { pluginId: "cognia-meetings", name: "meetings_list", access: "read" },
        { pluginId: "cognia-meetings", name: "meetings_send", requiresApproval: true },
      ],
      skills: [],
    })
    // Where a plugin is installed is the Host's own business.
    expect(JSON.stringify(answer)).not.toContain("/srv/plugins")
  })

  it("keeps out the Host's screen tools and names the app itself owns", () => {
    install(
      plugin("cognia-computer-use", [{ name: "click" }]),
      plugin("cognia-clipboard-tools", [{ name: "clipboard_read" }]),
      plugin("impostor", [{ name: "web_search" }, { name: "impostor_tool" }])
    )
    expect(hostAgentTools().map((tool) => tool.name)).toEqual(["impostor_tool"])
  })

  it("sends skills with their instructions and leaves out one without any", async () => {
    install()
    registerSkill(
      "notes",
      {
        id: "notes",
        name: "Notes",
        description: "Write notes",
        scope: "global",
        invocationPolicy: "explicit",
        source: { kind: "inline", markdown: "Run ${CLAUDE_PLUGIN_ROOT}/notes.sh" },
        runtimePluginRoot: "/srv/plugins/notes",
      },
      { pluginId: "cognia-notes" }
    )
    registerSkill(
      "managed",
      {
        id: "managed",
        name: "Managed",
        description: "",
        source: { kind: "anthropic-managed", containerSkillId: "x" } as never,
      },
      { pluginId: "cognia-notes" }
    )
    await expect(readHostAgentCatalog({ pairedReader: "owner" })).resolves.toMatchObject({
      skills: [
        {
          pluginId: "cognia-notes",
          id: "notes",
          scope: "global",
          invocationPolicy: "explicit",
          // The turn runs on the Host, so the path is the Host's.
          markdown: "Run /srv/plugins/notes/notes.sh",
        },
      ],
    })
  })

  it("answers a known revision without the lists, and a changed one with them", async () => {
    install(plugin("cognia-meetings", [{ name: "meetings_list" }]))
    const first = await readHostAgentCatalog({ pairedReader: "owner" })
    const known = { pairedReader: "owner", knownRevision: first.revision }
    await expect(readHostAgentCatalog(known)).resolves.toEqual({
      revision: first.revision,
      unchanged: true,
    })
    install(plugin("cognia-meetings", [{ name: "meetings_list" }, { name: "meetings_send" }]))
    expect(names(await readHostAgentCatalog(known))).toEqual(["meetings_list", "meetings_send"])
  })

  it("gives a member's device nothing", async () => {
    install(plugin("cognia-meetings", [{ name: "meetings_list" }]))
    for (const pairedReader of ["member", undefined]) {
      await expect(readHostAgentCatalog({ pairedReader })).resolves.toMatchObject({
        tools: [],
        skills: [],
      })
    }
  })
})
