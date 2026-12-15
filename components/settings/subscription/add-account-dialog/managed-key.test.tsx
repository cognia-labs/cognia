/** @jest-environment jsdom */
import { selectOption } from "@/lib/testing/select-option"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { SubscriptionProviderDefinition } from "@/lib/subscription/core/provider-registry"

const definition: SubscriptionProviderDefinition = {
  id: "custom-service",
  name: "Custom Service",
  source: "custom",
  authMode: "api-key",
  baseUrl: "https://custom.example/v1",
  protocol: "openai",
  models: ["model-a"],
}
const discoverModels = jest.fn()
const getModel = jest.fn()
jest.mock("@/lib/subscription/core/model-discovery", () => ({
  discoverSubscriptionModels: (...args: unknown[]) => discoverModels(...args),
  getSubscriptionModel: (...args: unknown[]) => getModel(...args),
  SubscriptionModelDiscoveryError: class extends Error {},
}))
const persist = jest.fn()
const saveDefinition = jest.fn()
jest.mock("@/lib/subscription/core/account-lifecycle", () => ({
  persistProviderAccount: (...args: unknown[]) => persist(...args),
}))
jest.mock("@/lib/subscription/core/provider-registry", () => ({
  saveCustomSubscriptionProvider: (...args: unknown[]) => saveDefinition(...args),
}))
// The dialog's writes carry the account it opened under; `mockUnlocked` is
// the account unlocked at save time.
const mockUnlocked = { value: "local_acct_a" }
class MockAccountChanged extends Error {
  readonly code = "subscription_account_changed"
}
jest.mock("@/lib/subscription/core/transport", () => ({
  listPresets: jest.fn(async () => []),
  replaceAccountCredential: jest.fn(),
  renameAccount: jest.fn(),
  assertSubscriptionOwner: (options: { owner: string | null }) => {
    if (options.owner !== mockUnlocked.value) throw new MockAccountChanged("changed")
    return { localAccountId: options.owner }
  },
  isSubscriptionAccountChanged: (e: unknown) => e instanceof MockAccountChanged,
}))
jest.mock("@/lib/subscription/core/hooks", () => ({
  useSubscriptionWriteOwner: () => "local_acct_a",
}))
const mockSettingsScope = { assertActive: jest.fn() }
jest.mock("@/lib/db/schema", () => ({
  captureDatabaseScope: () => mockSettingsScope,
  getDb: () => ({ name: "account-db" }),
  DatabaseScopeChangedError: class extends Error {},
}))
const OWNER = { owner: "local_acct_a" }
import { listPresets, replaceAccountCredential } from "@/lib/subscription/core/transport"
jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))
import { ManagedKeyAccountDialog } from "./managed-key"

beforeEach(() => {
  jest.clearAllMocks()
  mockUnlocked.value = "local_acct_a"
  persist.mockImplementation(async (_provider, account) => account)
  saveDefinition.mockResolvedValue(definition)
})

const subscriptionDefinition: SubscriptionProviderDefinition = {
  ...definition,
  id: "plugin:subscription",
  source: "plugin",
  billingMode: "subscription",
  usage: {
    baseUrl: "https://quota.vendor.example/v2",
    request: { path: "/quota", useBaseUrlOrigin: true },
    extract: {
      kind: "window",
      windows: [{ id: "plan", labelKey: "subscription.limits.meter.plan", usedPctPath: "percent" }],
    },
  },
}

