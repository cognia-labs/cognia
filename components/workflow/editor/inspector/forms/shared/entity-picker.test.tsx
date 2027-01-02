/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import {
  EntityPicker,
  KnowledgeBaseMultiPicker,
  McpServerMultiPicker,
  McpToolPicker,
  GroupChatPicker,
  ModelPicker,
  SquadPicker,
  ToolPicker,
} from "./entity-picker"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { discoverMcpServerViaSidecar } from "@/lib/mcp/discovery"

// Resolve each live query once, like Dexie does for a table nobody writes to
// during the test — the pickers only render what the query yields.
jest.mock("dexie-react-hooks", () => {
  const React = jest.requireActual<typeof import("react")>("react")
  return {
    useLiveQuery: <T,>(query: () => Promise<T> | T, deps: unknown[] = []) => {
      const [value, setValue] = React.useState<T | undefined>(undefined)
      React.useEffect(() => {
        let alive = true
        void Promise.resolve(query()).then((next) => {
          if (alive) setValue(next)
        })
        return () => {
          alive = false
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, deps)
      return value
    },
  }
})

const getMcpServerMock = jest.fn()
jest.mock("@/lib/db/characters", () => ({ listCharacters: jest.fn(async () => []) }))
jest.mock("@/lib/db/teams", () => ({
  listTeams: jest.fn(async () => [{ id: "team_1", name: "Alpha" }]),
}))
jest.mock("@/lib/db/skills", () => ({ listSkills: jest.fn(async () => []) }))
jest.mock("@/lib/db/mcp-servers", () => ({
  listMcpServers: jest.fn(async () => [{ id: "srv-1", name: "GitHub" }, { id: "srv-2" }]),
  getMcpServer: (...a: unknown[]) => getMcpServerMock(...a),
}))
jest.mock("@/lib/db/workflows", () => ({ listWorkflows: jest.fn(async () => []) }))
jest.mock("@/lib/db/twins", () => ({ listTwins: jest.fn(async () => []) }))
jest.mock("@/lib/db/knowledge-bases", () => ({
  listKnowledgeBases: jest.fn(async () => [{ id: "kb-1", name: "Product docs" }]),
}))
jest.mock("@/lib/mcp/discovery", () => ({ discoverMcpServerViaSidecar: jest.fn() }))
// The Squad picker reads the squads module's `squad-directory` port.
const mockSquadDirectory: { current: unknown } = { current: undefined }
jest.mock("@/hooks/modules/use-port", () => ({ usePort: () => mockSquadDirectory.current }))
jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn(() => true) }))
jest.mock("@/lib/settings/builtin-tools", () => ({ listBuiltinTools: () => [] }))
jest.mock("@/lib/agent/builtin-catalog/projection", () => ({
  resolveDispatchableSubagents: () => [],
}))
jest.mock("@/stores/agent/external-agent-store", () => ({
  useExternalAgentStore: (selector: (s: unknown) => unknown) => selector({ agents: {} }),
}))
import enMessages from "@/i18n/messages/en.json"
import { isTauri } from "@/lib/tauri"
import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import { useSettingsStore } from "@/stores/settings"
const isTauriMock = isTauri as jest.Mock

const messages = {
  workflows: {
    forms: {
      pickers: {
        squad: "Select a Squad",
        groupChat: "Select a group chat",
        none: "None",
        noResults: "No matches",
        useExpression: "Use expression",
        usePicker: "Pick from list",
      },
      mcpInvokeTool: {
        toolName: {
          placeholder: "search_repos",
          loading: "Discovering tools…",
          probeError: "Couldn't reach the server — type the tool name.",
          empty: "No tools discovered — type the tool name.",
        },
      },
    },
  },
}

function wrap(ui: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>
  )
}

const OPTIONS = [
  { value: "a", label: "Alpha" },
  { value: "b", label: "Beta" },
]

