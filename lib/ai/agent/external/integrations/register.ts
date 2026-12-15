import { aiderRuntimePolicy } from "@cognia/agent-aider/manifest"
/** Composition root: packages own runtime behavior; this module supplies Host ports. */
import { acpRuntimePolicy } from "@cognia/agent-acp/runtime-policy"
import { codexRuntimePolicy } from "@cognia/agent-codex/runtime-policy"

import type { EngineMode } from "@cognia/agent-contracts/engine-mode"
import type { ExternalAgentConfig } from "@cognia/agent-contracts/external-agent"
import type { ProtocolAdapter } from "@cognia/agent-contracts/adapter"
import { ProtocolAdapterRegistry, protocolAdapterRegistry } from "../protocol-adapter"
import { createAcpAdapterFactory, isolateNativeAcp } from "./acp"
import { createAiderCliAdapterFactory } from "./aider"
import { createOpenClaudeAdapterFactory } from "./openclaude"
import { createCrushAdapterFactory } from "./crush"
import { createContinueAdapterFactory } from "./continue"
import { createRovoDevAdapterFactory } from "./rovo"
import { createCodebuffAdapterFactory } from "./codebuff"

import { createCodexAppServerAdapterFactory } from "./codex"
import { createSiwcAppServerAdapterFactory } from "./siwc"
import {
  openCodeV2RuntimePolicy,
  createOpenCodeV1AdapterFactory,
  createOpenCodeV2AdapterFactory,
} from "./opencode"
import { createA2aAdapterFactory } from "./a2a"
import { prepareDshManagedLaunch } from "@cognia/agent-dsh/managed-launch"
import { createDshSdkAdapterFactory, dshManagedLaunchHost } from "./dsh"
import { createPiRpcAdapterFactory, piRuntimePolicy } from "./pi"

export function registerBuiltinProtocolAdapters(registry: ProtocolAdapterRegistry): void {
  registry.register("acp", createAcpAdapterFactory(), acpRuntimePolicy)
  registry.register("codex-app-server", createCodexAppServerAdapterFactory(), codexRuntimePolicy)
  registry.register(
    "codex-siwc-app-server",
    createSiwcAppServerAdapterFactory(),
    codexRuntimePolicy
  )
  registry.register("opencode-v2", createOpenCodeV2AdapterFactory(), openCodeV2RuntimePolicy)
  registry.register("opencode", createOpenCodeV1AdapterFactory())
  registry.register("a2a", createA2aAdapterFactory())
  // Managed install/facts are local-host commands; the integration wiring
  // hands DSH the local process host (paired remote installation is not exposed).
  registry.register("dsh-sdk", createDshSdkAdapterFactory())
  // Pi's own RPC protocol, not ACP (ADR-0119).
  registry.register("pi-rpc", createPiRpcAdapterFactory(), piRuntimePolicy)
  registry.register("aider-cli", createAiderCliAdapterFactory(), aiderRuntimePolicy)
  registry.register("openclaude-cli", createOpenClaudeAdapterFactory(), {
    authoritativeSessions: () => true,
  })
  registry.register("crush-http", createCrushAdapterFactory(), {
    deferredServiceStartup: true,
  })
  registry.register("continue-cli", createContinueAdapterFactory())
  registry.register("rovo-http", createRovoDevAdapterFactory(), {
    deferredServiceStartup: true,
  })
  registry.register("codebuff-sdk", createCodebuffAdapterFactory(), {
    authoritativeSessions: () => true,
    deferredServiceStartup: true,
  })

  // Future: registry.register("http", () => new HttpClientAdapter())
}

/** Keep custom protocol factories authoritative; isolate only the built-in native Devin adapter. */
export function createConfiguredProtocolAdapter(
  config: ExternalAgentConfig
): ProtocolAdapter | undefined {
  return isolateNativeAcp(config, protocolAdapterRegistry.create(config.protocol))
}

export function prepareExternalAgentConnection(config: ExternalAgentConfig) {
  return prepareDshManagedLaunch(config, dshManagedLaunchHost)
}

export async function prepareExternalAgentTaskConfig(config: ExternalAgentConfig) {
  return (
    protocolAdapterRegistry.runtimePolicy(config.protocol).prepareTaskConfig?.(config) ?? config
  )
}

/**
 * The system prompt a chat thread's turn sends `config`'s engine (ADR-0268
 * §2): what its integration's policy makes of Cognia's thread prompt, or the
 * prompt as given when the policy has no say. The manager applies it to a
 * local agent's turn. A paired Host forwards a run's prompt as given, so a
 * Host configuration's thread turn applies it on the client, from the
 * configuration it reads; a client that never started a manager registers the
 * built-in integrations first.
 */
export function threadSystemPromptFor(
  // A Host's configuration carries its timestamps as text; the policy reads neither.
  config: Pick<ExternalAgentConfig, "protocol"> &
    Partial<Omit<ExternalAgentConfig, "createdAt" | "updatedAt">>,
  prompt: string | undefined,
  threadMode: EngineMode | undefined
): string | undefined {
  if (!protocolAdapterRegistry.has(config.protocol))
    registerBuiltinProtocolAdapters(protocolAdapterRegistry)
  const policy = protocolAdapterRegistry.runtimePolicy(config.protocol)
  return policy.threadSystemPrompt
    ? policy.threadSystemPrompt(config as ExternalAgentConfig, prompt, threadMode)
    : prompt
}
