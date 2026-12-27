import {
  createOcrCredentialsResolver,
  getOcrSecret,
  setOcrSecret,
  clearOcrSecret,
  resolveMainProviderConnection,
  OCR_KEYRING_NAMESPACE,
} from "./credentials"

const getSecret = jest.fn()
const setSecret = jest.fn()
const clearSecret = jest.fn()
jest.mock("@/lib/keyring", () => ({
  getSecret: (...args: unknown[]) => getSecret(...args),
  setSecret: (...args: unknown[]) => setSecret(...args),
  clearSecret: (...args: unknown[]) => clearSecret(...args),
}))

const getSettings = jest.fn()
jest.mock("@/lib/db/settings", () => ({
  getSettings: () => getSettings(),
}))

beforeEach(() => {
  getSecret.mockReset()
  setSecret.mockReset()
  clearSecret.mockReset()
  getSettings.mockReset()
  getSettings.mockResolvedValue({
    defaultProvider: "anthropic",
    providerSettings: {},
    customProviders: [],
  })
})

describe("OCR secret keyring helpers", () => {
  it("reads a secret under the ocr namespace keyed by provider:key", async () => {
    getSecret.mockResolvedValue("sk-123")
    const v = await getOcrSecret("mistral-ocr", "apiKey")
    expect(v).toBe("sk-123")
    expect(getSecret).toHaveBeenCalledWith({
      namespace: OCR_KEYRING_NAMESPACE,
      key: "mistral-ocr:apiKey",
    })
  })

  it("writes a non-empty secret and clears on empty", async () => {
    await setOcrSecret("mistral-ocr", "apiKey", "sk-9")
    expect(setSecret).toHaveBeenCalledWith(
      { namespace: OCR_KEYRING_NAMESPACE, key: "mistral-ocr:apiKey" },
      "sk-9"
    )
    await setOcrSecret("mistral-ocr", "apiKey", "")
    expect(clearSecret).toHaveBeenCalledWith({
      namespace: OCR_KEYRING_NAMESPACE,
      key: "mistral-ocr:apiKey",
    })
  })

  it("clears a secret explicitly", async () => {
    await clearOcrSecret("ocr-space", "apiKey")
    expect(clearSecret).toHaveBeenCalledWith({
      namespace: OCR_KEYRING_NAMESPACE,
      key: "ocr-space:apiKey",
    })
  })
})

describe("resolveMainProviderConnection", () => {
  it("returns the key with the address and headers of its row", async () => {
    getSettings.mockResolvedValue({
      // The user chose this OCR provider; the data policy binds only automatic picks.
      autoRouting: { enabled: false, dataPolicy: { locality: "local-only" } },
      providerSettings: {
        openai: {
          enabled: true,
          apiKey: "sk-relay",
          baseURL: "https://relay.example.com/v1",
          customHeaders: { "x-tenant": "acme" },
        },
      },
    })
    expect(await resolveMainProviderConnection("openai")).toEqual({
      apiKey: "sk-relay",
      baseURL: "https://relay.example.com/v1",
      headers: { "x-tenant": "acme" },
    })
  })

  it("returns a configured endpoint that needs no key", async () => {
    getSettings.mockResolvedValue({
      providerSettings: { openai: { enabled: true, baseURL: "http://192.168.1.5:8000/v1" } },
    })
    expect(await resolveMainProviderConnection("openai")).toMatchObject({
      apiKey: undefined,
      baseURL: "http://192.168.1.5:8000/v1",
    })
  })

  it.each([
    ["no row", {}],
    ["no key for the vendor's own API", { openai: { enabled: true } }],
    ["a disabled row", { openai: { enabled: false, apiKey: "sk" } }],
  ])("returns null with %s", async (_label, providerSettings) => {
    getSettings.mockResolvedValue({ providerSettings })
    expect(await resolveMainProviderConnection("openai")).toBeNull()
  })
})

describe("createOcrCredentialsResolver", () => {
  it("collects only the declared keys that have stored values", async () => {
    const readSecret = jest.fn(async (_p: string, k: string) => (k === "apiKey" ? "v" : null))
    const getMainProviderConnection = jest.fn(async () => ({ apiKey: "main" }))
    const resolve = createOcrCredentialsResolver({ readSecret, getMainProviderConnection })
    const creds = await resolve("aws-textract", ["apiKey", "secretAccessKey"])
    expect(creds.secrets).toEqual({ apiKey: "v" })
    expect(creds.getMainProviderConnection).toBe(getMainProviderConnection)
    expect(readSecret).toHaveBeenCalledTimes(2)
  })

  it("defaults to the real keyring + main-provider resolver", async () => {
    getSecret.mockResolvedValue("kv")
    const resolve = createOcrCredentialsResolver()
    const creds = await resolve("mistral-ocr", ["apiKey"])
    expect(creds.secrets).toEqual({ apiKey: "kv" })
    expect(typeof creds.getMainProviderConnection).toBe("function")
  })
})
