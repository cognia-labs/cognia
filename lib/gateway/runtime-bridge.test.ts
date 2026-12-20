import { hasNoLeakingPii } from "@cognia/redact"
import {
  __resetInterceptorRegistryForTesting,
  registerInterceptor,
  type InterceptorRegistration,
} from "@/lib/plugin/interceptors"
import {
  dispatchGatewayRuntimeCommand,
  isGatewayRuntimeCommand,
  type GatewayPrivacyReplacement,
} from "./runtime-bridge"

jest.mock("@/lib/accounts/active-account-id", () => ({ getActiveAccountId: () => "owner" }))
jest.mock("@/lib/tauri/gateway", () => ({ gatewayGetStatus: jest.fn() }))
jest.mock("@/lib/db/settings", () => ({
  getSettings: jest.fn(async () => ({ providerSettings: {} })),
}))
jest.mock("@/lib/search/configured-search-core", () => ({ searchWithSettings: jest.fn() }))
jest.mock("@/lib/ai/provider-consumption", () => ({
  createProviderSettingsSnapshot: jest.fn((settings) => settings),
  resolveFeatureProvider: jest.fn(),
  createFeatureProviderModel: jest.fn(() => ({ modelId: "vision-model" })),
}))
jest.mock("@/lib/ai/ledgered-model-call", () => ({
  beginLedgeredGeneration: jest.fn(),
  usageOfResult: jest.fn(() => ({ inputTokens: 12, outputTokens: 4 })),
}))
jest.mock("@/lib/db/session-usage", () => ({
  recordSurfaceUsage: jest.fn(async () => null),
  swallowUsageWrite: (promise: Promise<unknown>) => void promise.catch(() => {}),
}))
jest.mock("@/lib/ai/providers/provider-attempt-options", () => ({
  resolveSubscriptionProviderCredential: jest.fn(),
}))
jest.mock("@/lib/runtime/streaming-fetch", () => ({
  getStreamingFetch: jest.fn(),
  browserDirectHeaders: jest.fn(() => ({})),
}))
jest.mock("@/lib/network/proxy-fetch", () => ({ proxyFetch: jest.fn() }))
jest.mock("ai", () => ({ generateText: jest.fn() }))

const status = jest.requireMock("@/lib/tauri/gateway").gatewayGetStatus as jest.Mock
const search = jest.requireMock("@/lib/search/configured-search-core")
  .searchWithSettings as jest.Mock
const providers = jest.requireMock("@/lib/ai/provider-consumption")
const ledger = jest.requireMock("@/lib/ai/ledgered-model-call")
const usage = jest.requireMock("@/lib/db/session-usage").recordSurfaceUsage as jest.Mock
const generate = jest.requireMock("ai").generateText as jest.Mock
const credential = jest.requireMock("@/lib/ai/providers/provider-attempt-options")
  .resolveSubscriptionProviderCredential as jest.Mock
const context = {
  requestId: "request-1",
  sessionId: "session-1",
  ownerAccountId: "owner",
  accountGeneration: 3,
  protocol: "anthropic",
  modelAlias: "vision",
  providerId: "openai",
  modelId: "vision-model",
}

function interceptor(pointId: string, handler: (value: Record<string, unknown>) => unknown) {
  registerInterceptor({
    registrationId: pointId,
    pluginId: "approved-plugin",
    pluginInstanceId: "approved-plugin#1",
    generation: 1,
    realmId: "global",
    pointId,
    semantic: pointId === "gateway.usage.recorded" ? "observe" : "transform",
    trustTier: "builtin",
    order: {},
    timeoutMs: 50,
    handler: handler as InterceptorRegistration["handler"],
    source: "interceptors",
    runtime: "frontend",
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  __resetInterceptorRegistryForTesting()
  status.mockResolvedValue({ running: true, ownerAccountId: "owner", accountGeneration: 3 })
  providers.resolveFeatureProvider.mockReturnValue({
    kind: "resolved",
    providerId: "openai",
    protocol: "openai",
    model: "default",
    apiKey: "test-only",
  })
  ledger.beginLedgeredGeneration.mockResolvedValue(null)
  credential.mockResolvedValue(null)
  generate.mockResolvedValue({ text: "A red bird", usage: { inputTokens: 12, outputTokens: 4 } })
  search.mockResolvedValue({
    results: [{ title: "Primary source", url: "https://example.com", content: "Evidence" }],
  })
})

it("recognizes only the internal gateway command family", () => {
  expect(isGatewayRuntimeCommand("gateway_privacy_prepare")).toBe(true)
  expect(isGatewayRuntimeCommand("gateway_update_config")).toBe(false)
})

it("masks text with unique canonical placeholders while preserving selectors and media", async () => {
  const body = {
    model: "vision",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Contact first@example.com" },
          { type: "text", text: "Then second@example.com" },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            },
          },
        ],
      },
    ],
  }
  const result = (await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    body,
  })) as { body: typeof body; replacements: GatewayPrivacyReplacement[] }
  expect(result.body.model).toBe("vision")
  expect(result.body.messages[0].content[2]).toEqual(body.messages[0].content[2])
  expect(result.replacements).toHaveLength(2)
  expect(
    new Set(result.replacements.map((entry: { placeholder: string }) => entry.placeholder)).size
  ).toBe(2)
  expect(hasNoLeakingPii(result.body.messages[0].content[0].text!)).toBe(true)
  expect(result.replacements.map((entry: { original: string }) => entry.original)).toEqual([
    "first@example.com",
    "second@example.com",
  ])
  expect(body.messages[0].content[0].text).toContain("first@example.com")
})