describe("EntityPicker", () => {
  it("renders the combobox with the placeholder when nothing is selected", () => {
    wrap(
      <EntityPicker
        id="ep"
        value=""
        onChange={jest.fn()}
        options={OPTIONS}
        placeholder="Pick one"
      />
    )
    expect(screen.getByLabelText("Pick one")).toBeInTheDocument()
  })

  it("shows the selected option's label, not its raw id", () => {
    wrap(
      <EntityPicker
        id="ep"
        value="b"
        onChange={jest.fn()}
        options={OPTIONS}
        placeholder="Pick one"
      />
    )
    expect(screen.getByLabelText("Pick one")).toHaveDisplayValue("Beta")
  })

  it("shows the label once the options arrive, and an unlisted id as it is", () => {
    const picker = (options: typeof OPTIONS) => (
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <EntityPicker
          id="ep"
          value="b"
          onChange={jest.fn()}
          options={options}
          placeholder="Pick one"
        />
      </NextIntlClientProvider>
    )
    const { rerender } = render(picker([]))
    expect(screen.getByLabelText("Pick one")).toHaveDisplayValue("b")
    rerender(picker(OPTIONS))
    expect(screen.getByLabelText("Pick one")).toHaveDisplayValue("Beta")
  })

  it("narrows the list to what is typed and returns the picked id", async () => {
    const onChange = jest.fn()
    wrap(
      <EntityPicker
        id="ep"
        value=""
        onChange={onChange}
        options={OPTIONS}
        placeholder="Pick one"
        allowEmpty
      />
    )
    const user = userEvent.setup()
    await user.click(screen.getByLabelText("Pick one"))
    expect((await screen.findAllByRole("option")).map((row) => row.textContent)).toEqual([
      "None",
      "Alpha",
      "Beta",
    ])
    await user.type(screen.getByLabelText("Pick one"), "bet")
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1))
    await user.click(screen.getByRole("option", { name: "Beta" }))
    expect(onChange).toHaveBeenLastCalledWith("b")
  })

  it("toggles into expression mode and edits a raw value", () => {
    const onChange = jest.fn()
    wrap(
      <EntityPicker
        id="ep"
        value=""
        onChange={onChange}
        options={OPTIONS}
        placeholder="Pick one"
        allowExpression
      />
    )
    fireEvent.click(screen.getByTestId("ep-use-expression"))
    const input = screen.getByLabelText("Pick one")
    fireEvent.change(input, { target: { value: "{{ $node['x'].out.id }}" } })
    expect(onChange).toHaveBeenCalledWith("{{ $node['x'].out.id }}")
    // And we can switch back to the picker.
    fireEvent.click(screen.getByTestId("ep-use-picker"))
    expect(screen.queryByTestId("ep-use-picker")).not.toBeInTheDocument()
  })

  it("starts in expression mode when the value already holds an expression", () => {
    wrap(
      <EntityPicker
        id="ep"
        value="{{ $vars.team }}"
        onChange={jest.fn()}
        options={OPTIONS}
        placeholder="Pick one"
        allowExpression
      />
    )
    // Manual mode renders a font-mono Input pre-filled with the expression.
    expect(screen.getByDisplayValue("{{ $vars.team }}")).toBeInTheDocument()
    expect(screen.getByTestId("ep-use-picker")).toBeInTheDocument()
  })

  it("does not offer the expression toggle when allowExpression is false", () => {
    wrap(<EntityPicker id="ep" value="" onChange={jest.fn()} options={OPTIONS} />)
    expect(screen.queryByTestId("ep-use-expression")).not.toBeInTheDocument()
  })
})

