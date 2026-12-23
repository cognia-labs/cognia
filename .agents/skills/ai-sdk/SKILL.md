---
name: ai-sdk
description: >-
  Build or diagnose Cognia features that use Vercel AI SDK APIs such as
  generateText, streamText, embed, tools, structured output or UIMessage. Use
  for provider/model integration, streaming, tool calls, embeddings, usage
  accounting, and AI SDK type or migration errors.
---

# AI SDK in Cognia

Cognia runs AI SDK 7. Older names such as `system`, `onFinish` and `fullStream`
mostly still work as deprecated aliases, and code from memory is usually v5 or
v6. Check the installed copy before writing a call:

- `package.json` pins `ai` and the provider adapters.
- `node_modules/ai/docs/` is the documentation for that exact version.
- `node_modules/ai/docs/08-migration-guides/23-migration-guide-7-0.mdx` lists
  every v7 change with before/after code.

## Workflow

1. **Find the existing seam first.** Search for a sibling call before adding one:
   - provider and model construction: `lib/ai/provider-consumption.ts`
   - standalone browser/mobile chat: `lib/ai/chat/standalone-engine.ts`
   - agent execution: `lib/ai/agent/agent-executor.ts`
   - text in, text out: an `LlmClient` from `lib/ai/renderer-llm-client.ts`
   - reusable provider, embedding and RAG code: `packages/`
2. **Build models from settings.** Use `createProviderSettingsSnapshot`,
   `resolveFeatureProvider` and `createFeatureProviderModel`. Never hard-code a
   provider client, an API key, a model id or a Gateway string such as
   `"openai/gpt-…"`.
3. **Keep the call on the ledger.** Every generation is reserved before it leaves
   and settled when it returns (ADR-0188). An `LlmClient` is wrapped for you. A
   direct `generateText` / `streamText` goes through
   `lib/ai/ledgered-model-call.ts`. `pnpm audit:llm-ledger-boundary` fails on a
   new direct call, and its baseline may only shrink.
4. **Gate outbound text.** Every locally derived LLM, embedding or cloud payload
   passes `hasNoLeakingPii` or `hasNoLeakingPiiDeep` from `@cognia/redact`. Check
   the payload actually sent, after prompts are split or rewritten. Run
   `pnpm audit:pii-boundaries` and the `pii-gate-auditor`.
5. **Stay inside the static export.** No `app/api` route, Server Action or
   response helper. The UI reads Cognia's own stores and event mappers, not
   `useChat`.
6. **Test at the seam.** Inject or mock the model, clock and transport. Cover
   provider failure, cancellation, empty output, usage and the success path.
7. **Verify** with the focused tests, `pnpm typecheck` and `pnpm lint`.

## What changes behaviour in v7

A renamed option shows up as a deprecation. These change results without a type
error:

| Topic | v7 behaviour |
| --- | --- |
| System text | Pass `instructions`. A `role: "system"` message inside `messages` is rejected unless `allowSystemInMessages: true`. Split mixed histories with `partitionPrompt` (`lib/ai/prompt-partition.ts`) |
| `usage`, `toolCalls`, `toolResults`, `files`, `sources`, `content` | Cover every step. The last step alone is `finalStep` |
| `reasoningText`, `response`, `request`, `providerMetadata` | Read them from `finalStep`. For `streamText`, await it |
| `step.response.messages` | Holds that step only. The full history is `result.responseMessages` |
| Cache and reasoning tokens | `usage.inputTokenDetails.cacheReadTokens` / `.cacheWriteTokens` and `usage.outputTokenDetails.reasoningTokens`. The old top-level fields are gone |
| `prepareStep` overrides | `instructions` and `messages` carry into later steps. Return `initialInstructions` to go back |
| `onChunk` | Receives every stream part. Check `chunk.type` |
| Request and response bodies | Left out unless `include` asks for them |
| Reasoning effort | A setting in `providerOptions` overrides the top-level `reasoning` option |
| Tool approval | `toolApproval` on the call replaces `needsApproval` on the tool |
| Tool context | `contextSchema` on the tool plus `toolsContext` on the call. Shared run data is `runtimeContext` |
| `xai(modelId)` | Uses the Responses API. `xai.chat(modelId)` is the old one |

Current names: `isStepCount`, `inputSchema`, `maxOutputTokens`, `Output.object`,
`onEnd`, `onStepEnd`, `result.stream`, `telemetry`. In existing code, move a
deprecated name only in the call you are already changing.

## Rendering `UIMessage` parts

- Tool parts are `tool-<name>`, or matched with `isToolUIPart`. They carry
  `input` and `output`, not `args` and `result`.
- `input` is complete only from the `input-available` state on, and `output` only
  in `output-available`. Narrow on `state` before reading either.
- Handle the `reasoning-file` part type wherever parts are matched exhaustively.
- Reuse the renderers under `components/chat/message-parts/`. See `ai-elements`.