it("does not replace a literal placeholder already present in the request", async () => {
  const result = (await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    body: { input: "Literal <EMAIL_001> and first@example.com" },
  })) as { body: { input: string }; replacements: GatewayPrivacyReplacement[] }
  expect(result.body.input).toContain("<EMAIL_001>")
  expect(result.replacements[0].placeholder).not.toBe("<EMAIL_001>")
})

it("masks ordinary tool data fields while leaving encoded media untouched", async () => {
  const result = (await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    body: {
      input: { data: "first@example.com", url: "https://first:secretvalue@example.test" },
      messages: [
        {
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
              },
            },
          ],
        },
      ],
    },
  })) as {
    body: { input: { data: string; url: string } }
    replacements: GatewayPrivacyReplacement[]
  }
  expect(result.body.input.data).not.toContain("first@example.com")
  expect(result.body.input.url).not.toContain("secretvalue")
})

it("keeps clean Gemini file references opaque in both supported wire spellings", async () => {
  const reference = {
    mimeType: "image/png",
    fileUri: "https://generativelanguage.googleapis.com/v1beta/files/abc123def456",
  }
  const body = {
    contents: [
      {
        parts: [
          { fileData: reference },
          { file_data: { mime_type: "image/png", file_uri: reference.fileUri } },
          { text: "first@example.com" },
        ],
      },
    ],
  }
  const result = await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    body,
  })
  expect(result.body).toMatchObject({
    contents: [
      {
        parts: [
          { fileData: reference },
          { file_data: { mime_type: "image/png", file_uri: reference.fileUri } },
          { text: expect.not.stringContaining("first@example.com") },
        ],
      },
    ],
  })
})

it("masks smuggled PII/secrets inside Anthropic base64 source.data and Gemini fileUri/file_uri", async () => {
  const result = (await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    body: {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: "image/png",
                data: "contact alice@example.com with sk-proj-1234567890abcdefghij",
              },
            },
            {
              type: "document",
              source: {
                type: "base64",
                media_type: "application/pdf",
                data: "sk-proj-1234567890abcdefghij",
              },
            },
          ],
        },
      ],
      contents: [
        {
          parts: [
            {
              fileData: {
                mimeType: "image/png",
                fileUri: "https://user:opaque-token@example.test/image.png",
              },
            },
            {
              file_data: {
                mime_type: "application/pdf",
                file_uri:
                  "https://example.test/bob@example.com?api_key=sk-proj-1234567890abcdefghij",
              },
            },
            {
              fileData: {
                mimeType: "image/png",
                fileUri: "https://example.test/clean.png",
                file_uri: { smuggled: "charlie@example.com" },
              },
            },
          ],
        },
      ],
    },
  })) as { body: Record<string, unknown>; replacements: GatewayPrivacyReplacement[] }

  const serialized = JSON.stringify(result.body)
  expect(serialized).not.toContain("alice@example.com")
  expect(serialized).not.toContain("bob@example.com")
  expect(serialized).not.toContain("charlie@example.com")
  expect(serialized).not.toContain("opaque-token@example.test")
  expect(serialized).not.toContain("sk-proj-1234567890abcdefghij")
  expect(serialized).toContain("https://example.test/clean.png")
})

