import type { ExternalAgentConfig } from "@cognia/agent-contracts/external-agent"
import { CODEX_THREAD_APP_NOTE, codexRuntimePolicy } from "./runtime-policy"
it("keeps native timeout/retry ownership and transmits only the Host's granted write scope", () => {
  const config = {
    protocol: "codex-app-server",
    codexOptions: { writableRoots: ["/ungranted"] },
  } as ExternalAgentConfig
  expect(codexRuntimePolicy.ownsExecutionRetries).toBe(true)
  expect(codexRuntimePolicy.confirmsCancelledTurns).toBe(true)
  expect(codexRuntimePolicy.ownsConnectionTimeout).toBe(true)
  expect(
    codexRuntimePolicy.connectionConfig!(config, undefined).codexOptions?.writableRoots
  ).toEqual([])
  expect(
    codexRuntimePolicy.sessionMetadata!(config, undefined, {
      roots: ["/granted"],
      ceiling: ["/project"],
      permissionMode: "acceptEdits",
      users: 1,
      ready: Promise.resolve(),
    }).codexOptions
  ).toMatchObject({ writableRoots: ["/granted"] })
})

describe("thread system prompt (ADR-0268 §2)", () => {
  const config = (engineMode?: "enhanced" | "pure") =>
    ({
      protocol: "codex-app-server",
      ...(engineMode ? { codexOptions: { engineMode } } : {}),
    }) as ExternalAgentConfig
  const threadPrompt = "## Project instructions\n\nUse pnpm."

  it("sends the app note in place of the thread prompt when enhanced", () => {
    expect(codexRuntimePolicy.threadSystemPrompt!(config(), threadPrompt, undefined)).toBe(
      CODEX_THREAD_APP_NOTE
    )
    expect(codexRuntimePolicy.threadSystemPrompt!(config("pure"), threadPrompt, "enhanced")).toBe(
      CODEX_THREAD_APP_NOTE
    )
  })

  it("sends nothing when pure, from the configuration or the thread", () => {
    expect(
      codexRuntimePolicy.threadSystemPrompt!(config("pure"), threadPrompt, undefined)
    ).toBeUndefined()
    expect(
      codexRuntimePolicy.threadSystemPrompt!(config("enhanced"), threadPrompt, "pure")
    ).toBeUndefined()
  })

  it("ignores an AI SDK mode after switching to Codex", () => {
    expect(
      codexRuntimePolicy.threadSystemPrompt!(config("pure"), threadPrompt, "minimal")
    ).toBeUndefined()
  })

  it("never forwards the thread prompt itself", () => {
    expect(CODEX_THREAD_APP_NOTE).not.toContain("pnpm")
    expect(CODEX_THREAD_APP_NOTE).toContain("cognia-tools")
  })
})
