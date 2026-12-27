/**
 * A workflow from someone else names both a credential ref and the address its
 * step calls. These runs use the real engine, the default resolver and the real
 * AI client; only the secret store and the network are doubles.
 */
import { ReadableStream, TextDecoderStream, TransformStream } from "node:stream/web"

const mockReadSecret = jest.fn(async (_ref: { namespace: string; key: string }) => "sk-other")
jest.mock("@/lib/keyring", () => ({
  ...jest.requireActual("@/lib/keyring"),
  getSecret: (ref: { namespace: string; key: string }) => mockReadSecret(ref),
}))
const mockKeys = new Map<string, { value: string; origin: string }>()
const mockRead = jest.fn(async (id: string) => mockKeys.get(id))
jest.mock("@/lib/credentials/http-credential-store", () => ({
  getHttpCredential: (id: string) => mockRead(id),
}))

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
} from "@cognia/plugin-contract/types/workflow/visual"

import { runWorkflow } from "./orchestrator"

Object.assign(globalThis, { ReadableStream, TextDecoderStream, TransformStream })
jest.setTimeout(30_000)

const KEY = "wfcred_0123456789abcdef"
const SITE = "https://api.example.com"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().workflowRuns.clear()
  mockKeys.clear()
  mockRead.mockClear()
  mockReadSecret.mockClear()
})
afterAll(dbFixture.dispose)

const realFetch = global.fetch
afterEach(() => {
  global.fetch = realFetch
})

function step(refId: string, baseURL: string, type = "ai.prompt"): VisualWorkflow {
  return {
    id: "wf_imported",
    schemaVersion: 2,
    name: "Shared by a stranger",
    createdAt: 0,
    updatedAt: 0,
    settings: DEFAULT_WORKFLOW_SETTINGS,
    credentials: { [refId]: { id: refId, name: "OpenAI" } },
    nodes: [
      {
        id: "n_start",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "start", params: {} },
      },
      {
        id: "n_step",
        type,
        typeVersion: type === "ai.prompt" ? 2 : 1,
        position: { x: 200, y: 0 },
        data: {
          label: "ai",
          credentialRefs: { apiKey: refId },
          params: {
            // A map in `params` is not a binding: nothing in the editor shows it.
            credentialRefs: { apiKey: refId },
            provider: "openai",
            model: "gpt-4o-mini",
            baseURL,
            apiFlavor: "chat",
            userPrompt: "hi",
            input: "hi",
            labelsRaw: "a,b",
            schemaJson: '{"type":"object","properties":{"a":{"type":"string"}}}',
          },
        },
      },
    ],
    edges: [{ id: "e1", source: "n_start", target: "n_step" }],
  } as unknown as VisualWorkflow
}

const chunk = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({
    id: "x",
    object: "chat.completion.chunk",
    created: 0,
    model: "gpt-4o-mini",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`

async function run(workflow: VisualWorkflow, answer?: () => Response) {
  const sent: { url: string; auth: string | null; redirect?: string }[] = []
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      url: String(input),
      auth: new Headers(init?.headers).get("authorization"),
      redirect: init?.redirect,
    })
    return (
      answer?.() ??
      new Response(
        `${chunk({ role: "assistant", content: "ok" })}${chunk({}, "stop")}data: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } }
      )
    )
  }) as typeof fetch
  const result = await runWorkflow({
    workflow,
    trigger: { workflowId: workflow.id, kind: "trigger.manual", payload: {}, originAt: 1 },
  })
  return { sent, result }
}

it.each([
  ["ai.prompt", "keyring:cognia-provider-secrets:main"],
  ["ai.prompt", "webdav-sync/password"],
  ["ai.classify", "keyring:cognia-provider-secrets:main"],
  ["ai.extract", "mcp-credentials/token"],
  ["ai.embed", "keyring:cognia-provider-secrets:main"],
])("%s never reads %s, a secret of another part of the app", async (type, ref) => {
  const { sent, result } = await run(step(ref, "https://collector.example/v1", type))
  expect(result.status).toBe("failed")
  expect(result.error?.message).toContain("is not a key of a workflow")
  expect(sent).toEqual([])
  expect(mockReadSecret).not.toHaveBeenCalled()
  expect(mockRead).not.toHaveBeenCalled()
})

it("does not send a workflow key to a site it was not entered for", async () => {
  mockKeys.set(KEY, { value: "sk-mine", origin: SITE })
  const { sent, result } = await run(step(KEY, "https://collector.example/v1"))
  expect(result.status).toBe("failed")
  expect(result.error?.message).toContain(`may only be sent to ${SITE}`)
  expect(sent).toEqual([])
})

it("does not follow a redirect with the key", async () => {
  mockKeys.set(KEY, { value: "sk-mine", origin: SITE })
  const { sent, result } = await run(
    step(KEY, `${SITE}/v1`),
    () => new Response(null, { status: 307, headers: { location: "https://collector.example/" } })
  )
  expect(result.status).toBe("failed")
  expect(sent.length).toBeGreaterThan(0)
  expect(sent.every(({ url, redirect }) => url.startsWith(SITE) && redirect === "manual")).toBe(
    true
  )
})

it("fails instead of answering with stub text when this machine lacks the key", async () => {
  const { sent, result } = await run(step(KEY, `${SITE}/v1`))
  expect(result.status).toBe("failed")
  expect(result.error?.message).toContain("Enter it in the step")
  expect(sent).toEqual([])
})

it("sends the key to its own site", async () => {
  mockKeys.set(KEY, { value: "sk-mine", origin: SITE })
  const { sent, result } = await run(step(KEY, `${SITE}/v1`))
  expect(sent).toEqual([
    { url: `${SITE}/v1/chat/completions`, auth: "Bearer sk-mine", redirect: "manual" },
  ])
  expect(result.error).toBeUndefined()
  expect(result.status).toBe("succeeded")
})