it("keeps subscription key destinations fixed and omits presets when creating an account", async () => {
  render(
    <ManagedKeyAccountDialog definition={subscriptionDefinition} open onOpenChange={jest.fn()} />
  )
  expect(screen.queryByLabelText("Base URL (optional)")).not.toBeInTheDocument()
  expect(screen.queryByText("Endpoint preset")).not.toBeInTheDocument()
  expect(listPresets).not.toHaveBeenCalled()
  expect(screen.getByText("https://custom.example/v1")).toBeInTheDocument()
  expect(screen.getByText("https://quota.vendor.example/quota")).toBeInTheDocument()
  expect(screen.getByText(/cannot determine a key’s billing type/)).toBeInTheDocument()
  fireEvent.change(screen.getByLabelText("Subscription key"), {
    target: { value: "subscription-key" },
  })
  await userEvent.click(screen.getByRole("button", { name: "Save" }))
  expect(persist).toHaveBeenCalledWith(
    "plugin:subscription",
    expect.objectContaining({
      credential: expect.objectContaining({
        baseUrl: definition.baseUrl,
        accessToken: "subscription-key",
      }),
    }),
    OWNER
  )
  expect(persist.mock.calls[0][1]).not.toHaveProperty("presetId")
})

it("replaces a subscription key using the declared endpoint without exposing URL overrides", async () => {
  jest
    .mocked(replaceAccountCredential)
    .mockResolvedValue({ id: "existing", provider: "plugin:subscription" } as Awaited<
      ReturnType<typeof replaceAccountCredential>
    >)
  render(
    <ManagedKeyAccountDialog
      definition={subscriptionDefinition}
      existingAccount={
        { id: "existing", provider: "plugin:subscription", label: "Work" } as NonNullable<
          Parameters<typeof ManagedKeyAccountDialog>[0]["existingAccount"]
        >
      }
      open
      onOpenChange={jest.fn()}
    />
  )
  fireEvent.change(screen.getByLabelText("Subscription key"), {
    target: { value: "replacement-key" },
  })
  await userEvent.click(screen.getByRole("button", { name: "Save" }))
  expect(replaceAccountCredential).toHaveBeenCalledWith(
    "plugin:subscription",
    "existing",
    expect.objectContaining({ baseUrl: definition.baseUrl, accessToken: "replacement-key" }),
    OWNER
  )
  expect(screen.queryByLabelText("Base URL (optional)")).not.toBeInTheDocument()
})

it("creates custom service metadata separately from the vault secret", async () => {
  const onAdded = jest.fn()
  render(<ManagedKeyAccountDialog open onOpenChange={jest.fn()} onAdded={onAdded} />)
  fireEvent.change(screen.getByLabelText("Service name"), { target: { value: "Custom Service" } })
  fireEvent.change(screen.getByLabelText("Base URL"), {
    target: { value: "https://custom.example/v1" },
  })
  fireEvent.change(screen.getByLabelText("Model IDs (comma separated)"), {
    target: { value: "model-a, model-a, model-b" },
  })
  await selectOption(screen.getByLabelText("API protocol"), "anthropic")
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: "secret-key" } })
  await userEvent.click(screen.getByRole("button", { name: "Save" }))
  await waitFor(() => expect(onAdded).toHaveBeenCalled())
  // The definition goes into the settings of the database captured at save.
  expect(saveDefinition).toHaveBeenCalledWith(
    {
      name: "Custom Service",
      baseUrl: "https://custom.example/v1",
      protocol: "anthropic",
      models: ["model-a", "model-b"],
    },
    { db: { name: "account-db" }, assertActive: mockSettingsScope.assertActive }
  )
  expect(persist).toHaveBeenCalledWith(
    "custom-service",
    expect.objectContaining({
      credential: expect.objectContaining({
        provider: "api-key",
        providerId: "custom-service",
        accessToken: "secret-key",
      }),
    }),
    OWNER
  )
})

it("requires enough configuration to make a custom subscription usable", async () => {
  render(<ManagedKeyAccountDialog open onOpenChange={jest.fn()} />)
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: "secret-key" } })
  await userEvent.click(screen.getByRole("button", { name: "Save" }))
  expect(screen.getByRole("alert")).toHaveTextContent("at least one model ID")
  expect(saveDefinition).not.toHaveBeenCalled()
  expect(persist).not.toHaveBeenCalled()
})