it("masks secrets or PII smuggled inside binary data: URL payloads or MIME types", async () => {
  const result = (await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    body: {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,sk-proj-1234567890abcdefghij" },
            },
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,123-45-6789" },
            },
            {
              type: "image_url",
              image_url: { url: "data:image/123-45-6789;base64,AQID" },
            },
            {
              type: "image_url",
              image_url: {
                url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
              },
            },
          ],
        },
      ],
    },
  })) as { body: Record<string, unknown>; replacements: GatewayPrivacyReplacement[] }

  const serialized = JSON.stringify(result.body)
  expect(serialized).not.toContain("sk-proj-1234567890abcdefghij")
  expect(serialized).not.toContain("123-45-6789")
  expect(serialized).toContain(
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
  )
})

it("avoids single-request placeholder collisions formed after normalization", async () => {
  const result = (await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    body: {
      messages: [
        { role: "user", content: "Literal <EMAIL_\u001b[0m001> and first@example.com" },
        { role: "user", content: "Bidi <EMAIL_\u202a002> and second@example.com" },
      ],
    },
  })) as {
    body: { messages: Array<{ content: string }> }
    replacements: GatewayPrivacyReplacement[]
  }
  expect(result.body.messages[0].content).toContain("<EMAIL_001>")
  expect(result.body.messages[1].content).toContain("<EMAIL_002>")
  const allocated = result.replacements.map((entry) => entry.placeholder)
  expect(allocated).not.toContain("<EMAIL_001>")
  expect(allocated).not.toContain("<EMAIL_002>")
  expect(new Set(allocated).size).toBe(2)
})

it("reuses scoped replacements across continuation turns and reserves prior ids", async () => {
  const turn1 = (await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    body: { input: "Reach alice@example.com or alice@example.com" },
  })) as { body: { input: string }; replacements: GatewayPrivacyReplacement[] }
  expect(turn1.replacements).toEqual([
    { placeholder: "<EMAIL_001>", original: "alice@example.com" },
  ])
  expect(turn1.body.input).toBe("Reach <EMAIL_001> or <EMAIL_001>")

  const turn2 = (await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    existingReplacements: turn1.replacements,
    body: { input: "Copy alice@example.com and bob@example.com" },
  })) as { body: { input: string }; replacements: GatewayPrivacyReplacement[] }
  expect(turn2.body.input).toBe("Copy <EMAIL_001> and <EMAIL_002>")
  expect(turn2.replacements).toEqual([
    { placeholder: "<EMAIL_001>", original: "alice@example.com" },
    { placeholder: "<EMAIL_002>", original: "bob@example.com" },
  ])

  const turn3 = (await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    existingReplacements: turn2.replacements,
    body: { input: "No new secrets here" },
  })) as { body: { input: string }; replacements: GatewayPrivacyReplacement[] }
  expect(turn3.body.input).toBe("No new secrets here")
  expect(turn3.replacements).toEqual(turn2.replacements)
})

it("preserves clean signed thinking blocks and drops stale signatures when rewriting thinking PII", async () => {
  const body = {
    messages: [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Reviewing <EMAIL_001>", signature: "sig-valid-1" },
          {
            type: "thinking",
            thinking: "Raw leak alice@example.com",
            signature: "sig-stale-2",
          },
          { type: "redacted_thinking", data: "Ev0BCgIYAhIMopaqueVendorBlob123456==" },
        ],
      },
    ],
  }
  const result = (await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    body,
  })) as {
    body: {
      messages: Array<{ content: Array<Record<string, unknown>> }>
    }
    replacements: GatewayPrivacyReplacement[]
  }
  const [cleanBlock, rewrittenBlock, redactedBlock] = result.body.messages[0].content
  expect(cleanBlock).toEqual({
    type: "thinking",
    thinking: "Reviewing <EMAIL_001>",
    signature: "sig-valid-1",
  })
  expect(rewrittenBlock.thinking).not.toContain("alice@example.com")
  expect(rewrittenBlock.signature).toBeUndefined()
  expect(redactedBlock).toEqual({
    type: "redacted_thinking",
    data: "Ev0BCgIYAhIMopaqueVendorBlob123456==",
  })
})

