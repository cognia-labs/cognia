/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { BuiltinHooksCard } from "./builtin-hooks-card"
import { BUILTIN_HOOKS, isBuiltinHookEnabled } from "@/lib/ai/agent/execution/hooks/builtin-hooks"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

let mockDiagnostics: unknown[] = []
const mockReadUser = jest.fn()
const mockPatch = jest.fn()
jest.mock("@/lib/ai/agent/execution/claude-settings", () => ({
  readClaudeEffectiveSettings: async (...args: unknown[]) => ({
    user: await mockReadUser(...args),
    hookDiagnostics: mockDiagnostics,
  }),
  patchClaudeSettings: (request: unknown) => mockPatch(request),
  isClaudeSettingsConflict: (e: unknown) => String(e).includes("settings_conflict"),
  isClaudeSettingsBusy: (e: unknown) => String(e).includes("settings_busy"),
}))

const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("@/components/ui/sonner", () => ({
  toast: {
    success: (m: string) => toastSuccess(m),
    error: (m: string) => toastError(m),
  },
}))

beforeEach(() => {
  jest.clearAllMocks()
  mockDiagnostics = []
  mockReadUser.mockResolvedValue({})
  mockPatch.mockImplementation(
    async (request: { patches: Array<{ field: { id: string }; value: boolean }> }) => ({
      path: "/home/.claude/settings.json",
      settings: {
        builtinHookOverrides: Object.fromEntries(request.patches.map((p) => [p.field.id, p.value])),
      },
    })
  )
})

// The switch list is collapsed by default; expand it before touching switches.
function expand() {
  fireEvent.click(screen.getByTestId("builtin-hooks-toggle"))
}