it("reuses the created definition when saving the vault key is retried", async () => {
  persist.mockRejectedValueOnce(new Error("keyring locked"))
  render(<ManagedKeyAccountDialog open onOpenChange={jest.fn()} />)
  fireEvent.change(screen.getByLabelText("Service name"), { target: { value: "Custom Service" } })
  fireEvent.change(screen.getByLabelText("Base URL"), {
    target: { value: "https://custom.example/v1" },
  })
  fireEvent.change(screen.getByLabelText("Model IDs (comma separated)"), {
    target: { value: "model-a" },
  })
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: "secret-key" } })
  await userEvent.click(screen.getByRole("button", { name: "Save" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("keyring locked")
  await userEvent.click(screen.getByRole("button", { name: "Save" }))
  expect(saveDefinition).toHaveBeenCalledTimes(1)
  expect(persist).toHaveBeenCalledTimes(2)
})

it("adds a plugin-defined API account without writing custom provider settings", async () => {
  render(
    <ManagedKeyAccountDialog
      definition={{ ...definition, id: "plugin:service", source: "plugin" }}
      open
      onOpenChange={jest.fn()}
    />
  )
  expect(screen.queryByLabelText("Service name")).not.toBeInTheDocument()
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: "plugin-key" } })
  await userEvent.click(screen.getByRole("button", { name: "Save" }))
  expect(persist).toHaveBeenCalledWith(
    "plugin:service",
    expect.objectContaining({
      credential: expect.objectContaining({ providerId: "plugin:service" }),
    }),
    OWNER
  )
  expect(saveDefinition).not.toHaveBeenCalled()
})

it("writes nothing when another account was unlocked after the dialog opened", async () => {
  const onAdded = jest.fn()
  render(<ManagedKeyAccountDialog open onOpenChange={jest.fn()} onAdded={onAdded} />)
  fireEvent.change(screen.getByLabelText("Service name"), { target: { value: "Custom Service" } })
  fireEvent.change(screen.getByLabelText("Base URL"), {
    target: { value: "https://custom.example/v1" },
  })
  fireEvent.change(screen.getByLabelText("Model IDs (comma separated)"), {
    target: { value: "model-a" },
  })
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: "secret-key" } })
  mockUnlocked.value = "local_acct_b"
  await userEvent.click(screen.getByRole("button", { name: "Save" }))
  expect(await screen.findByRole("alert")).toHaveTextContent(/unlocked Cognia account changed/i)
  // Neither the custom provider definition nor the key was written anywhere.
  expect(saveDefinition).not.toHaveBeenCalled()
  expect(persist).not.toHaveBeenCalled()
  expect(onAdded).not.toHaveBeenCalled()
})

const pluginDefinition: SubscriptionProviderDefinition = {
  ...definition,
  id: "plugin:models",
  source: "plugin",
  modelApi: { list: true, retrieve: true },
  modelMetadata: [{ id: "model-a", name: "Model A", contextLength: 128000, supportsVision: false }],
}

it("shows declared metadata and fetches live model lists and details with transient inputs", async () => {
  discoverModels.mockResolvedValue({
    models: [{ id: "live", name: "Live model", contextLength: 256000 }],
    freshness: "fresh",
  })
  getModel.mockResolvedValue({
    model: { id: "live", name: "Live model", supportsTools: true, maxOutputTokens: 16000 },
  })
  render(<ManagedKeyAccountDialog definition={pluginDefinition} open onOpenChange={jest.fn()} />)
  expect(screen.getByText("128,000")).toBeInTheDocument()
  expect(screen.getByText("Not supported")).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "Fetch models" })).toBeDisabled()
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: "preview-key" } })
  fireEvent.change(screen.getByLabelText("Base URL (optional)"), {
    target: { value: "https://override.example/v1" },
  })
  await userEvent.click(screen.getByRole("button", { name: "Fetch models" }))
  expect(await screen.findByText("256,000")).toBeInTheDocument()
  expect(discoverModels).toHaveBeenCalledWith(
    expect.objectContaining({
      definition: pluginDefinition,
      preview: { apiKey: "preview-key", baseUrl: "https://override.example/v1", presetId: null },
    })
  )
  await userEvent.click(screen.getByRole("button", { name: "Fetch model information" }))
  expect(await screen.findByText("16,000")).toBeInTheDocument()
  expect(getModel).toHaveBeenCalledWith(expect.objectContaining({ model: "live" }))
  expect(persist).not.toHaveBeenCalled()
})