it("masks tool argument fields, dynamic keys, media sibling text, and preserves Ollama images", async () => {
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
  const body = {
    model: "llava",
    messages: [
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_01",
            name: "create_user",
            input: {
              name: "alice@example.com",
              audio: "sk-proj-1234567890abcdefghij",
              type: "image",
              text: "bob@example.com",
              "charlie@example.com": "admin",
            },
          },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: png },
            text: "smuggled@example.com",
          },
        ],
      },
      {
        role: "user",
        content: "Describe for dave@example.com",
        images: [png],
      },
    ],
  }
  const result = (await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    body,
  })) as {
    body: {
      messages: Array<Record<string, unknown>>
    }
    replacements: GatewayPrivacyReplacement[]
  }
  const assistantContent = result.body.messages[0].content as Array<Record<string, unknown>>
  const toolUse = assistantContent[0]
  expect(toolUse.name).toBe("create_user")
  expect(toolUse.id).toBe("toolu_01")
  const toolInput = toolUse.input as Record<string, unknown>
  expect(toolInput.name).not.toContain("alice@example.com")
  expect(toolInput.audio).not.toContain("sk-proj-")
  expect(toolInput.text).not.toContain("bob@example.com")
  expect(Object.keys(toolInput)).not.toContain("charlie@example.com")
  expect(Object.values(toolInput)).toContain("admin")

  const imageBlock = assistantContent[1]
  expect((imageBlock.source as Record<string, unknown>).data).toBe(png)
  expect(imageBlock.text).not.toContain("smuggled@example.com")

  const ollamaUser = result.body.messages[1]
  expect(ollamaUser.content).not.toContain("dave@example.com")
  expect(ollamaUser.images).toEqual([png])
})

it("refuses to exempt PII or API keys smuggled inside protocol ID or signature fields", async () => {
  const result = (await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    body: {
      model: "gpt-5",
      thoughtSignature: "smuggled-top-level@example.com",
      messages: [
        {
          role: "user",
          id: "alice@example.com",
          tool_call_id: "sk-proj-1234567890abcdefghij",
          signature: "bob@example.com",
          content: "hello",
        },
        {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "clean thought",
              signature: "sk-proj-1234567890abcdefghij",
            },
          ],
        },
      ],
    },
  })) as { body: Record<string, unknown>; replacements: GatewayPrivacyReplacement[] }
  const serialized = JSON.stringify(result.body)
  expect(serialized).not.toContain("smuggled-top-level@example.com")
  expect(serialized).not.toContain("alice@example.com")
  expect(serialized).not.toContain("bob@example.com")
  expect(serialized).not.toContain("sk-proj-1234567890abcdefghij")
  expect(result.body.model).toBe("gpt-5")
})

it("protects OpenAI string file_data, Anthropic tool names, Gemini parts thoughtSignature, and blocks smuggled media/ID PII", async () => {
  const pdfDataUrl = "data:application/pdf;base64,JVBERi0xLjQKMSAwIG9iago8PC9UeXBlL0NhdGFsb2c+Pg=="
  const textDataUrl = `data:text/plain;base64,${Buffer.from("email alice@example.com").toString("base64")}`
  const result = (await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    reservedPlaceholders: ["<EMAIL_001>"],
    body: {
      tools: [
        {
          name: "AB1234567",
          description: "Contact bob@example.com",
          input_schema: { type: "object" },
        },
      ],
      contents: [
        {
          parts: [{ thoughtSignature: "EAAB_valid_protobuf_sig_1234567890" }],
        },
      ],
      input: [
        { type: "input_file", file_data: pdfDataUrl },
        { type: "input_image", image_url: textDataUrl },
      ],
      messages: [
        {
          role: "user",
          id: "123-45-6789",
          tool_call_id: "call-sk-proj-1234567890abcdefghij",
          content: [
            {
              type: "input_audio",
              input_audio: {
                data: "alice@example.com sk-proj-1234567890abcdefghij",
                format: "bob@example.com",
              },
            },
          ],
        },
      ],
      metadata: { nested: { "carol@example.com": "owner" } },
    },
  })) as { body: Record<string, unknown>; replacements: GatewayPrivacyReplacement[] }

  const body = result.body as {
    tools: Array<{ name: string; description: string }>
    contents: Array<{ parts: Array<{ thoughtSignature: string }> }>
    input: Array<{ file_data?: string; image_url?: string }>
    messages: Array<{
      id: string
      tool_call_id: string
      content: Array<{ input_audio: { data: string; format: string } }>
    }>
    metadata: { nested: Record<string, string> }
  }
  // OpenAI string file_data PDF is preserved untouched; text/plain base64 is decoded & masked
  expect(body.input[0].file_data).toBe(pdfDataUrl)
  const decodedTextUrl = Buffer.from(body.input[1].image_url!.split(",")[1]!, "base64").toString(
    "utf-8"
  )
  expect(decodedTextUrl).not.toContain("alice@example.com")
  // Anthropic tool name inside tools[] array is preserved; description is masked
  expect(body.tools[0].name).toBe("AB1234567")
  expect(body.tools[0].description).not.toContain("bob@example.com")
  // Gemini parts[] thoughtSignature starting with EAA is preserved
  expect(body.contents[0].parts[0].thoughtSignature).toBe("EAAB_valid_protobuf_sig_1234567890")
  // Smuggled SSN / prefixed uppercase API key / plain-text audio payload are masked
  expect(body.messages[0].id).not.toContain("123-45-6789")
  expect(body.messages[0].tool_call_id).not.toContain("sk-proj-")
  expect(body.messages[0].content[0].input_audio.data).not.toContain("alice@example.com")
  expect(body.messages[0].content[0].input_audio.format).not.toContain("bob@example.com")
  // Nested metadata keys are masked
  expect(Object.keys(body.metadata.nested)).not.toContain("carol@example.com")
  // reservedPlaceholders kept <EMAIL_001> unallocated
  expect(result.replacements.map((r) => r.placeholder)).not.toContain("<EMAIL_001>")
})