describe("entity wrappers", () => {
  it("GroupChatPicker lists the group chats from Dexie", async () => {
    wrap(<GroupChatPicker id="gp" value="team_1" onChange={jest.fn()} />)
    const input = await screen.findByLabelText("Select a group chat")
    await waitFor(() => expect(input).toHaveDisplayValue("Alpha"))
  })

  it("SquadPicker lists the Squads the squad-directory port gives", () => {
    const listeners = new Set<() => void>()
    // The port hands back the same array until the Squads change.
    const squads = [{ id: "sq-1", name: "Release" }]
    mockSquadDirectory.current = {
      list: () => squads,
      subscribe: (onChange: () => void) => {
        listeners.add(onChange)
        return () => listeners.delete(onChange)
      },
    }
    wrap(<SquadPicker id="sp" value="sq-1" onChange={jest.fn()} />)
    expect(screen.getByLabelText("Select a Squad")).toHaveDisplayValue("Release")
    expect(listeners.size).toBe(1)
  })

  it("SquadPicker offers no rows without a squad-directory provider, and never the group chats", () => {
    mockSquadDirectory.current = null
    wrap(<SquadPicker id="sp" value="team_1" onChange={jest.fn()} />)
    const input = screen.getByLabelText("Select a Squad")
    expect(input).not.toHaveDisplayValue("Alpha")
    // The field still takes an expression.
    expect(screen.getByTestId("sp-use-expression")).toBeInTheDocument()
  })

  it("McpServerMultiPicker labels selected servers by name, falling back to the id", async () => {
    wrap(<McpServerMultiPicker id="mp" value={["srv-1", "srv-2"]} onChange={jest.fn()} />)
    expect(await screen.findByText("GitHub")).toBeInTheDocument()
    expect(screen.getByText("srv-2")).toBeInTheDocument()
  })

  it("KnowledgeBaseMultiPicker labels selected knowledge bases by name", async () => {
    wrap(<KnowledgeBaseMultiPicker id="kp" value={["kb-1"]} onChange={jest.fn()} />)
    expect(await screen.findByText("Product docs")).toBeInTheDocument()
  })

  it("ToolPicker shows the caller's empty hint instead of the unrestricted one", () => {
    wrap(<ToolPicker id="tl" value={[]} onChange={jest.fn()} emptyHint="Nothing denied." />)
    expect(screen.getByText("Nothing denied.")).toBeInTheDocument()
  })
})

describe("McpToolPicker", () => {
  beforeEach(() => {
    isTauriMock.mockReturnValue(true)
    getMcpServerMock.mockReset()
  })

  it("probes the selected server's tools and offers them as options", async () => {
    getMcpServerMock.mockResolvedValue({
      id: "srv1",
      name: "S",
      transport: "http",
      config: { url: "https://x/mcp" },
      enabled: true,
    })
    const probe = jest.fn(async () => ({
      ok: true,
      toolCount: 1,
      tools: [{ name: "search_repos" }],
      durationMs: 1,
    }))
    wrap(
      <McpToolPicker id="mt" serverId="srv1" value="" onChange={jest.fn()} probe={probe as never} />
    )
    // The probe receives the complete stored definition; secret resolution is
    // owned by the feature-call wrapper immediately before sidecar dispatch.
    await waitFor(() =>
      expect(probe).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "srv1",
          transport: "http",
          config: { url: "https://x/mcp" },
        })
      )
    )
  })

  it("signs in as the person who opened the picker (M07)", async () => {
    const saved = { id: "srv1", name: "S", transport: "http", config: {}, enabled: true }
    getMcpServerMock.mockResolvedValue(saved)
    const discover = jest.mocked(discoverMcpServerViaSidecar)
    discover.mockResolvedValue({ ok: true, tools: [] } as never)
    wrap(<McpToolPicker id="mt" serverId="srv1" value="" onChange={jest.fn()} />)
    await waitFor(() =>
      expect(discover).toHaveBeenCalledWith(saved, undefined, {
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
      })
    )
  })

  it("shows the empty hint and stays free-text when the probe finds no tools", async () => {
    getMcpServerMock.mockResolvedValue({
      id: "srv1",
      name: "S",
      transport: "http",
      config: { url: "https://x/mcp" },
      enabled: true,
    })
    const probe = jest.fn(async () => ({ ok: true, toolCount: 0, tools: [], durationMs: 1 }))
    wrap(
      <McpToolPicker id="mt" serverId="srv1" value="" onChange={jest.fn()} probe={probe as never} />
    )
    expect(await screen.findByTestId("mcp-tool-empty")).toBeInTheDocument()
  })

  it("surfaces a probe error and keeps free-text entry reachable", async () => {
    getMcpServerMock.mockResolvedValue({
      id: "srv1",
      name: "S",
      transport: "stdio",
      config: { command: "x" },
      enabled: true,
    })
    const probe = jest.fn(async () => ({
      ok: false,
      toolCount: 0,
      tools: [],
      error: "spawn failed",
      durationMs: 1,
    }))
    wrap(
      <McpToolPicker
        id="mt"
        serverId="srv1"
        value="foo"
        onChange={jest.fn()}
        probe={probe as never}
      />
    )
    expect(await screen.findByTestId("mcp-tool-error")).toBeInTheDocument()
    // The expression/free-text toggle is available as the fallback.
    expect(screen.getByTestId("mt-use-expression")).toBeInTheDocument()
  })

  it("does not probe in web mode (isTauri false)", async () => {
    isTauriMock.mockReturnValue(false)
    getMcpServerMock.mockResolvedValue({
      id: "srv1",
      name: "S",
      transport: "http",
      config: { url: "https://x" },
      enabled: true,
    })
    const probe = jest.fn()
    wrap(
      <McpToolPicker id="mt" serverId="srv1" value="" onChange={jest.fn()} probe={probe as never} />
    )
    // Yield a tick for the effect.
    await screen.findByTestId("mt-use-expression")
    expect(probe).not.toHaveBeenCalled()
  })
})