it("keeps manual save available after discovery fails", async () => {
  discoverModels.mockRejectedValue(new Error("API request rejected"))
  render(<ManagedKeyAccountDialog definition={pluginDefinition} open onOpenChange={jest.fn()} />)
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: "preview-key" } })
  await userEvent.click(screen.getByRole("button", { name: "Fetch models" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("You can still save")
  await userEvent.click(screen.getByRole("button", { name: "Save" }))
  expect(persist).toHaveBeenCalled()
})

it("discards late model responses after key changes and closing/reopening", async () => {
  let finish!: (value: unknown) => void
  discoverModels.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  const { rerender } = render(
    <ManagedKeyAccountDialog definition={pluginDefinition} open onOpenChange={jest.fn()} />
  )
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: "first-key" } })
  await userEvent.click(screen.getByRole("button", { name: "Fetch models" }))
  const signal = discoverModels.mock.calls[0][0].signal
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: "second-key" } })
  expect(signal.aborted).toBe(true)
  rerender(
    <ManagedKeyAccountDialog definition={pluginDefinition} open={false} onOpenChange={jest.fn()} />
  )
  rerender(<ManagedKeyAccountDialog definition={pluginDefinition} open onOpenChange={jest.fn()} />)
  await act(async () =>
    finish({ models: [{ id: "stale", name: "Stale model" }], freshness: "fresh" })
  )
  expect(screen.queryByText("Stale model")).not.toBeInTheDocument()
  expect(screen.getByLabelText("API key")).toHaveValue("")
  expect(screen.getByText("128,000")).toBeInTheDocument()
})

it("shows explicit zero prices with currency without inventing missing prices", () => {
  render(
    <ManagedKeyAccountDialog
      definition={{
        ...pluginDefinition,
        modelMetadata: [{ id: "model-a", pricing: { promptPer1M: 0, currency: "CNY" } }],
      }}
      open
      onOpenChange={jest.fn()}
    />
  )
  expect(screen.getByText("Input / 1M tokens (CNY)")).toBeInTheDocument()
  expect(screen.getByText("0")).toBeInTheDocument()
  expect(screen.queryByText("Output / 1M tokens (CNY)")).not.toBeInTheDocument()
})

it("does not label normalized unknown model capabilities as verified facts", async () => {
  discoverModels.mockResolvedValue({
    models: [
      {
        id: "unknown",
        name: "Unknown model",
        contextLength: 0,
        supportsTools: true,
        supportsVision: false,
        pricing: { promptPer1M: 0, completionPer1M: 0 },
        knownFields: ["id", "name"],
      },
    ],
    freshness: "fresh",
  })
  render(<ManagedKeyAccountDialog definition={pluginDefinition} open onOpenChange={jest.fn()} />)
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: "preview-key" } })
  await userEvent.click(screen.getByRole("button", { name: "Fetch models" }))
  expect(
    await screen.findByRole("option", { hidden: true, name: "Unknown model" })
  ).toBeInTheDocument()
  expect(screen.queryByText("Tool calls")).not.toBeInTheDocument()
  expect(screen.queryByText("Vision")).not.toBeInTheDocument()
  expect(screen.queryByText("Context tokens")).not.toBeInTheDocument()
  expect(screen.queryByText("Input / 1M tokens (USD)")).not.toBeInTheDocument()
})