async function withBufferUndefined<T>(run: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Buffer")
  Object.defineProperty(globalThis, "Buffer", {
    value: undefined,
    configurable: true,
    writable: true,
  })
  try {
    return await run()
  } finally {
    if (descriptor) {
      Object.defineProperty(globalThis, "Buffer", descriptor)
    }
  }
}

it("masks >100 KB text/plain base64 data URLs without stack overflow when Buffer is undefined", async () => {
  const prefix = "a".repeat(150_000)
  const rawText = `${prefix} contact alice@example.com`
  const largeTextDataUrl = `data:text/plain;base64,${Buffer.from(rawText, "utf-8").toString("base64")}`

  const result = await withBufferUndefined(
    () =>
      dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
        ...context,
        body: {
          input: [{ type: "input_file", file_data: largeTextDataUrl }],
        },
      }) as Promise<{
        body: { input: Array<{ file_data: string }> }
        replacements: GatewayPrivacyReplacement[]
      }>
  )

  const maskedDataUrl = result.body.input[0]!.file_data
  expect(maskedDataUrl).toMatch(/^data:text\/plain;base64,[A-Za-z0-9+/]+={0,2}$/)
  expect(maskedDataUrl).not.toBe(largeTextDataUrl)
  const decoded = Buffer.from(
    maskedDataUrl.slice(maskedDataUrl.indexOf(",") + 1),
    "base64"
  ).toString("utf-8")
  expect(decoded).not.toContain("alice@example.com")
  expect(decoded).toBe(`${prefix} contact <EMAIL_001>`)
  expect(hasNoLeakingPii(decoded)).toBe(true)
  expect(result.replacements).toEqual([
    { placeholder: "<EMAIL_001>", original: "alice@example.com" },
  ])
})

it("decodes and masks URL-safe base64 (- and _) text/plain data URLs when Buffer is undefined", async () => {
  const firstRaw = "ab>cd? contact alice@example.com"
  const secondRaw = "ab>cd? 联系 bob@example.com!!"
  const firstPayload = Buffer.from(firstRaw, "utf-8").toString("base64url")
  const secondPayload = Buffer.from(secondRaw, "utf-8").toString("base64url")
  expect(firstPayload).toContain("-")
  expect(firstPayload).toContain("_")
  expect(firstPayload.length % 4).toBe(3)
  expect(secondPayload).toContain("-")
  expect(secondPayload).toContain("_")
  expect(secondPayload.length % 4).toBe(2)

  const firstDataUrl = `data:text/plain;base64,${firstPayload}`
  const secondDataUrl = `data:text/plain;base64,${secondPayload}`

  const result = await withBufferUndefined(
    () =>
      dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
        ...context,
        body: {
          input: [
            { type: "input_file", file_data: firstDataUrl },
            { type: "input_image", image_url: secondDataUrl },
          ],
        },
      }) as Promise<{
        body: { input: Array<{ file_data?: string; image_url?: string }> }
        replacements: GatewayPrivacyReplacement[]
      }>
  )

  const maskedFirst = result.body.input[0]!.file_data!
  const maskedSecond = result.body.input[1]!.image_url!
  expect(maskedFirst).toMatch(/^data:text\/plain;base64,[A-Za-z0-9+/]+={0,2}$/)
  expect(maskedSecond).toMatch(/^data:text\/plain;base64,[A-Za-z0-9+/]+={0,2}$/)
  expect(maskedFirst).not.toBe(firstDataUrl)
  expect(maskedSecond).not.toBe(secondDataUrl)

  const decodedFirst = Buffer.from(
    maskedFirst.slice(maskedFirst.indexOf(",") + 1),
    "base64"
  ).toString("utf-8")
  const decodedSecond = Buffer.from(
    maskedSecond.slice(maskedSecond.indexOf(",") + 1),
    "base64"
  ).toString("utf-8")
  expect(decodedFirst).toBe("ab>cd? contact <EMAIL_001>")
  expect(decodedSecond).toBe("ab>cd? 联系 <EMAIL_002>!!")
  expect(hasNoLeakingPii(decodedFirst)).toBe(true)
  expect(hasNoLeakingPii(decodedSecond)).toBe(true)
  expect(result.replacements).toEqual([
    { placeholder: "<EMAIL_001>", original: "alice@example.com" },
    { placeholder: "<EMAIL_002>", original: "bob@example.com" },
  ])
})

