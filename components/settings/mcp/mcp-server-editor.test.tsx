/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"
import { McpServerEditor } from "./mcp-server-editor"
import type { McpEditorInitial } from "./mcp-server-utils"

const base: McpEditorInitial = {
  name: "github",
  transport: "stdio",
  config: { command: "npx", args: ["-y", "server-github"], env: { TOKEN: "t" } },
  enabled: true,
  appsEnabled: {},
  disallowedTools: ["browser_run_code_unsafe"],
}

beforeEach(() => {
  ;(toast.error as jest.Mock).mockReset()
})

describe("McpServerEditor", () => {
  it("hydrates the form from the initial server", () => {
    render(<McpServerEditor initial={base} onCancel={jest.fn()} onSave={jest.fn()} />)
    expect(screen.getByDisplayValue("github")).toBeInTheDocument()
    expect(screen.getByDisplayValue("npx")).toBeInTheDocument()
    // env rows hydrate into the KvEditor inputs
    expect(screen.getByDisplayValue("TOKEN")).toBeInTheDocument()
  })

  it("wires placeholders to i18n keys (no hard-coded examples)", () => {
    render(
      <McpServerEditor initial={{ ...base, name: "" }} onCancel={jest.fn()} onSave={jest.fn()} />
    )
    expect(screen.getByPlaceholderText("placeholderName")).toBeInTheDocument()
    expect(screen.getByPlaceholderText("placeholderCommand")).toBeInTheDocument()
    expect(screen.getByPlaceholderText("placeholderArgs")).toBeInTheDocument()
  })

  it("rejects an empty name", async () => {
    const onSave = jest.fn()
    render(<McpServerEditor initial={{ ...base, name: "" }} onCancel={jest.fn()} onSave={onSave} />)
    fireEvent.click(screen.getByText("save"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("nameRequired"))
    expect(onSave).not.toHaveBeenCalled()
  })

  it("builds a clean stdio config on save", async () => {
    const onSave = jest.fn().mockResolvedValue(undefined)
    render(<McpServerEditor initial={base} onCancel={jest.fn()} onSave={onSave} />)
    fireEvent.click(screen.getByText("save"))
    await waitFor(() => expect(onSave).toHaveBeenCalled())
    const arg = onSave.mock.calls[0][0]
    expect(arg.name).toBe("github")
    expect(arg.transport).toBe("stdio")
    expect(arg.config.command).toBe("npx")
    expect(arg.config.env).toEqual({ TOKEN: "t" })
    expect(arg.disallowedTools).toEqual(["browser_run_code_unsafe"])
  })

  it("carries the existing deny rules through a config edit untouched", async () => {
    const onSave = jest.fn().mockResolvedValue(undefined)
    render(<McpServerEditor initial={base} onCancel={jest.fn()} onSave={onSave} />)
    // Deny rules are edited in the Tools card (which needs the discovered tool
    // list); this form must never be a second, blank source of truth for them.
    expect(screen.queryByLabelText("disallowedTools")).toBeNull()
    fireEvent.change(screen.getByDisplayValue("npx"), { target: { value: "pnpx" } })
    fireEvent.click(screen.getByText("save"))
    await waitFor(() => expect(onSave).toHaveBeenCalled())
    expect(onSave.mock.calls[0][0].config.command).toBe("pnpx")
    expect(onSave.mock.calls[0][0].disallowedTools).toEqual(["browser_run_code_unsafe"])
  })

  it("calls onCancel", () => {
    const onCancel = jest.fn()
    render(<McpServerEditor initial={base} onCancel={onCancel} onSave={jest.fn()} />)
    fireEvent.click(screen.getByText("cancel"))
    expect(onCancel).toHaveBeenCalled()
  })

  it("toggles to JSON view and back", () => {
    render(<McpServerEditor initial={base} onCancel={jest.fn()} onSave={jest.fn()} />)
    fireEvent.click(screen.getByText("showJson"))
    // Now a JSON textarea should hold the serialized config.
    expect(screen.getByDisplayValue(/"command": "npx"/)).toBeInTheDocument()
    fireEvent.click(screen.getByText("showForm"))
    expect(screen.getByDisplayValue("npx")).toBeInTheDocument()
  })

  it("surfaces an error when reverting invalid JSON to the form", async () => {
    render(<McpServerEditor initial={base} onCancel={jest.fn()} onSave={jest.fn()} />)
    fireEvent.click(screen.getByText("showJson"))
    const ta = screen.getByDisplayValue(/"command": "npx"/)
    fireEvent.change(ta, { target: { value: "{ not json" } })
    fireEvent.click(screen.getByText("showForm"))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("jsonRevertFailed"))
    )
  })

  it("rejects invalid JSON on save", async () => {
    render(<McpServerEditor initial={base} onCancel={jest.fn()} onSave={jest.fn()} />)
    fireEvent.click(screen.getByText("showJson"))
    fireEvent.change(screen.getByDisplayValue(/"command": "npx"/), { target: { value: "{bad" } })
    fireEvent.click(screen.getByText("save"))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("invalidJson"))
    )
  })

  it("rejects non-object JSON without losing the draft or saving it", () => {
    const onSave = jest.fn()
    render(<McpServerEditor initial={base} onCancel={jest.fn()} onSave={onSave} />)
    fireEvent.click(screen.getByRole("button", { name: "showJson" }))
    const json = screen.getByRole("textbox", { name: "config" })
    fireEvent.change(json, { target: { value: "[]" } })
    fireEvent.click(screen.getByRole("button", { name: "showForm" }))
    expect(json).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    expect(onSave).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith("configObjectRequired")
  })

  const httpBase: McpEditorInitial = {
    name: "remote",
    transport: "http",
    config: { url: "https://x/mcp", headers: { Authorization: "Bearer y" } },
    enabled: true,
    appsEnabled: {},
    disallowedTools: [],
  }

  const scoped: McpEditorInitial = {
    ...httpBase,
    config: {
      url: "https://x/mcp",
      scope: "treg:catalog",
      timeout: 1500,
      headers: { Authorization: { secretRef: "mcp/x/headers/Authorization" } },
    },
  }

  it("keeps the configured OAuth scope, extra options and credential references on rename", async () => {
    const onSave = jest.fn()
    render(<McpServerEditor initial={scoped} onCancel={jest.fn()} onSave={onSave} />)
    fireEvent.change(screen.getByDisplayValue("remote"), { target: { value: "renamed" } })
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({ name: "renamed", config: scoped.config })
      )
    )
  })

  it("honors JSON additions and removals after returning to the form", async () => {
    const onSave = jest.fn()
    render(<McpServerEditor initial={scoped} onCancel={jest.fn()} onSave={onSave} />)
    fireEvent.click(screen.getByRole("button", { name: "showJson" }))
    const json = screen.getByRole("textbox", { name: "config" }) as HTMLTextAreaElement
    expect(JSON.parse(json.value)).toEqual(scoped.config)
    const updated = { url: "https://x/new", scopes: ["read"], alwaysLoad: true }
    fireEvent.change(json, { target: { value: JSON.stringify(updated) } })
    fireEvent.click(screen.getByRole("button", { name: "showForm" }))
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ config: updated }))
    )
  })

  it("does not carry remote JSON into a stdio draft when the transport changes", async () => {
    const user = userEvent.setup()
    const onSave = jest.fn()
    render(<McpServerEditor initial={scoped} onCancel={jest.fn()} onSave={onSave} />)
    await user.click(screen.getByRole("button", { name: "showJson" }))
    await user.click(screen.getByRole("combobox"))
    await user.click(screen.getByRole("option", { name: "stdio" }))
    expect(screen.getByPlaceholderText("placeholderCommand")).toHaveValue("")
    await user.type(screen.getByPlaceholderText("placeholderCommand"), "node")
    await user.click(screen.getByRole("button", { name: "save" }))
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ transport: "stdio", config: { command: "node" } })
    )
  })

  it("keeps cwd, secret arguments and env references on unrelated stdio edits", async () => {
    const config = {
      command: "node",
      cwd: "/project",
      args: ["--token", { secretRef: "mcp/x/args/1" }],
      env: { TOKEN: { secretRef: "mcp/x/env/TOKEN" } },
    }
    const onSave = jest.fn()
    render(<McpServerEditor initial={{ ...base, config }} onCancel={jest.fn()} onSave={onSave} />)
    fireEvent.change(screen.getByDisplayValue("node"), { target: { value: "nodejs" } })
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({ config: { ...config, command: "nodejs" } })
      )
    )
  })

  it("hydrates and saves an http server with headers", async () => {
    const onSave = jest.fn().mockResolvedValue(undefined)
    render(<McpServerEditor initial={httpBase} onCancel={jest.fn()} onSave={onSave} />)
    expect(screen.getByDisplayValue("https://x/mcp")).toBeInTheDocument()
    expect(screen.getByDisplayValue("Authorization")).toBeInTheDocument()
    fireEvent.click(screen.getByText("save"))
    await waitFor(() => expect(onSave).toHaveBeenCalled())
    const arg = onSave.mock.calls[0][0]
    expect(arg.transport).toBe("http")
    expect(arg.config).toEqual({ url: "https://x/mcp", headers: { Authorization: "Bearer y" } })
  })

  it("requires a url for http transport", async () => {
    render(
      <McpServerEditor
        initial={{ ...httpBase, config: {} }}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />
    )
    fireEvent.click(screen.getByText("save"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("urlRequired"))
  })

  it("preserves references when inserting an argument, and honors removing all env rows", async () => {
    const ref = { secretRef: "mcp/x/args/1" }
    const initial = { ...base, config: { ...base.config, args: ["--token", ref] } }
    const onSave = jest.fn()
    render(<McpServerEditor initial={initial} onCancel={jest.fn()} onSave={onSave} />)
    const args = screen.getByPlaceholderText("placeholderArgs") as HTMLTextAreaElement
    fireEvent.change(args, { target: { value: `run\n${args.value}` } })
    fireEvent.click(screen.getByRole("button", { name: "kvRemove" }))
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({ config: { command: "npx", args: ["run", "--token", ref] } })
      )
    )
  })

  it("edits a single header without rewriting the other references or scope", async () => {
    const config = {
      ...scoped.config,
      url: { secretRef: "mcp/x/url" },
      headers: { ...scoped.config.headers, Accept: "text/plain" },
    }
    const onSave = jest.fn()
    render(<McpServerEditor initial={{ ...scoped, config }} onCancel={jest.fn()} onSave={onSave} />)
    fireEvent.change(screen.getByDisplayValue("text/plain"), {
      target: { value: "application/json" },
    })
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          config: { ...config, headers: { ...config.headers, Accept: "application/json" } },
        })
      )
    )
  })

  it("requires a command for stdio transport", async () => {
    render(
      <McpServerEditor
        initial={{ ...base, config: { args: [] } }}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />
    )
    fireEvent.click(screen.getByText("save"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("commandRequired"))
  })

  it("saves displayName, OAuth scope, and validated CIMD clientMetadataUrl cleanly", async () => {
    const onSave = jest.fn().mockResolvedValue(undefined)
    render(
      <McpServerEditor
        initial={{
          name: "remote-api",
          transport: "http",
          config: { url: "https://api.example.com/mcp" },
          enabled: true,
          appsEnabled: {},
          disallowedTools: [],
        }}
        onCancel={jest.fn()}
        onSave={onSave}
      />
    )
    fireEvent.change(screen.getByPlaceholderText("placeholderDisplayName"), {
      target: { value: "  Remote API  " },
    })
    fireEvent.change(screen.getByPlaceholderText("placeholderOAuthScope"), {
      target: { value: "  read:repo write:issues  " },
    })
    fireEvent.change(screen.getByPlaceholderText("placeholderClientMetadataUrl"), {
      target: { value: " https://client.example/.well-known/oauth-client.json " },
    })
    fireEvent.click(screen.getByText("save"))
    await waitFor(() => expect(onSave).toHaveBeenCalled())
    expect(onSave.mock.calls[0][0]).toMatchObject({
      name: "remote-api",
      displayName: "Remote API",
      config: {
        url: "https://api.example.com/mcp",
        scope: "read:repo write:issues",
        clientMetadataUrl: "https://client.example/.well-known/oauth-client.json",
      },
    })
  })

  it("validates namespace characters, HTTP URL format, and HTTPS non-root CIMD URL", async () => {
    const onSave = jest.fn()
    const { rerender } = render(
      <McpServerEditor
        initial={{ ...base, name: "bad name!" }}
        onCancel={jest.fn()}
        onSave={onSave}
      />
    )
    fireEvent.click(screen.getByText("save"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("invalidName"))

    rerender(
      <McpServerEditor
        key="bad-url"
        initial={{
          name: "remote",
          transport: "http",
          config: { url: "not-a-url" },
          enabled: true,
          appsEnabled: {},
          disallowedTools: [],
        }}
        onCancel={jest.fn()}
        onSave={onSave}
      />
    )
    fireEvent.click(screen.getByText("save"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("invalidUrl"))

    rerender(
      <McpServerEditor
        key="bad-cimd"
        initial={{
          name: "remote",
          transport: "http",
          config: {
            url: "https://api.example.com/mcp",
            clientMetadataUrl: "http://insecure.example/meta.json",
          },
          enabled: true,
          appsEnabled: {},
          disallowedTools: [],
        }}
        onCancel={jest.fn()}
        onSave={onSave}
      />
    )
    fireEvent.click(screen.getByText("save"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("invalidClientMetadataUrl"))
    expect(onSave).not.toHaveBeenCalled()
  })
})
