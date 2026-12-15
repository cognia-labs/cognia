// Offline companion for the opt-in resolver test in lib/claude/build-options.test.ts.
// Keep this inside the sidecar so Jest never loads the provider or plugin runtime.
import { asSchema, type ToolSet } from "ai"
import type { SendOptions } from "../src/shared/wire/inbound.ts"
import type { ConversationMessage } from "../src/shared/wire/conversation.ts"
import { dispatchAiSdk } from "../src/runtimes/ai-sdk/index.ts"

interface FirstRequest {
  tools: ToolSet
  system?: string | ConversationMessage[]
  instructions?: string | ConversationMessage[]
  messages: ConversationMessage[]
  model: unknown
  activeTools?: string[]
  prepareStep?(args: Record<string, unknown>): { activeTools?: string[] } | undefined
}

function systemText(value?: string | ConversationMessage[]) {
  if (typeof value === "string") return [value]
  return (value ?? [])
    .filter((m) => m.role === "system")
    .map(({ content }) =>
      Array.isArray(content) ? content.map((p) => p.text).join("\n") : content
    )
}

async function capture(name: string, options: SendOptions) {
  const done = Promise.withResolvers<void>()
  let request: FirstRequest | undefined
  const session = dispatchAiSdk({
    provider: "openai",
    sessionId: "prefix-" + name,
    firstPrompt: "read the workspace",
    sendOptions: { ...options, providerCredentials: { protocol: "openai", apiKey: "fixture" } },
    log() {},
    emit(event) {
      if (event.type === "turn_settled" || event.type === "session_ended") done.resolve()
    },
    streamText(args) {
      request ??= args as unknown as FirstRequest
      return {
        fullStream: (async function* () {
          yield { type: "text-delta", text: "ok" }
          yield { type: "finish", finishReason: "stop" }
        })(),
        response: Promise.resolve({ messages: [] }),
        usage: Promise.resolve({ inputTokens: 100, outputTokens: 3 }),
      }
    },
  })
  if (!session) throw new Error("No AI SDK session for " + name)
  try {
    await done.promise
    if (!request) throw new Error("No streamText request for " + name)
    const { messages, model } = request
    const step = await request.prepareStep?.({ steps: [], stepNumber: 0, messages, model })
    const tools = step?.activeTools ?? request.activeTools ?? Object.keys(request.tools)
    const definitions = []
    for (const toolName of tools) {
      const tool = request.tools[toolName]
      if (!tool) throw new Error("Missing active tool " + toolName)
      definitions.push({
        name: toolName,
        description: tool.description ?? "",
        input_schema: await asSchema(tool.inputSchema).jsonSchema,
      })
    }
    const system = [request.system, request.instructions, messages]
      .flatMap((m) => systemText(m))
      .join("\n\n")
    return { system, schemas: JSON.stringify(definitions), tools }
  } finally {
    session.closeInput()
    await session.closed
  }
}

let input = ""
for await (const chunk of process.stdin.setEncoding("utf8")) input += chunk
const options: Record<string, SendOptions> = JSON.parse(input)
const results: Record<string, Awaited<ReturnType<typeof capture>>> = {}
for (const [name, optionsForCase] of Object.entries(options))
  results[name] = await capture(name, optionsForCase)
process.stdout.write(JSON.stringify(results))