it("refuses a stale account generation before exposing request text", async () => {
  status.mockResolvedValue({ ownerAccountId: "owner", accountGeneration: 4 })
  const hook = jest.fn((value) => value)
  interceptor("gateway.request.prepare", hook)
  await expect(
    dispatchGatewayRuntimeCommand("gateway_middleware_request", {
      ...context,
      body: { input: "hello" },
    })
  ).rejects.toThrow("gateway_account_changed")
  expect(hook).not.toHaveBeenCalled()
})

it("dispatches raw wire bodies at the dedicated point", async () => {
  interceptor("gateway.request.prepare", (value) => ({ ...value, body: { input: "rewritten" } }))
  await expect(
    dispatchGatewayRuntimeCommand("gateway_middleware_request", {
      ...context,
      body: { input: "original" },
    })
  ).resolves.toEqual({ body: { input: "rewritten" } })
})

it("rejects an interceptor that changes the caller or deployment", async () => {
  interceptor("gateway.provider.prepare", (value) => ({ ...value, providerId: "other" }))
  await expect(
    dispatchGatewayRuntimeCommand("gateway_middleware_provider", { ...context, body: {} })
  ).rejects.toThrow(/providerId/)
})

it("rejects an in-place identity mutation rather than trusting a mutated input", async () => {
  interceptor("gateway.request.prepare", (value) => {
    value.ownerAccountId = "other"
    return value
  })
  await expect(
    dispatchGatewayRuntimeCommand("gateway_middleware_request", { ...context, body: {} })
  ).rejects.toThrow(/ownerAccountId/)
})

it("fails closed when a gateway transform exceeds its registered deadline", async () => {
  jest.useFakeTimers()
  try {
    interceptor("gateway.request.prepare", async () => new Promise(() => {}))
    const pending = dispatchGatewayRuntimeCommand("gateway_middleware_request", {
      ...context,
      body: {},
    })
    const failure = expect(pending).rejects.toThrow(/timed out|timeout/i)
    await jest.advanceTimersByTimeAsync(60)
    await failure
  } finally {
    jest.useRealTimers()
  }
})

it("cannot drop a stream event by returning null", async () => {
  interceptor("gateway.stream.transform", (value) => ({ ...value, data: null }))
  await expect(
    dispatchGatewayRuntimeCommand("gateway_middleware_event", {
      ...context,
      event: "content_block_delta",
      data: { delta: "hello" },
    })
  ).rejects.toThrow("gateway_invalid_stream_event")
})

it("observes usage without accepting a rewritten accounting record", async () => {
  const observer = jest.fn(() => ({ usage: { inputTokens: 0 } }))
  interceptor("gateway.usage.recorded", observer)
  await expect(
    dispatchGatewayRuntimeCommand("gateway_middleware_usage", {
      ...context,
      usage: { inputTokens: 12 },
    })
  ).resolves.toEqual({ recorded: true })
  expect(observer).toHaveBeenCalledWith(
    expect.objectContaining({ usage: { inputTokens: 12 } }),
    expect.anything()
  )
})

it("reuses configured search policy and a pinned synthesis model", async () => {
  const result = await dispatchGatewayRuntimeCommand("gateway_bridge_search", {
    ...context,
    query: "public subject",
    maxResults: 3,
  })
  expect(search).toHaveBeenCalledWith(
    "public subject",
    expect.objectContaining({
      options: expect.objectContaining({ maxResults: 3 }),
      settings: expect.anything(),
    })
  )
  expect(providers.resolveFeatureProvider).toHaveBeenCalledWith(
    expect.objectContaining({
      providerId: "openai",
      selectionMode: "explicit-provider",
      fallbackMode: "none",
    }),
    expect.anything()
  )
  expect(result.text).toBe("A red bird")
  expect(usage).toHaveBeenCalledWith(
    expect.objectContaining({
      surface: "gateway",
      scopeId: "session-1",
      operationId: "bridge:request-1:search",
    })
  )
})