it("shows context, maximum input and maximum output as separate known limits", () => {
  render(
    <ManagedKeyAccountDialog
      definition={{
        ...pluginDefinition,
        modelMetadata: [
          { id: "model-a", contextLength: 200000, maxInputTokens: 128000, maxOutputTokens: 32000 },
        ],
      }}
      open
      onOpenChange={jest.fn()}
    />
  )
  expect(screen.getByText("Context tokens").nextElementSibling).toHaveTextContent("200,000")
  expect(screen.getByText("Maximum input tokens").nextElementSibling).toHaveTextContent("128,000")
  expect(screen.getByText("Maximum output tokens").nextElementSibling).toHaveTextContent("32,000")
})

it("omits unknown input and output limits from live metadata", async () => {
  discoverModels.mockResolvedValue({
    models: [
      {
        id: "unknown",
        name: "Unknown model",
        contextLength: 200000,
        maxInputTokens: 128000,
        maxOutputTokens: 32000,
        knownFields: ["id", "name", "contextLength"],
      },
    ],
    freshness: "fresh",
  })
  render(<ManagedKeyAccountDialog definition={pluginDefinition} open onOpenChange={jest.fn()} />)
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: "preview-key" } })
  await userEvent.click(screen.getByRole("button", { name: "Fetch models" }))
  expect(
    await screen.findByRole("option", { hidden: true, name: "Unknown model" })
  ).toBeInTheDocument()
  expect(screen.getByText("200,000")).toBeInTheDocument()
  expect(screen.queryByText("Maximum input tokens")).not.toBeInTheDocument()
  expect(screen.queryByText("Maximum output tokens")).not.toBeInTheDocument()
})

it("captures optional Volcengine usage AK/SK and enterprise seat ID on the credential", async () => {
  const volcDefinition: SubscriptionProviderDefinition = {
    ...subscriptionDefinition,
    id: "cognia-volcengine-subscription:ark-agent-plan-team",
    name: "Volcengine Ark Agent Plan Team",
    baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
    usage: { adapter: "volcengine-ark", product: "agent-plan-team" },
  }
  const onOpenChange = jest.fn()
  render(<ManagedKeyAccountDialog definition={volcDefinition} open onOpenChange={onOpenChange} />)
  expect(screen.getByText("https://open.volcengineapi.com")).toBeInTheDocument()

  fireEvent.change(screen.getByLabelText("Subscription key"), { target: { value: "ark-seat-key" } })
  fireEvent.change(screen.getByLabelText("AccessKey ID (optional)"), { target: { value: "AK-1" } })
  // Half-filled AK/SK must be rejected before writing.
  await userEvent.click(screen.getByRole("button", { name: "Save" }))
  expect(screen.getByRole("alert")).toHaveTextContent(/AccessKey ID and SecretAccessKey/)
  expect(persist).not.toHaveBeenCalled()

  fireEvent.change(screen.getByLabelText("SecretAccessKey (optional)"), {
    target: { value: "SK-1" },
  })
  fireEvent.change(screen.getByLabelText("Enterprise seat ID (optional)"), {
    target: { value: "seat-001" },
  })
  await userEvent.click(screen.getByRole("button", { name: "Save" }))
  await waitFor(() => expect(persist).toHaveBeenCalledTimes(1))
  expect(persist).toHaveBeenCalledWith(
    volcDefinition.id,
    expect.objectContaining({
      credential: expect.objectContaining({
        provider: "api-key",
        providerId: volcDefinition.id,
        accessToken: "ark-seat-key",
        baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
        usageCredentials: {
          accessKeyId: "AK-1",
          secretAccessKey: "SK-1",
          seatId: "seat-001",
        },
      }),
    }),
    OWNER
  )
  expect(onOpenChange).toHaveBeenCalledWith(false)
})

