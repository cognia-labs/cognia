import type { Character, ChatSession } from "@cognia/agent-config-types"

import { listLiveVoiceReadTools, runLiveVoiceReadTool } from "./read-tools"

let remote = false
let runsHere = true
let session: Partial<ChatSession> | undefined
let character: Partial<Character> | undefined
let toolFilter: unknown
let manifest: Record<string, unknown>[] = []
const allowsOcr = jest.fn(async (..._args: unknown[]) => true)
const exec = jest.fn(async (_request: Record<string, unknown>) => ({ result: "found" }))

jest.mock("@/lib/tauri/transport-routing", () => ({ isRemoteHostActive: () => remote }))
jest.mock("@/lib/plugin/persistent-processes/place", () => ({
  sessionRunsHere: async () => runsHere,
}))
jest.mock("@/lib/db/sessions", () => ({ getSession: async () => session }))
jest.mock("@/lib/db/characters", () => ({ resolveCharacterById: async () => character }))
jest.mock("@/lib/db/settings", () => ({ getSettings: async () => ({ toolFilter }) }))
jest.mock("@/lib/plugin/bridge/sidecar-tools-bridge", () => ({
  buildPluginToolsManifest: () => manifest,
}))
jest.mock("@/lib/claude/ocr-tool-gate", () => ({
  allowsOcrToolCall: (...args: unknown[]) => allowsOcr(...args),
}))
jest.mock("@/lib/plugin/bridge/agent-tool-dispatch", () => ({
  handlePluginToolExec: (request: Record<string, unknown>) => exec(request),
}))
jest.mock("@/lib/modules/generated/tools", () => ({
  MODULE_TOOLS: [
    {
      module: "crate",
      stage: "stable",
      declare: {
        crate_list: { consent: "allow", effect: "read", precedence: "fallback" },
        crate_wait: {
          consent: "allow",
          effect: "read",
          precedence: "fallback",
          cancellable: false,
        },
        crate_tidy: { consent: "ask", effect: "write", precedence: "fallback" },
        crate_share: { consent: "per-call", effect: "read", precedence: "fallback" },
        crate_keys: { consent: "allow", effect: "read", precedence: "fallback", secrets: true },
      },
      load: async () => ({}),
    },
  ],
}))

const tool = (name: string, access?: string) => ({
  name,
  description: name,
  jsonSchema: {},
  pluginId: "notes",
  ...(access ? { access } : {}),
})

const STANDARD: NonNullable<ChatSession["composition"]> = {
  presetId: "standard",
  authority: "default",
  toolPresentation: "native",
  orchestration: "direct",
}

const offered = async () => (await listLiveVoiceReadTools("s1")).map(({ name }) => name)

const call = (name: string) =>
  runLiveVoiceReadTool({
    sessionId: "s1",
    callId: "c1",
    name,
    args: { q: "tea" },
    signal: new AbortController().signal,
  })

beforeEach(() => {
  jest.clearAllMocks()
  remote = false
  runsHere = true
  session = { id: "s1", characterId: "agent" }
  character = {}
  toolFilter = undefined
  manifest = [tool("search_notes", "read"), tool("read_notes", "read")]
})

describe("listLiveVoiceReadTools", () => {
  it("offers only what says that it reads and can be stopped", async () => {
    manifest = [
      tool("search_notes", "read"),
      tool("save_note", "write"),
      tool("unknown_effect"),
      // A plugin may not answer for a tool of the Host.
      tool("web_search", "read"),
      tool("ask_user"),
      tool("crate_list"),
      tool("crate_wait", "read"),
      tool("crate_tidy", "read"),
    ]
    await expect(offered()).resolves.toEqual(["search_notes", "crate_list"])
  })

  it("leaves out what asks a person each time or reads secrets, even when it only reads", async () => {
    manifest = [
      tool("search_notes", "read"),
      { ...tool("upload_note", "read"), requiresApproval: true },
      tool("crate_share", "read"),
      tool("crate_keys", "read"),
    ]
    await expect(offered()).resolves.toEqual(["search_notes"])
  })

  it("keeps to the limits of the conversation's agent", async () => {
    character = { allowedTools: ["mcp__cognia-plugin-tools__search_notes"] }
    await expect(offered()).resolves.toEqual(["search_notes"])
    character = { disallowedTools: ["search_notes"] }
    await expect(offered()).resolves.toEqual(["read_notes"])
    character = { disablePluginTools: true }
    await expect(offered()).resolves.toEqual([])
  })

  it("takes the filter of the conversation before the agent's and the app's", async () => {
    toolFilter = { mode: "allow", tools: ["read_notes"] }
    await expect(offered()).resolves.toEqual(["read_notes"])
    character = { toolFilter: { mode: "deny", tools: ["read_notes"] } }
    await expect(offered()).resolves.toEqual(["search_notes"])
    session = { ...session, toolFilter: { mode: "all" } }
    await expect(offered()).resolves.toEqual(["search_notes", "read_notes"])
  })

  it("offers nothing where the list of tools is fixed", async () => {
    session = { id: "s1", kind: "workflow-editor" }
    await expect(offered()).resolves.toEqual([])
    session = { id: "s1", composition: { ...STANDARD, presetId: "minimal" } }
    await expect(offered()).resolves.toEqual([])
    session = { id: "s1", composition: STANDARD }
    await expect(offered()).resolves.toEqual(["search_notes", "read_notes"])
  })

  it("offers nothing for a conversation that works elsewhere or is gone", async () => {
    runsHere = false
    await expect(offered()).resolves.toEqual([])
    runsHere = true
    remote = true
    await expect(offered()).resolves.toEqual([])
    remote = false
    session = undefined
    await expect(offered()).resolves.toEqual([])
  })
})

describe("runLiveVoiceReadTool", () => {
  it("runs a tool as a call outside of any turn", async () => {
    await expect(call("search_notes")).resolves.toMatchObject({ result: "found" })
    expect(exec).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "s1",
        toolUseId: "c1",
        name: "search_notes",
        args: { q: "tea" },
        outsideTurn: true,
        abortSignal: expect.any(AbortSignal),
      })
    )
  })

  it("refuses a tool that the conversation lost during the call", async () => {
    await expect(offered()).resolves.toContain("search_notes")
    for (const lose of [
      () => (runsHere = false),
      () => (character = { disallowedTools: ["search_notes"] }),
      () => (manifest = [tool("search_notes", "write")]),
      () => allowsOcr.mockResolvedValueOnce(false),
    ]) {
      runsHere = true
      character = {}
      manifest = [tool("search_notes", "read")]
      lose()
      await expect(call("search_notes")).resolves.toEqual({
        error: expect.stringContaining("no longer available"),
      })
    }
    expect(exec).not.toHaveBeenCalled()
  })
})