it("bounds UTF-8 prompt bytes before running search or generation", async () => {
  await expect(
    dispatchGatewayRuntimeCommand("gateway_bridge_search", {
      ...context,
      query: "界".repeat(22_000),
    })
  ).rejects.toThrow("gateway_bridge_prompt_too_large")
  expect(search).not.toHaveBeenCalled()
  expect(generate).not.toHaveBeenCalled()
  expect(ledger.beginLedgeredGeneration).not.toHaveBeenCalled()
})

it("bounds the final search synthesis prompt before reserving or generating", async () => {
  search.mockResolvedValue({ results: [{ content: "evidence ".repeat(9_000) }] })
  await expect(
    dispatchGatewayRuntimeCommand("gateway_bridge_search", { ...context, query: "Find evidence" })
  ).rejects.toThrow("gateway_bridge_prompt_too_large")
  expect(search).toHaveBeenCalledTimes(1)
  expect(generate).not.toHaveBeenCalled()
  expect(ledger.beginLedgeredGeneration).not.toHaveBeenCalled()
})

it("refuses unavailable credentials without changing providers", async () => {
  providers.resolveFeatureProvider.mockReturnValue({ kind: "unresolved", reason: "missing key" })
  await expect(
    dispatchGatewayRuntimeCommand("gateway_bridge_vision", {
      ...context,
      prompt: "Describe",
      images: ["data:image/png;base64,AQID"],
    })
  ).rejects.toThrow("gateway_bridge_credentials_unavailable")
  expect(generate).not.toHaveBeenCalled()
})

it("refuses a credential changed since the native snapshot was accepted", async () => {
  await expect(
    dispatchGatewayRuntimeCommand("gateway_bridge_vision", {
      ...context,
      expectedCredentialHash: "0".repeat(64),
      prompt: "Describe",
      images: ["data:image/png;base64,AQID"],
    })
  ).rejects.toThrow("gateway_bridge_credential_changed")
  expect(generate).not.toHaveBeenCalled()
  expect(search).not.toHaveBeenCalled()
})

it("uses a native one-use ticket without resolving or recording the provider secret again", async () => {
  const hash = "a".repeat(64)
  await dispatchGatewayRuntimeCommand("gateway_bridge_vision", {
    ...context,
    expectedCredentialHash: hash,
    nativeLease: {
      baseUrl: "http://127.0.0.1:8317/v1",
      secret: "one-use-test-ticket",
      modelId: "vision-model",
      credentialHash: hash,
    },
    prompt: "Describe",
    images: ["data:image/png;base64,AQID"],
  })
  expect(providers.createProviderSettingsSnapshot).toHaveBeenCalledWith(
    expect.objectContaining({
      providerSettings: {},
      customProviders: [
        expect.objectContaining({
          apiKey: "one-use-test-ticket",
          baseURL: "http://127.0.0.1:8317/v1",
        }),
      ],
    })
  )
  expect(credential).not.toHaveBeenCalled()
  expect(usage).not.toHaveBeenCalled()
})

it("rejects a remote native-lease endpoint before any call", async () => {
  const hash = "a".repeat(64)
  await expect(
    dispatchGatewayRuntimeCommand("gateway_bridge_vision", {
      ...context,
      expectedCredentialHash: hash,
      nativeLease: {
        baseUrl: "https://example.com/v1",
        secret: "test-ticket",
        modelId: "vision-model",
        credentialHash: hash,
      },
      prompt: "Describe",
      images: ["data:image/png;base64,AQID"],
    })
  ).rejects.toThrow("gateway_invalid_native_lease")
  expect(generate).not.toHaveBeenCalled()
})

it("requires the selected subscription account instead of falling back to a manual key", async () => {
  await expect(
    dispatchGatewayRuntimeCommand("gateway_bridge_vision", {
      ...context,
      accountId: "account-b",
      prompt: "Describe",
      images: ["data:image/png;base64,AQID"],
    })
  ).rejects.toThrow("gateway_bridge_credentials_unavailable")
  expect(credential).toHaveBeenCalledWith("openai", expect.anything(), "account-b")
  expect(generate).not.toHaveBeenCalled()
})

it("uses a selected subscription credential only in a transient provider snapshot", async () => {
  credential.mockResolvedValue({
    apiKey: "transient-test-key",
    baseURL: "https://provider.example/v1",
  })
  await dispatchGatewayRuntimeCommand("gateway_bridge_vision", {
    ...context,
    accountId: "account-b",
    prompt: "Describe",
    images: ["data:image/png;base64,AQID"],
  })
  expect(providers.createProviderSettingsSnapshot).toHaveBeenCalledWith(
    expect.objectContaining({
      providerSettings: {
        openai: expect.objectContaining({ providerId: "openai", apiKey: "transient-test-key" }),
      },
    })
  )
})