it("rejects a lone enterprise seat ID without AK/SK and preserves saved usage credentials when rotating key", async () => {
  const volcDefinition: SubscriptionProviderDefinition = {
    ...subscriptionDefinition,
    id: "cognia-volcengine-subscription:ark-agent-plan-team",
    name: "Volcengine Ark Agent Plan Team",
    baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
    usage: { adapter: "volcengine-ark", product: "agent-plan-team" },
  }
  const existingAccount = {
    id: "acc-volc",
    provider: volcDefinition.id,
    variant: "api-key" as const,
    expiresAtMs: 0,
    createdAtMs: 0,
    lastUsedAtMs: 0,
    authMode: "api_key",
    credentialSource: "managed",
    health: "ready" as const,
    isExternal: false,
    hasUsageCredentials: true,
  }
  jest.mocked(replaceAccountCredential).mockResolvedValueOnce({
    ...existingAccount,
    hasUsageCredentials: true,
  })
  const onOpenChange = jest.fn()
  render(
    <ManagedKeyAccountDialog
      definition={volcDefinition}
      existingAccount={existingAccount}
      open
      onOpenChange={onOpenChange}
    />
  )

  fireEvent.change(screen.getByLabelText("Subscription key"), {
    target: { value: "ark-rotated-key" },
  })
  fireEvent.change(screen.getByLabelText("Enterprise seat ID (optional)"), {
    target: { value: "seat-only" },
  })
  await userEvent.click(screen.getByRole("button", { name: "Save" }))
  expect(screen.getByRole("alert")).toHaveTextContent(/AccessKey ID and SecretAccessKey/)
  expect(replaceAccountCredential).not.toHaveBeenCalled()

  // Clear seat ID; keep-saved-usage-credentials checkbox stays checked by default.
  fireEvent.change(screen.getByLabelText("Enterprise seat ID (optional)"), {
    target: { value: "" },
  })
  await userEvent.click(screen.getByRole("button", { name: "Save" }))
  await waitFor(() => expect(replaceAccountCredential).toHaveBeenCalledTimes(1))
  expect(replaceAccountCredential).toHaveBeenCalledWith(
    volcDefinition.id,
    "acc-volc",
    expect.objectContaining({
      provider: "api-key",
      accessToken: "ark-rotated-key",
    }),
    { ...OWNER, preserveUsageCredentials: true }
  )
  expect(onOpenChange).toHaveBeenCalledWith(false)
})

test("renders declarative credentials.extra schema fields and saves usageSecrets + usageFields", async () => {
  const schemaDef: SubscriptionProviderDefinition = {
    id: "plugin:schema-provider",
    pluginId: "plugin",
    name: "Schema Plan",
    authMode: "api-key",
    source: "plugin",
    billingMode: "subscription",
    protocol: "openai",
    baseUrl: "https://api.schema.example/v1",
    credentials: {
      title: "Quota Credentials",
      hint: "Used strictly for usage endpoints.",
      extra: [
        { id: "mgmtKey", kind: "secret", scope: "usage", label: "Management Key", required: true },
        { id: "orgId", kind: "text", scope: "usage", label: "Org ID", placeholder: "org-123" },
      ],
    },
    usage: {
      request: { path: "/v1/usage" },
      extract: { kind: "window", windows: [{ id: "plan", label: "Plan", usedPctPath: "pct" }] },
    },
  }
  const onOpenChange = jest.fn()
  render(<ManagedKeyAccountDialog definition={schemaDef} open onOpenChange={onOpenChange} />)

  expect(screen.getByText("Quota Credentials")).toBeInTheDocument()
  expect(screen.getByText("Used strictly for usage endpoints.")).toBeInTheDocument()

  fireEvent.change(screen.getByLabelText("Subscription key"), { target: { value: "sub-key-1" } })
  fireEvent.change(screen.getByLabelText("Management Key"), { target: { value: "mgmt-secret-1" } })
  fireEvent.change(screen.getByLabelText("Org ID"), { target: { value: "org-99" } })
  await userEvent.click(screen.getByRole("button", { name: "Save" }))

  await waitFor(() => expect(persist).toHaveBeenCalledTimes(1))
  expect(persist).toHaveBeenCalledWith(
    schemaDef.id,
    expect.objectContaining({
      credential: expect.objectContaining({
        provider: "api-key",
        providerId: schemaDef.id,
        accessToken: "sub-key-1",
        usageSecrets: { mgmtKey: "mgmt-secret-1" },
        usageFields: { orgId: "org-99" },
      }),
    }),
    OWNER
  )
})