describe("ModelPicker", () => {
  mountWindowedRows()
  const strings = enMessages.workflows.forms.pickers
  const onChange = jest.fn()
  const show = (props: Partial<React.ComponentProps<typeof ModelPicker>> = {}) =>
    render(
      <NextIntlClientProvider locale="en" messages={enMessages} timeZone="UTC">
        <ModelPicker id="m" model="" provider="" onChange={onChange} {...props} />
      </NextIntlClientProvider>
    )
  const trigger = () => screen.getByRole("button", { name: new RegExp(`^${strings.model}`) })

  beforeEach(() => {
    onChange.mockClear()
    useSettingsStore.setState({
      settings: {
        providerSettings: { anthropic: { providerId: "anthropic", enabled: false } },
        customProviders: [
          {
            id: "gw",
            name: "Gateway",
            baseURL: "https://gw.example/v1",
            apiKey: "",
            enabled: true,
            models: ["alpha"],
          },
        ],
      } as never,
    })
  })
  afterEach(() => act(() => useSettingsStore.setState({ settings: undefined as never })))

  it("reports a picked model together with its provider", () => {
    show({ bringsOwnKey: true })
    fireEvent.click(trigger())
    fireEvent.click(screen.getByText("alpha"))
    expect(onChange).toHaveBeenCalledWith("alpha", "gw")
  })

  it("offers a provider without a key only to a step that brings its own", () => {
    show()
    fireEvent.click(trigger())
    fireEvent.click(screen.getByText("alpha"))
    expect(onChange).not.toHaveBeenCalled()
  })

  it("empties the model and the provider together", () => {
    show({ model: "alpha", provider: "gw" })
    fireEvent.click(trigger())
    fireEvent.click(screen.getByRole("option", { name: strings.modelDefault }))
    expect(onChange).toHaveBeenCalledWith("", "")
  })

  it("names what the model is for, and keeps a required one from being emptied", () => {
    show({ label: "Judge", emptyLabel: "Choose one", required: true })
    fireEvent.click(screen.getByRole("button", { name: "Judge: Choose one" }))
    expect(screen.getByRole("option", { name: /alpha/ })).toBeInTheDocument()
    expect(screen.queryByRole("option", { name: "Choose one" })).not.toBeInTheDocument()
  })

  it("edits an expression as text and leaves the provider alone", () => {
    show({ model: "{{ $json.model }}" })
    const field = screen.getByRole("textbox")
    expect(field).toHaveValue("{{ $json.model }}")
    fireEvent.change(field, { target: { value: "{{ $json.other }}" } })
    expect(onChange).toHaveBeenLastCalledWith("{{ $json.other }}")
  })
})
