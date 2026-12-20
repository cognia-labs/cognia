/** @jest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { DEFAULT_GATEWAY_CONFIG, type GatewayConfig, type GatewayStatus } from "@/types/gateway"

import { GatewayConnectPanel } from "./connect-panel"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join(",")}` : key,
}))

jest.mock("../gateway-client-connections", () => ({
  GatewayClientConnections: ({
    primaryAlias,
    helperAlias,
    origin,
  }: {
    primaryAlias?: string
    helperAlias?: string
    origin?: string
  }) => (
    <div
      data-testid="stub-client-connections"
      data-primary={primaryAlias ?? ""}
      data-helper={helperAlias ?? ""}
      data-origin={origin ?? ""}
    />
  ),
}))

const baseStatus: GatewayStatus = {
  running: true,
  boundPort: 47823,
  hasToken: true,
  bindInterface: "loopback",
  pendingRestartFields: [],
  callsTotal: 5,
  lastCallAt: null,
  snapshotGeneratedAtMs: null,
  snapshotProviderCount: 2,
  snapshotAliasCount: 2,
  modelAliases: ["powerful", "fast"],
}

function setup({
  config = {},
  status = baseStatus,
}: {
  config?: Partial<GatewayConfig>
  status?: GatewayStatus | null
} = {}) {
  const onNavigate = jest.fn()
  render(
    <GatewayConnectPanel
      ctx={{
        config: { ...DEFAULT_GATEWAY_CONFIG, ...config },
        status,
        persist: jest.fn(),
        replace: jest.fn(),
        pendingRestartFields: [],
      }}
      onNavigate={onNavigate}
    />
  )
  return { onNavigate }
}

describe("GatewayConnectPanel", () => {
  it("passes live role aliases and origin into GatewayClientConnections", () => {
    setup()
    const stub = screen.getByTestId("stub-client-connections")
    expect(stub).toHaveAttribute("data-primary", "powerful")
    expect(stub).toHaveAttribute("data-helper", "fast")
    expect(stub).toHaveAttribute("data-origin", "http://127.0.0.1:47823")
  })

  it("shows fallback copy when no model aliases are published yet", () => {
    setup({ status: { ...baseStatus, modelAliases: [] } })
    expect(screen.getByText("roleAliasesUnavailable")).toBeInTheDocument()
  })

  it("renders multi-protocol tabs including Gemini GOOGLE_GEMINI_BASE_URL without /v1beta", async () => {
    const user = userEvent.setup()
    const writeText = jest.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    setup()

    await user.click(screen.getByRole("button", { name: "copy anthropic" }))
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("ANTHROPIC_BASE_URL"))

    await user.click(screen.getByRole("tab", { name: "protoTabOpenai" }))
    expect(
      (screen.getByRole("textbox", { name: "protoTabOpenai" }) as HTMLTextAreaElement).value
    ).toContain("OPENAI_BASE_URL=http://127.0.0.1:47823/v1")

    await user.click(screen.getByRole("tab", { name: "protoTabGemini" }))
    const geminiTextarea = screen.getByRole("textbox", {
      name: "protoTabGemini",
    }) as HTMLTextAreaElement
    expect(geminiTextarea.value).toContain("GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:47823")
    expect(geminiTextarea.value).not.toContain("/v1beta")

    await user.click(screen.getByRole("tab", { name: "protoTabOllama" }))
    const ollamaTextarea = screen.getByRole("textbox", {
      name: "protoTabOllama",
    }) as HTMLTextAreaElement
    expect(ollamaTextarea.value).toContain("OLLAMA_HOST=http://127.0.0.1:47823")

    await user.click(screen.getByRole("tab", { name: "protoTabCurl" }))
    const curlInput = screen.getByLabelText("verifySnippet") as HTMLInputElement
    expect(curlInput.value).toContain("http://127.0.0.1:47823/v1/models")

    writeText.mockRejectedValueOnce(new Error("denied"))
    await user.click(screen.getByRole("button", { name: "copy curl" }))
  })

  it("navigates to route tickets from managed tasks CTA and displays origin notes", () => {
    const { onNavigate } = setup({
      config: { publicOrigin: "https://gw.example.com" },
    })

    expect(screen.getByTestId("gateway-origin-note")).toHaveTextContent("connectUsesPublicOrigin")
    fireEvent.click(screen.getByRole("button", { name: "managedTasksOpen" }))
    expect(onNavigate).toHaveBeenCalledWith("tickets")
  })

  it("shows LAN origin note when bound to LAN with no publicOrigin", () => {
    setup({ status: { ...baseStatus, bindInterface: "lan" } })
    expect(screen.getByTestId("gateway-origin-note")).toHaveTextContent("connectLanNote")
  })

  it("renders single-alias fallback and offers a create-key shortcut when no key exists", () => {
    const { onNavigate } = setup({
      status: { ...baseStatus, hasToken: false, modelAliases: ["only-one"] },
    })
    const stub = screen.getByTestId("stub-client-connections")
    expect(stub).toHaveAttribute("data-primary", "only-one")
    expect(stub).toHaveAttribute("data-helper", "only-one")

    fireEvent.click(screen.getByTestId("gateway-connect-create-key"))
    expect(onNavigate).toHaveBeenCalledWith("keys")
  })
})
