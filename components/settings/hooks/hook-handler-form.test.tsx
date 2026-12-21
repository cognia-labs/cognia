/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"
import type { HookHandler } from "@/lib/ai/agent/execution/hooks/types"
import { emptyHandlerForType, HookHandlerForm, validateHandler } from "./hook-handler-form"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

// The command field now renders the shared CodeMirror `LightCodeEditor`, which
// needs jsdom DOM-measurement shims to mount. Swap it for a plain textarea that
// honours the same `value` / `onChange(string)` / `data-testid` contract so the
// form's own logic (not CM internals) is what these tests exercise.
jest.mock("@/components/editor/light-code-editor", () => ({
  LightCodeEditor: ({
    value,
    onChange,
    "data-testid": testId,
    "aria-label": ariaLabel,
  }: {
    value: string
    onChange: (next: string) => void
    "data-testid"?: string
    "aria-label"?: string
  }) => (
    <textarea
      data-testid={testId}
      aria-label={ariaLabel}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}))

describe("HookHandlerForm", () => {
  it.each([
    [{ type: "command" }, "commandRequired"],
    [{ type: "agent" }, "promptRequired"],
    [{ type: "prompt" }, "promptRequired"],
    [{ type: "mcp_tool", server: "one" }, "toolRequired"],
    [{ type: "mcp_tool" }, "serverRequired"],
    [{ type: "plugin" }, "pluginIdRequired"],
    [{ type: "plugin", pluginId: "one" }, "hookIdRequired"],
    [{ type: "http" }, "urlRequired"],
    [{ type: "webhook" }, "urlRequired"],
  ] as const)("shows a missing field for hand-written %j", (raw, expected) => {
    render(<HookHandlerForm value={raw as HookHandler} onChange={jest.fn()} onRemove={jest.fn()} />)
    expect(screen.getByRole("alert")).toHaveTextContent(expected)
  })

  it("renders command variant by default with type pill and command textarea", () => {
    const onChange = jest.fn()
    render(
      <HookHandlerForm
        value={{ type: "command", command: "echo hi" }}
        onChange={onChange}
        onRemove={() => undefined}
      />
    )
    const root = screen.getByTestId("hook-handler-form")
    expect(root.dataset.handlerType).toBe("command")
    expect((screen.getByTestId("handler-command") as HTMLTextAreaElement).value).toBe("echo hi")
  })

  it("switching type from command to HTTP creates the canonical handler", () => {
    const onChange = jest.fn()
    render(
      <HookHandlerForm
        value={{ type: "command", command: "x" }}
        onChange={onChange}
        onRemove={() => undefined}
      />
    )
    // Use the underlying hidden select element exposed by data-testid.
    const hiddenSelect = screen
      .getByTestId("handler-type-select")
      .closest("div")!
      .querySelector("button")!
    fireEvent.click(hiddenSelect)
    fireEvent.click(screen.getByText("types.http"))
    expect(onChange).toHaveBeenCalledWith({
      type: "http",
      url: "",
      headers: {},
    })
  })

  it("typing into command textarea emits an updated handler", () => {
    const onChange = jest.fn()
    render(
      <HookHandlerForm
        value={{ type: "command", command: "" }}
        onChange={onChange}
        onRemove={() => undefined}
      />
    )
    fireEvent.change(screen.getByTestId("handler-command"), { target: { value: "ls -la" } })
    expect(onChange).toHaveBeenCalledWith({ type: "command", command: "ls -la" })
  })

  it("toggles the async flag on command handlers on and off", () => {
    const onChange = jest.fn()
    const { rerender } = render(
      <HookHandlerForm
        value={{ type: "command", command: "x" }}
        onChange={onChange}
        onRemove={() => undefined}
      />
    )
    fireEvent.click(screen.getByTestId("handler-async"))
    expect(onChange).toHaveBeenCalledWith({ type: "command", command: "x", async: true })

    onChange.mockClear()
    rerender(
      <HookHandlerForm
        value={{ type: "command", command: "x", async: true }}
        onChange={onChange}
        onRemove={() => undefined}
      />
    )
    fireEvent.click(screen.getByTestId("handler-async"))
    expect(onChange).toHaveBeenCalledWith({ type: "command", command: "x", async: undefined })
  })

  it.each([{ failClosed: true }, { onFailure: "block" }] as const)(
    "restores %j after switching a command back to synchronous execution",
    (policy) => {
      const value = { type: "command" as const, command: "guard", ...policy }
      const onChange = jest.fn()
      const form = (handler: HookHandler) => (
        <HookHandlerForm value={handler} onChange={onChange} onRemove={jest.fn()} />
      )
      const { rerender } = render(form(value))
      fireEvent.click(screen.getByRole("checkbox", { name: "asyncLabel" }))
      const detached = onChange.mock.calls[0][0]
      expect(structuredClone(detached)).toEqual({ type: "command", command: "guard", async: true })
      rerender(form(detached))
      expect(screen.getByRole("checkbox", { name: "failClosedLabel" })).toBeDisabled()
      fireEvent.click(screen.getByRole("checkbox", { name: "asyncLabel" }))
      expect(onChange.mock.calls[1][0]).toEqual(value)
    }
  )

  it("an honoured async flag is not flagged inert", () => {
    render(
      <HookHandlerForm
        value={{ type: "command", command: "x", async: true }}
        onChange={() => undefined}
        onRemove={() => undefined}
      />
    )
    expect(screen.queryByTestId("handler-inert-fields")).toBeNull()
  })

  it("renders webhook variant with URL field and headers editor", () => {
    const onChange = jest.fn()
    const value: HookHandler = {
      type: "webhook",
      url: "https://example.com/hook",
      headers: { "X-Token": "secret" },
    }
    render(<HookHandlerForm value={value} onChange={onChange} onRemove={() => undefined} />)
    expect((screen.getByTestId("handler-url") as HTMLInputElement).value).toBe(
      "https://example.com/hook"
    )
    const keys = screen.getAllByTestId("handler-header-key")
    expect((keys[0] as HTMLInputElement).value).toBe("X-Token")
  })

  it("URL change emits the new url, preserving headers and timeout", () => {
    const onChange = jest.fn()
    const value: HookHandler = {
      type: "webhook",
      url: "",
      headers: { A: "1" },
      timeout: 5,
    }
    render(<HookHandlerForm value={value} onChange={onChange} onRemove={() => undefined} />)
    fireEvent.change(screen.getByTestId("handler-url"), {
      target: { value: "https://hooks.test" },
    })
    expect(onChange).toHaveBeenCalledWith({
      type: "webhook",
      url: "https://hooks.test",
      headers: { A: "1" },
      timeout: 5,
    })
  })

  it("adding a header row expands the headers map with an empty key", () => {
    const onChange = jest.fn()
    render(
      <HookHandlerForm
        value={{ type: "webhook", url: "", headers: {} }}
        onChange={onChange}
        onRemove={() => undefined}
      />
    )
    fireEvent.click(screen.getByTestId("handler-headers-add"))
    expect(onChange).toHaveBeenCalledWith({
      type: "webhook",
      url: "",
      headers: { "": "" },
    })
  })

  it("editing a header key migrates the entry under the new key (preserving order)", () => {
    const onChange = jest.fn()
    render(
      <HookHandlerForm
        value={{ type: "webhook", url: "", headers: { Old: "v" } }}
        onChange={onChange}
        onRemove={() => undefined}
      />
    )
    fireEvent.change(screen.getByTestId("handler-header-key"), { target: { value: "New" } })
    expect(onChange).toHaveBeenCalledWith({
      type: "webhook",
      url: "",
      headers: { New: "v" },
    })
  })

  it("editing a header value updates only the value", () => {
    const onChange = jest.fn()
    render(
      <HookHandlerForm
        value={{ type: "webhook", url: "", headers: { K: "old" } }}
        onChange={onChange}
        onRemove={() => undefined}
      />
    )
    fireEvent.change(screen.getByTestId("handler-header-value"), { target: { value: "new" } })
    expect(onChange).toHaveBeenCalledWith({
      type: "webhook",
      url: "",
      headers: { K: "new" },
    })
  })

  it("removing a header drops the entry", () => {
    const onChange = jest.fn()
    render(
      <HookHandlerForm
        value={{ type: "webhook", url: "", headers: { K: "v", Other: "z" } }}
        onChange={onChange}
        onRemove={() => undefined}
      />
    )
    fireEvent.click(screen.getAllByTestId("handler-header-remove")[0])
    expect(onChange).toHaveBeenCalledWith({
      type: "webhook",
      url: "",
      headers: { Other: "z" },
    })
  })

  it("typing a non-numeric timeout falls back to undefined", () => {
    const onChange = jest.fn()
    render(
      <HookHandlerForm
        value={{ type: "command", command: "x", timeout: 10 }}
        onChange={onChange}
        onRemove={() => undefined}
      />
    )
    fireEvent.change(screen.getByTestId("handler-timeout"), { target: { value: "" } })
    expect(onChange).toHaveBeenCalledWith({ type: "command", command: "x", timeout: undefined })
  })

  it.each([
    [{ type: "command", command: "check" }, 30],
    [{ type: "command", command: "notify", async: true }, 600],
    [{ type: "http", url: "https://example.test" }, 30],
    [{ type: "agent", prompt: "test" }, 600],
    [{ type: "plugin", pluginId: "one", hookId: "check" }, undefined],
  ] as const)("edits %j in seconds with the runner limit", (value, limit) => {
    render(
      <HookHandlerForm value={{ ...value, timeout: 5 }} onChange={jest.fn()} onRemove={jest.fn()} />
    )
    const input = screen.getByRole("spinbutton", { name: "timeoutLabel" })
    expect(input).toHaveValue(5)
    if (limit) expect(input).toHaveAttribute("max", String(limit))
    else expect(input).not.toHaveAttribute("max")
  })

  it("typing a numeric timeout emits the parsed number", () => {
    const onChange = jest.fn()
    render(
      <HookHandlerForm
        value={{ type: "command", command: "x" }}
        onChange={onChange}
        onRemove={() => undefined}
      />
    )
    fireEvent.change(screen.getByTestId("handler-timeout"), { target: { value: "42" } })
    expect(onChange).toHaveBeenCalledWith({ type: "command", command: "x", timeout: 42 })
  })

  it("clicking Remove notifies the parent", () => {
    const onRemove = jest.fn()
    render(
      <HookHandlerForm
        value={{ type: "command", command: "x" }}
        onChange={() => undefined}
        onRemove={onRemove}
      />
    )
    fireEvent.click(screen.getByTestId("handler-remove"))
    expect(onRemove).toHaveBeenCalled()
  })

  it("shows headersEmpty placeholder when no headers exist", () => {
    render(
      <HookHandlerForm
        value={{ type: "webhook", url: "", headers: {} }}
        onChange={() => undefined}
        onRemove={() => undefined}
      />
    )
    expect(screen.getByText("headersEmpty")).toBeInTheDocument()
  })

  it("shows the HTTP capability note only for outbound HTTP handlers", () => {
    const { rerender } = render(
      <HookHandlerForm
        value={{ type: "command", command: "echo hi" }}
        onChange={() => undefined}
        onRemove={() => undefined}
      />
    )
    expect(screen.queryByTestId("handler-http-capability")).toBeNull()

    rerender(
      <HookHandlerForm
        value={{ type: "http", url: "https://x.test" }}
        onChange={() => undefined}
        onRemove={() => undefined}
      />
    )
    expect(screen.getByTestId("handler-http-capability")).toBeInTheDocument()
  })

  it("limits the type selector to runtime-proven handler kinds", () => {
    render(
      <HookHandlerForm
        value={{ type: "command", command: "echo hi" }}
        onChange={() => undefined}
        onRemove={() => undefined}
        supportedHandlerTypes={["command", "http"]}
      />
    )
    fireEvent.click(screen.getByTestId("handler-type-select"))
    expect(screen.getAllByText("types.command")).toHaveLength(2)
    expect(screen.getByText("types.http")).toBeInTheDocument()
    expect(screen.queryByText("types.agent")).toBeNull()
  })

  it("edits MCP tool fields", () => {
    const onChange = jest.fn()
    render(
      <HookHandlerForm
        value={{ type: "mcp_tool", server: "policy", tool: "check", input: {} }}
        onChange={onChange}
        onRemove={() => undefined}
      />
    )
    fireEvent.change(screen.getByTestId("handler-tool"), { target: { value: "scan" } })
    expect(onChange).toHaveBeenCalledWith({
      type: "mcp_tool",
      server: "policy",
      tool: "scan",
      input: {},
    })
  })

  it("edits prompt and agent handlers", () => {
    const onChange = jest.fn()
    render(
      <HookHandlerForm
        value={{ type: "agent", prompt: "inspect" }}
        onChange={onChange}
        onRemove={() => undefined}
      />
    )
    fireEvent.change(screen.getByTestId("handler-prompt"), { target: { value: "audit" } })
    expect(onChange).toHaveBeenCalledWith({ type: "agent", prompt: "audit" })
  })

  it("surfaces an inline error for an empty command", () => {
    render(
      <HookHandlerForm
        value={{ type: "command", command: "  " }}
        onChange={() => undefined}
        onRemove={() => undefined}
      />
    )
    expect(screen.getByTestId("handler-error").textContent).toBe("commandRequired")
  })

  it("surfaces an inline error for a malformed webhook URL", () => {
    render(
      <HookHandlerForm
        value={{ type: "webhook", url: "not a url", headers: {} }}
        onChange={() => undefined}
        onRemove={() => undefined}
      />
    )
    expect(screen.getByTestId("handler-error").textContent).toBe("urlInvalid")
  })

  it("shows no inline error for a valid command handler", () => {
    render(
      <HookHandlerForm
        value={{ type: "command", command: "echo ok" }}
        onChange={() => undefined}
        onRemove={() => undefined}
      />
    )
    expect(screen.queryByTestId("handler-error")).toBeNull()
  })
})

describe("validateHandler", () => {
  it("accepts a non-empty command and rejects a blank one", () => {
    expect(validateHandler({ type: "command", command: "echo hi" })).toBeNull()
    expect(validateHandler({ type: "command", command: "" })).toBe("commandRequired")
    expect(validateHandler({ type: "command", command: "   " })).toBe("commandRequired")
  })

  it("accepts a valid http(s) webhook URL", () => {
    expect(validateHandler({ type: "webhook", url: "https://example.com/hook" })).toBeNull()
    expect(validateHandler({ type: "webhook", url: "http://localhost:3000/x" })).toBeNull()
    expect(validateHandler({ type: "http", url: "https://example.com/hook" })).toBeNull()
  })

  it("checks canonical HTTP endpoints as strictly as legacy webhooks", () => {
    expect(validateHandler({ type: "http", url: "" })).toBe("urlRequired")
    expect(validateHandler({ type: "http", url: "not a url" })).toBe("urlInvalid")
    expect(validateHandler({ type: "http", url: "ftp://example.com" })).toBe("urlInvalid")
  })

  it("rejects invalid or duplicate header names and multiline values", () => {
    const invalid: Record<string, string>[] = [
      { "": "" },
      { "Bad key": "x" },
      { A: "x\ny" },
      { A: "1", a: "2" },
    ]
    for (const headers of invalid) {
      expect(validateHandler({ type: "http", url: "https://example.com", headers })).toBe(
        "headersInvalid"
      )
    }
  })

  it("checks positive whole-second timeouts against the selected handler's cap", () => {
    for (const timeout of [0, -1, 1.5, 31]) {
      expect(validateHandler({ type: "command", command: "x", timeout })).toBe("timeoutInvalid")
    }
    expect(validateHandler({ type: "command", command: "x", async: true, timeout: 600 })).toBeNull()
    expect(validateHandler({ type: "agent", prompt: "x", timeout: 601 })).toBe("timeoutInvalid")
    expect(validateHandler({ type: "plugin", pluginId: "p", hookId: "h", timeout: 601 })).toBeNull()
  })

  it("rejects an empty URL", () => {
    expect(validateHandler({ type: "webhook", url: "" })).toBe("urlRequired")
    expect(validateHandler({ type: "webhook", url: "   " })).toBe("urlRequired")
  })

  it("rejects a non-parseable or non-http(s) URL", () => {
    expect(validateHandler({ type: "webhook", url: "not a url" })).toBe("urlInvalid")
    expect(validateHandler({ type: "webhook", url: "ftp://example.com" })).toBe("urlInvalid")
  })

  it("validates MCP and model-backed handler requirements", () => {
    expect(validateHandler({ type: "mcp_tool", server: "", tool: "scan" })).toBe("serverRequired")
    expect(validateHandler({ type: "mcp_tool", server: "policy", tool: "" })).toBe("toolRequired")
    expect(validateHandler({ type: "prompt", prompt: "" })).toBe("promptRequired")
    expect(validateHandler({ type: "agent", prompt: "inspect" })).toBeNull()
  })
})

describe("emptyHandlerForType", () => {
  it("creates valid editable shapes for every runtime-proven handler type", () => {
    expect(emptyHandlerForType("command")).toEqual({ type: "command", command: "" })
    expect(emptyHandlerForType("http")).toEqual({ type: "http", url: "", headers: {} })
    expect(emptyHandlerForType("mcp_tool")).toEqual({
      type: "mcp_tool",
      server: "",
      tool: "",
      input: {},
    })
    expect(emptyHandlerForType("prompt")).toEqual({ type: "prompt", prompt: "" })
    expect(emptyHandlerForType("agent")).toEqual({ type: "agent", prompt: "" })
  })
})

describe("plugin handler", () => {
  it("edits both halves of the binding", () => {
    const onChange = jest.fn()
    render(
      <HookHandlerForm
        value={{ type: "plugin", pluginId: "", hookId: "" }}
        onChange={onChange}
        onRemove={() => {}}
      />
    )
    fireEvent.change(screen.getByTestId("handler-plugin-id"), { target: { value: "my-plugin" } })
    expect(onChange).toHaveBeenCalledWith({ type: "plugin", pluginId: "my-plugin", hookId: "" })

    onChange.mockClear()
    fireEvent.change(screen.getByTestId("handler-hook-id"), { target: { value: "onPreToolUse" } })
    expect(onChange).toHaveBeenCalledWith({ type: "plugin", pluginId: "", hookId: "onPreToolUse" })
  })

  it("requires both ids at the save gate", () => {
    // A wrong id fails OPEN and silently at run time, so this gate is the only
    // place a typo can still be caught.
    expect(validateHandler({ type: "plugin", pluginId: "", hookId: "onPreToolUse" })).toBe(
      "pluginIdRequired"
    )
    expect(validateHandler({ type: "plugin", pluginId: "p1", hookId: "  " })).toBe("hookIdRequired")
    expect(validateHandler({ type: "plugin", pluginId: "p1", hookId: "onPreToolUse" })).toBeNull()
  })

  it("starts empty when the type is selected", () => {
    expect(emptyHandlerForType("plugin")).toEqual({ type: "plugin", pluginId: "", hookId: "" })
  })
})

describe("if condition, onFailure, and allowedEnvVars", () => {
  it("edits the handler if condition and clears it when emptied", () => {
    const onChange = jest.fn()
    render(
      <HookHandlerForm
        value={{ type: "command", command: "guard.sh" }}
        onChange={onChange}
        onRemove={() => {}}
      />
    )
    fireEvent.change(screen.getByTestId("handler-if"), { target: { value: "Bash(git push*)" } })
    expect(onChange).toHaveBeenCalledWith({
      type: "command",
      command: "guard.sh",
      if: "Bash(git push*)",
    })
  })

  it("treats onFailure: block as checked and clears both failClosed and onFailure when unchecked", () => {
    const onChange = jest.fn()
    render(
      <HookHandlerForm
        value={{ type: "command", command: "guard.sh", onFailure: "block" }}
        onChange={onChange}
        onRemove={() => {}}
      />
    )
    const box = screen.getByRole("checkbox", { name: "failClosedLabel" })
    expect(box).toHaveAttribute("data-state", "checked")
    fireEvent.click(box)
    expect(onChange).toHaveBeenCalledWith({ type: "command", command: "guard.sh" })
  })

  it("edits allowedEnvVars on http handlers preserving trailing delimiter while typing and validates names & if syntax", () => {
    const onChange = jest.fn()
    render(
      <HookHandlerForm
        value={{ type: "http", url: "https://hooks.example/x", headers: {} }}
        onChange={onChange}
        onRemove={() => {}}
      />
    )
    fireEvent.change(screen.getByTestId("handler-allowed-env-vars"), {
      target: { value: "HOOK_TOKEN, " },
    })
    const emitted = onChange.mock.calls[0][0]
    expect(emitted).toMatchObject({
      type: "http",
      url: "https://hooks.example/x",
      headers: {},
      allowedEnvVars: ["HOOK_TOKEN"],
    })

    expect(
      validateHandler({
        type: "http",
        url: "https://hooks.example/x",
        allowedEnvVars: ["123BAD"],
      })
    ).toBe("allowedEnvVarsInvalid")
    expect(validateHandler({ type: "command", command: "x", if: "Bash(unclosed" })).toBe(
      "ifInvalid"
    )
    expect(validateHandler({ type: "command", command: "x", if: "Bash(git push*)" })).toBeNull()
  })
})