describe("BuiltinHooksCard", () => {
  it("renders a switch for every built-in hook reflecting defaultEnabled", async () => {
    render(<BuiltinHooksCard />)
    await waitFor(() => {
      expect(screen.getByTestId("builtin-hooks-card")).toBeInTheDocument()
    })
    expand()
    for (const def of BUILTIN_HOOKS) {
      const sw = screen.getByTestId(`builtin-hook-switch-${def.id}`)
      // Radix Switch reflects checked via data-state / aria-checked
      const checked = sw.getAttribute("aria-checked") === "true"
      expect(checked).toBe(isBuiltinHookEnabled(def, {}))
    }
  })

  it("keeps the switch list collapsed until the header is toggled", async () => {
    render(<BuiltinHooksCard />)
    await waitFor(() => expect(screen.getByTestId("builtin-hooks-card")).toBeInTheDocument())
    expect(screen.queryByTestId("builtin-hook-switch-command-auth-gate")).toBeNull()
    expand()
    expect(screen.getByTestId("builtin-hook-switch-command-auth-gate")).toBeInTheDocument()
  })

  it("defaults to empty overrides when the user settings read returns null", async () => {
    mockReadUser.mockResolvedValue(null)
    render(<BuiltinHooksCard />)
    await waitFor(() =>
      expect(screen.getByTestId("builtin-hooks-card")).toHaveAttribute("data-loaded", "true")
    )
    expand()
    for (const def of BUILTIN_HOOKS) {
      const sw = screen.getByTestId(`builtin-hook-switch-${def.id}`)
      expect(sw.getAttribute("aria-checked") === "true").toBe(isBuiltinHookEnabled(def, {}))
    }
  })

  it("shows an unavailable enabled guard even with its switch list collapsed", async () => {
    mockDiagnostics = [
      {
        code: "builtin-unavailable",
        origin: "builtin:command-auth-gate",
        detail: "Node.js unavailable",
      },
    ]
    render(<BuiltinHooksCard cwd="/repo" />)
    const warning = await screen.findByRole("alert")
    expect(mockReadUser).toHaveBeenCalledWith("/repo", { hookDiagnostics: true })
    expect(warning).toHaveTextContent("Node.js unavailable")
    expect(warning).toHaveTextContent("command-auth-gate")
  })

  it("shows a summary badge with the enabled count", async () => {
    render(<BuiltinHooksCard />)
    await waitFor(() => expect(screen.getByTestId("builtin-hooks-card")).toBeInTheDocument())
    const enabled = BUILTIN_HOOKS.filter((d) => isBuiltinHookEnabled(d, {})).length
    expect(screen.getByText(`${enabled}/${BUILTIN_HOOKS.length}`)).toBeInTheDocument()
  })

  it("reflects existing builtinHookOverrides from user settings", async () => {
    mockReadUser.mockResolvedValue({ builtinHookOverrides: { "pii-safety-guard": true } })
    render(<BuiltinHooksCard />)
    expand()
    await waitFor(() => {
      const sw = screen.getByTestId("builtin-hook-switch-pii-safety-guard")
      expect(sw.getAttribute("aria-checked")).toBe("true")
    })
  })

  it("saves only the toggled override, against the value it read", async () => {
    mockReadUser.mockResolvedValue({
      model: "claude-x",
      builtinHookOverrides: { "command-auth-gate": false },
    })
    render(<BuiltinHooksCard />)
    await waitFor(() =>
      expect(screen.getByTestId("builtin-hooks-card")).toHaveAttribute("data-loaded", "true")
    )
    expand()
    mockReadUser.mockResolvedValue({ builtinHookOverrides: { "command-auth-gate": true } })
    fireEvent.click(screen.getByTestId("builtin-hook-switch-command-auth-gate"))
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1))
    expect(mockPatch).toHaveBeenCalledWith({
      scope: "user",
      patches: [
        {
          field: { kind: "builtinHookOverride", id: "command-auth-gate" },
          expected: false,
          value: true,
        },
      ],
    })
    await waitFor(() =>
      expect(
        screen.getByTestId("builtin-hook-switch-command-auth-gate").getAttribute("aria-checked")
      ).toBe("true")
    )
    expect(toastSuccess).toHaveBeenCalled()
  })

  it("expects no value for an override that was never set", async () => {
    render(<BuiltinHooksCard />)
    await waitFor(() =>
      expect(screen.getByTestId("builtin-hooks-card")).toHaveAttribute("data-loaded", "true")
    )
    expand()
    fireEvent.click(screen.getByTestId("builtin-hook-switch-pii-safety-guard"))
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1))
    expect(mockPatch.mock.calls[0][0].patches[0].expected).toBeNull()
  })

  it("keeps the toggles locked while the read is pending", async () => {
    let finish: (value: unknown) => void = () => undefined
    mockReadUser.mockReturnValue(new Promise((resolve) => (finish = resolve)))
    render(<BuiltinHooksCard />)
    expand()
    const sw = screen.getByTestId("builtin-hook-switch-pii-safety-guard")
    expect(sw).toBeDisabled()
    fireEvent.click(sw)
    expect(mockPatch).not.toHaveBeenCalled()
    finish({})
    await waitFor(() => expect(sw).not.toBeDisabled())
  })

  it("keeps the toggles locked after a failed read and offers a reload", async () => {
    mockReadUser.mockRejectedValueOnce(new Error("parse settings.json: eof"))
    render(<BuiltinHooksCard />)
    expand()
    await waitFor(() =>
      expect(screen.getByTestId("builtin-hooks-load-error")).toHaveTextContent("eof")
    )
    expect(screen.getByTestId("builtin-hook-switch-pii-safety-guard")).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "reload" }))
    await waitFor(() =>
      expect(screen.getByTestId("builtin-hook-switch-pii-safety-guard")).not.toBeDisabled()
    )
    expect(mockReadUser).toHaveBeenCalledTimes(2)
  })

  it("reloads instead of overwriting when the override changed elsewhere", async () => {
    mockPatch.mockRejectedValueOnce("settings_conflict: builtinHookOverrides.x changed")
    render(<BuiltinHooksCard />)
    await waitFor(() =>
      expect(screen.getByTestId("builtin-hooks-card")).toHaveAttribute("data-loaded", "true")
    )
    expand()
    mockReadUser.mockResolvedValue({ builtinHookOverrides: { "pii-safety-guard": true } })
    fireEvent.click(screen.getByTestId("builtin-hook-switch-pii-safety-guard"))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("conflict"))
    await waitFor(() =>
      expect(
        screen.getByTestId("builtin-hook-switch-pii-safety-guard").getAttribute("aria-checked")
      ).toBe("true")
    )
    expect(mockReadUser).toHaveBeenCalledTimes(2)
  })

  it("says so when another Cognia process holds the file", async () => {
    mockPatch.mockRejectedValueOnce("settings_busy: another Cognia process")
    render(<BuiltinHooksCard />)
    await waitFor(() =>
      expect(screen.getByTestId("builtin-hooks-card")).toHaveAttribute("data-loaded", "true")
    )
    expand()
    fireEvent.click(screen.getByTestId("builtin-hook-switch-pii-safety-guard"))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("busy"))
  })

  it("surfaces an error toast when the write fails", async () => {
    mockPatch.mockRejectedValue(new Error("disk full"))
    render(<BuiltinHooksCard />)
    await waitFor(() =>
      expect(screen.getByTestId("builtin-hooks-card")).toHaveAttribute("data-loaded", "true")
    )
    expand()
    fireEvent.click(screen.getByTestId("builtin-hook-switch-pii-safety-guard"))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(expect.stringContaining("disk full"))
    )
  })
})
