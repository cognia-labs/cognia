/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { DEFAULT_GATEWAY_CONFIG } from "@/types/gateway"

import { GatewayCustomPanel } from "./custom-panel"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join(",")}` : key,
  useFormatter: () => ({
    list: (items: string[]) => items.join(", "),
  }),
}))
jest.mock("@/components/ai-elements/code-block", () => ({
  CodeBlock: ({ code }: { code: string }) => <pre>{code}</pre>,
  CodeBlockActions: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CodeBlockCopyButton: () => null,
  CodeBlockFilename: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
  CodeBlockHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CodeBlockTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

it("applies a complete validated GatewayConfig through the replacement seam", async () => {
  const user = userEvent.setup()
  const replace = jest.fn().mockResolvedValue(undefined)
  render(
    <GatewayCustomPanel
      ctx={{
        config: DEFAULT_GATEWAY_CONFIG,
        status: null,
        persist: jest.fn(),
        replace,
        pendingRestartFields: [],
      }}
    />
  )

  const editor = screen.getByLabelText("editorLabel")
  const parsed = JSON.parse((editor as HTMLTextAreaElement).value)
  fireEvent.change(editor, {
    target: {
      value: JSON.stringify({ ...parsed, retryBackoffBaseMs: 800, respectRetryAfter: false }),
    },
  })

  expect(screen.getByTestId("gateway-custom-field-diffs")).toHaveTextContent("retryBackoffBaseMs")
  expect(screen.queryByTestId("gateway-custom-restart-warning")).not.toBeInTheDocument()

  await user.click(screen.getByRole("button", { name: "apply" }))

  await waitFor(() =>
    expect(replace).toHaveBeenCalledWith(
      expect.objectContaining({ retryBackoffBaseMs: 800, respectRetryAfter: false })
    )
  )
})

it("warns before Apply when running and editing a bind-time field, and hides match badge when invalid", () => {
  render(
    <GatewayCustomPanel
      ctx={{
        config: { ...DEFAULT_GATEWAY_CONFIG, enabled: true },
        status: {
          running: true,
          boundPort: 47823,
          hasToken: true,
          bindInterface: "loopback",
          pendingRestartFields: [],
          callsTotal: 0,
          lastCallAt: null,
          snapshotGeneratedAtMs: null,
          snapshotProviderCount: 0,
          snapshotAliasCount: 0,
        },
        persist: jest.fn(),
        replace: jest.fn(),
        pendingRestartFields: [],
      }}
    />
  )

  const editor = screen.getByLabelText("editorLabel")
  const parsed = JSON.parse((editor as HTMLTextAreaElement).value)
  fireEvent.change(editor, {
    target: { value: JSON.stringify({ ...parsed, port: 49000 }) },
  })

  expect(screen.getByTestId("gateway-custom-field-diffs")).toHaveTextContent("49000")
  expect(screen.getByTestId("gateway-custom-restart-warning")).toBeInTheDocument()

  // Invalid draft must NOT display "Matches saved configuration".
  fireEvent.change(editor, { target: { value: "{broken json" } })
  expect(screen.queryByText("customNoDiff")).not.toBeInTheDocument()
  expect(screen.queryByTestId("gateway-custom-restart-warning")).not.toBeInTheDocument()
})

it("omits restart warning when stopped and ignores null vs undefined streamHeaderTimeoutSecs", () => {
  render(
    <GatewayCustomPanel
      ctx={{
        config: { ...DEFAULT_GATEWAY_CONFIG, enabled: false },
        status: null,
        persist: jest.fn(),
        replace: jest.fn(),
        pendingRestartFields: [],
      }}
    />
  )

  const editor = screen.getByLabelText("editorLabel")
  const parsed = JSON.parse((editor as HTMLTextAreaElement).value)
  fireEvent.change(editor, {
    target: { value: JSON.stringify({ ...parsed, streamHeaderTimeoutSecs: null }) },
  })
  expect(screen.queryByTestId("gateway-custom-field-diffs")).not.toBeInTheDocument()
  expect(screen.queryByTestId("gateway-custom-restart-warning")).not.toBeInTheDocument()
})