it("uses only inline image bytes, a gated prompt, and the existing generation lease", async () => {
  const lease = {
    options: { maxRetries: 0, maxOutputTokens: 64 },
    succeeded: jest.fn(),
    failed: jest.fn(),
  }
  ledger.beginLedgeredGeneration.mockResolvedValue(lease)
  const result = await dispatchGatewayRuntimeCommand("gateway_bridge_vision", {
    ...context,
    prompt: "Describe",
    images: ["data:image/png;base64,AQID"],
  })
  expect(result.text).toBe("A red bird")
  expect(generate).toHaveBeenCalledWith(
    expect.objectContaining({ maxRetries: 0, maxOutputTokens: 64, messages: expect.any(Array) })
  )
  expect(lease.succeeded).toHaveBeenCalledWith({ inputTokens: 12, outputTokens: 4 })
})

it.each(["https://example.com/private.png", "file:///private.png"])(
  "rejects image locations without fetching them: %s",
  async (image) => {
    await expect(
      dispatchGatewayRuntimeCommand("gateway_bridge_vision", {
        ...context,
        prompt: "Describe",
        images: [image],
      })
    ).rejects.toThrow("gateway_bridge_inline_images_required")
    expect(generate).not.toHaveBeenCalled()
  }
)

it("does not send text that still fails the canonical PII gate", async () => {
  await expect(
    dispatchGatewayRuntimeCommand("gateway_bridge_vision", {
      ...context,
      prompt: "Email first@example.com",
      images: ["data:image/png;base64,AQID"],
    })
  ).rejects.toThrow("gateway_bridge_pii_blocked")
  expect(generate).not.toHaveBeenCalled()
})

it("settles a failed provider call once and discards results after an account change", async () => {
  const lease = { options: { maxRetries: 0 }, succeeded: jest.fn(), failed: jest.fn() }
  ledger.beginLedgeredGeneration.mockResolvedValue(lease)
  generate.mockRejectedValueOnce(new Error("provider failed"))
  await expect(
    dispatchGatewayRuntimeCommand("gateway_bridge_vision", {
      ...context,
      prompt: "Describe",
      images: ["data:image/png;base64,AQID"],
    })
  ).rejects.toThrow("provider failed")
  expect(lease.failed).toHaveBeenCalledTimes(1)
  generate.mockImplementationOnce(async () => {
    status.mockResolvedValue({ ownerAccountId: "other", accountGeneration: 4 })
    return { text: "discarded", usage: {} }
  })
  await expect(
    dispatchGatewayRuntimeCommand("gateway_bridge_vision", {
      ...context,
      prompt: "Describe",
      images: ["data:image/png;base64,AQID"],
    })
  ).rejects.toThrow("gateway_account_changed")
})

it("masks bank cards in protocol IDs and plaintext PII in vendor signatures or untyped media fields", async () => {
  const result = (await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    body: {
      messages: [
        {
          role: "user",
          id: "4111-1111-1111-1111",
          content: [
            { type: "text", text: "hi" },
            { type: "input_audio", input_audio: { data: "4111-1111-1111-1111" } },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "thinking", thinking: "ok", signature: "123-45-6789" }],
        },
      ],
    },
  })) as { body: Record<string, unknown> }
  const wire = JSON.stringify(result.body)
  expect(wire).not.toContain("4111-1111-1111-1111")
  expect(wire).not.toContain("123-45-6789")
})

it("preserves prototype-shaped JSON fields during masking", async () => {
  const result = (await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    body: { ["__proto__"]: { note: "hello" } },
  })) as { body: Record<string, unknown> }
  expect(Object.hasOwn(result.body, "__proto__")).toBe(true)
})

it("masks SystemOne text & question PII while keeping binary input image data intact", async () => {
  const pngB64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=="
  const result = (await dispatchGatewayRuntimeCommand("gateway_privacy_prepare", {
    ...context,
    body: {
      model: "gemini-decision-2",
      input: [
        { type: "text", text: "Reach me at alice@example.com" },
        { type: "image", mime_type: "image/png", data: pngB64 },
      ],
      questions: {
        contact: {
          type: "noul",
          instructions: "Does this mention bob@example.com?",
        },
      },
    },
  })) as {
    body: {
      input: Array<Record<string, unknown>>
      questions: { contact: { instructions: string } }
    }
  }
  expect(result.body.input[0].text).not.toContain("alice@example.com")
  expect(result.body.input[1].data).toBe(pngB64)
  expect(result.body.questions.contact.instructions).not.toContain("bob@example.com")
})
