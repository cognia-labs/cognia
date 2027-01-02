import type { Page } from "@playwright/test"
import { setCogniaSettings } from "./db-reset"
import { getActiveAccountId } from "./subscription"
import { configureTauriChat } from "./tauri-chat"

jest.mock("./db-reset", () => ({ setCogniaSettings: jest.fn() }))
jest.mock("./subscription", () => ({ getActiveAccountId: jest.fn() }))
jest.mock("@/tests/dual-host/hosts/composer", () => ({ composerHost: jest.fn() }))

const page = {} as Page

beforeEach(() => {
  jest.replaceProperty(process, "env", {
    ...process.env,
    E2E_ANTHROPIC_BASE_URL: "http://127.0.0.1:32123",
    ANTHROPIC_API_KEY: "inherited",
  })
})

afterEach(() => {
  jest.clearAllMocks()
  jest.restoreAllMocks()
})

it("uses the per-turn provider setting and only the synthetic loopback key", async () => {
  jest.mocked(getActiveAccountId).mockResolvedValueOnce(null)
  await configureTauriChat(page)
  expect(getActiveAccountId).toHaveBeenCalledWith(page, "anthropic")
  expect(setCogniaSettings).toHaveBeenCalledWith(page, {
    defaultProvider: "anthropic",
    providerSettings: {
      anthropic: { enabled: true, apiKey: "test-e2e-key", baseURL: "http://127.0.0.1:32123/v1" },
    },
  })
})

it("does not configure a turn when the shell has an active subscription", async () => {
  jest.mocked(getActiveAccountId).mockResolvedValueOnce("existing")
  await expect(configureTauriChat(page)).rejects.toThrow("active Anthropic account")
  expect(setCogniaSettings).not.toHaveBeenCalled()
})

it("refuses a remote endpoint before consulting the vault", async () => {
  process.env.E2E_ANTHROPIC_BASE_URL = "https://example.invalid"
  await expect(configureTauriChat(page)).rejects.toThrow("loopback")
  expect(getActiveAccountId).not.toHaveBeenCalled()
  expect(setCogniaSettings).not.toHaveBeenCalled()
})