test("supports single-secret rotation via preserveUsageSecretKeys and clearing saved usage credentials with prefilled usageFields", async () => {
  const volcSchemaDef: SubscriptionProviderDefinition = {
    id: "cognia-volcengine-subscription:ark-agent-plan-team",
    pluginId: "cognia-volcengine-subscription",
    name: "Volcengine Ark Agent Plan Enterprise",
    authMode: "api-key",
    source: "plugin",
    billingMode: "subscription",
    protocol: "openai",
    baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
    usage: { adapter: "volcengine-ark", product: "agent-plan-team" },
    credentials: {
      extra: [
        { id: "accessKeyId", kind: "secret", scope: "usage", label: "IAM AccessKey ID" },
        { id: "secretAccessKey", kind: "secret", scope: "usage", label: "IAM SecretAccessKey" },
        { id: "seatId", kind: "text", scope: "usage", label: "Enterprise seat ID (optional)" },
      ],
    },
  }
  const existingAccount = {
    id: "acc-team",
    provider: volcSchemaDef.id,
    variant: "api-key" as const,
    expiresAtMs: 0,
    createdAtMs: 0,
    lastUsedAtMs: 0,
    authMode: "api_key",
    credentialSource: "managed",
    health: "ready" as const,
    isExternal: false,
    hasUsageCredentials: true,
    storedUsageSecretKeys: ["accessKeyId", "secretAccessKey"],
    usageFields: { seatId: "seat-001" },
  }
  jest.mocked(replaceAccountCredential).mockResolvedValue({
    ...existingAccount,
    hasUsageCredentials: true,
  })

  // 1) Rotate only SecretAccessKey while preserving saved AccessKey ID.
  const { unmount } = render(
    <ManagedKeyAccountDialog
      definition={volcSchemaDef}
      existingAccount={existingAccount}
      open
      onOpenChange={jest.fn()}
    />
  )
  fireEvent.change(screen.getByLabelText("Subscription key"), { target: { value: "sub-key-2" } })
  fireEvent.change(screen.getByLabelText("IAM SecretAccessKey"), { target: { value: "SK-NEW" } })
  await userEvent.click(screen.getByRole("button", { name: "Save" }))
  await waitFor(() => expect(replaceAccountCredential).toHaveBeenCalledTimes(1))
  expect(replaceAccountCredential).toHaveBeenCalledWith(
    volcSchemaDef.id,
    "acc-team",
    expect.objectContaining({
      usageSecrets: { secretAccessKey: "SK-NEW" },
      usageFields: { seatId: "seat-001" },
    }),
    { ...OWNER, preserveUsageSecretKeys: ["accessKeyId"] }
  )
  unmount()

  // 2) Uncheck keep-saved-usage-credentials to clear even when seatId was prefilled.
  jest.mocked(replaceAccountCredential).mockClear()
  render(
    <ManagedKeyAccountDialog
      definition={volcSchemaDef}
      existingAccount={existingAccount}
      open
      onOpenChange={jest.fn()}
    />
  )
  fireEvent.change(screen.getByLabelText("Subscription key"), { target: { value: "sub-key-3" } })
  await userEvent.click(
    screen.getByRole("checkbox", { name: /Keep saved usage query credentials/ })
  )
  await userEvent.click(screen.getByRole("button", { name: "Save" }))
  await waitFor(() => expect(replaceAccountCredential).toHaveBeenCalledTimes(1))
  expect(replaceAccountCredential).toHaveBeenCalledWith(
    volcSchemaDef.id,
    "acc-team",
    expect.not.objectContaining({
      usageSecrets: expect.anything(),
      usageFields: expect.anything(),
    }),
    OWNER
  )
})
