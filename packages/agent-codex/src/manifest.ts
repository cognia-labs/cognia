/**
 * Codex integration manifest (ADR-0217).
 *
 * Pure data: importing it never loads the app-server adapter, the history
 * parser or any process code.
 */

import { hostBridgeHookEffects } from "@cognia/agent-contracts/hook-effects"
import type {
  AgentCapabilityContribution,
  AgentIntegrationManifest,
} from "@cognia/agent-contracts/ecosystem"
import type { ExternalAgentRuntimeCatalogEntry } from "@cognia/agent-contracts/external-agent-lifecycle"
import type { AgentExecutionSemantics } from "@cognia/agent-contracts/semantics"

/**
 * `turn/interrupt` stops one turn by id; the thread and the shared app-server
 * process keep running. Resume is native (`thread/resume`); a fork is native
 * but only at a completed turn boundary (typed forks need Codex ≥ 0.159.2).
 * Command, file and permission approvals arrive one call at a time.
 */
export const CODEX_APP_SERVER_EXECUTION_SEMANTICS: AgentExecutionSemantics = Object.freeze({
  cancel: Object.freeze({ scope: "turn", reconnectsAfterCancel: false }),
  resume: "native",
  fork: "native-turn-boundary",
  approvals: "per-tool-call",
  processModel: "shared",
  usageReport: "turn",
}) as AgentExecutionSemantics

export const CODEX_ECOSYSTEM_ID = "codex"
export const CODEX_APP_SERVER_PROTOCOL = "codex-app-server"
/** The session-history source id Codex rollouts are imported under. */
export const CODEX_SESSION_SOURCE_ID = "codex"

/**
 * Codex's runtime catalog rows. `pnpm gen:external-agent-runtimes` writes them
 * into `protocol/external-agent-runtimes.json`; edit them here, never there.
 */
export const CODEX_RUNTIMES: readonly ExternalAgentRuntimeCatalogEntry[] = [
  {
    runtimeId: "codex-app-server",
    presetIds: ["codex-app-server"],
    displayName: "OpenAI Codex (app-server)",
    ownership: "system",
    protocol: "codex-app-server",
    transport: "stdio",
    platforms: ["darwin", "linux", "win32"],
    systemCommand: "codex",
    launchArgs: ["app-server"],
    versionProbe: {
      args: ["--version"],
      parser: "semver-anywhere",
      timeoutMs: 10000,
    },
    supportedRange: ">=0.149.0",
    certifiedVersions: ["0.150.1"],
    install: [
      { kind: "npm", package: "@openai/codex" },
      { kind: "brew", formula: "codex" },
    ],
    sandbox: {
      required: true,
      windowsExceptionEligible: true,
    },
    docsUrl: "https://developers.openai.com/codex/cli",
  },
  {
    runtimeId: "codex-acp",
    presetIds: ["codex", "codex-acp"],
    displayName: "Codex ACP adapter",
    ownership: "system",
    protocol: "acp",
    transport: "stdio",
    platforms: ["darwin", "linux", "win32"],
    systemCommand: "codex-acp",
    launchArgs: [],
    versionProbe: {
      args: ["--version"],
      parser: "semver-anywhere",
      timeoutMs: 10000,
    },
    install: [{ kind: "npm", package: "@agentclientprotocol/codex-acp" }],
    sandbox: {
      required: true,
      windowsExceptionEligible: true,
    },
    docsUrl: "https://github.com/agentclientprotocol/codex-acp",
    notes: {
      certification:
        "System-installed executable; detected path, digest and version remain subject to lifecycle consent until authenticated acceptance certifies a release. Legacy saved launch commands are not rewritten.",
    },
    legacyLaunches: [
      {
        command: "npx",
        args: ["-y", "@agentclientprotocol/codex-acp"],
      },
    ],
  },
]

export const codexManifest: AgentIntegrationManifest = Object.freeze({
  ecosystem: Object.freeze({
    id: CODEX_ECOSYSTEM_ID,
    // App-server first (ADR-0268 §1): it is the official CLI Cognia launches
    // itself, so it is the connection a migration offers and the name the
    // ecosystem shows. The ACP adapter stays as the second route.
    runtimeIds: ["codex-app-server", "codex-acp"],
    sessionSourceIds: [CODEX_SESSION_SOURCE_ID],
    migrationVendor: "codex",
    vendorRootKeys: ["codexHome"],
    configRootKey: "codexHome",
    probeRootKeys: ["codexHome"],
    pluginEcosystem: "codex",
    subagentSourceId: "codex-cli",
    memoryAgentId: "codex",
  }),
  // The `codex-acp` runtime speaks plain ACP; its adapter belongs to the ACP
  // integration. This package ships the app-server adapter.
  protocols: [
    { protocol: CODEX_APP_SERVER_PROTOCOL, semantics: CODEX_APP_SERVER_EXECUTION_SEMANTICS },
  ],
  launch: [
    {
      id: "codex",
      match: { kind: "contains", values: ["codex"] },
      env: {
        keys: ["NO_BROWSER", "INITIAL_AGENT_MODE", "APP_SERVER_LOGS", "MODEL_PROVIDER"],
        prefixes: ["CODEX_", "OPENAI_"],
      },
      extraWritableRoots: true,
      // The models manager logs these while it refreshes; they are not errors.
      stderrNoise: [
        ["codex_models_manager", "failed to load models cache"],
        ["codex_models_manager", "failed to renew cache"],
      ],
      stateRoots: [".codex"],
      isolation: {
        env: { CODEX_HOME: "codex" },
        denyReadable: [".codex"],
      },
      // The official harness runs on the person's own Codex sign-in.
      defaultStateIsolation: "shared",
    },
  ],
  runtimes: CODEX_RUNTIMES,
}) as AgentIntegrationManifest

/**
 * Codex's capability rows. `pnpm gen:agent-capabilities` writes them into
 * `protocol/agent-capabilities.json`; edit them here, never there.
 */
export const CODEX_CAPABILITIES: AgentCapabilityContribution = {
  protocols: {
    "codex-app-server": {
      label: "OpenAI Codex app-server (thread/turn/item JSON-RPC)",
      hooks: hostBridgeHookEffects({ toolEvents: true, toolGate: "approval-requests" }),
      note: "Rows describe the Cognia adapter surface revalidated against the codex-cli 0.178.0 generated app-server schema; optional methods remain probed at runtime.",
      capabilities: {
        streaming: {
          level: "native",
          evidence: "protocol-spec",
        },
        "session.multi-turn": {
          level: "native",
          evidence: "protocol-spec",
        },
        "session.resume": {
          level: "native",
          evidence: "adapter-code",
        },
        "tools.ordinary": {
          level: "native",
          evidence: "protocol-spec",
        },
        "tools.parallel": {
          level: "unknown",
          evidence: "none",
        },
        "tools.fragmented-json": {
          level: "unknown",
          evidence: "none",
        },
        "tools.results": {
          level: "native",
          evidence: "protocol-spec",
        },
        "tools.errors": {
          level: "native",
          evidence: "protocol-spec",
        },
        mcp: {
          level: "equivalent",
          evidence: "adapter-code",
          reasonKey: "perThreadConfigOverride",
        },
        "permissions.interrupt-resume": {
          level: "native",
          evidence: "protocol-spec",
        },
        "permissions.set-mode": {
          level: "native",
          evidence: "adapter-code",
        },
        "prompt-caching": {
          level: "unsupported",
          evidence: "protocol-spec",
          reasonKey: "agentOwned",
        },
        thinking: {
          level: "equivalent",
          evidence: "adapter-code",
          reasonKey: "codexOptionsChannel",
        },
        "context-management": {
          level: "unsupported",
          evidence: "protocol-spec",
          reasonKey: "agentOwned",
        },
        images: {
          level: "native",
          evidence: "protocol-spec",
        },
        "beta-features": {
          level: "unknown",
          evidence: "none",
        },
        "rate-limit-handling": {
          level: "unknown",
          evidence: "none",
        },
        "upstream-errors": {
          level: "native",
          evidence: "protocol-spec",
        },
        "stream-interruption": {
          level: "native",
          evidence: "protocol-spec",
        },
        "subagents.native": {
          level: "native",
          evidence: "adapter-code",
        },
        steer: {
          level: "native",
          evidence: "protocol-spec",
        },
        "set-model": {
          level: "native",
          evidence: "adapter-code",
        },
        checkpoint: {
          level: "unsupported",
          evidence: "protocol-spec",
          reasonKey: "noProtocolSlot",
        },
        compaction: {
          level: "native",
          evidence: "adapter-code",
        },
        "output.structured": {
          level: "native",
          evidence: "adapter-code",
        },
        "session.store": {
          level: "unsupported",
          evidence: "protocol-spec",
          reasonKey: "sidecarOnly",
        },
        "session.manage": {
          level: "native",
          evidence: "adapter-code",
        },
        "permissions.update-rules": {
          level: "unsupported",
          evidence: "protocol-spec",
          reasonKey: "noProtocolSlot",
        },
        "hooks.lifecycle": {
          level: "native",
          evidence: "adapter-code",
        },
        "input.elicitation": {
          level: "native",
          evidence: "adapter-code",
        },
        "input.dialog": {
          level: "native",
          evidence: "adapter-code",
        },
        "plugins.native": {
          level: "native",
          evidence: "adapter-code",
        },
        "skills.native": {
          level: "native",
          evidence: "protocol-spec",
        },
        "mcp.dynamic": {
          level: "unsupported",
          evidence: "protocol-spec",
          reasonKey: "noProtocolSlot",
        },
        "subagents.manage": {
          level: "unsupported",
          evidence: "protocol-spec",
          reasonKey: "noProtocolSlot",
        },
        "tasks.background": {
          level: "unsupported",
          evidence: "protocol-spec",
          reasonKey: "noProtocolSlot",
        },
        "commands.dynamic": {
          level: "unsupported",
          evidence: "protocol-spec",
          reasonKey: "noProtocolSlot",
        },
        "sandbox.native": {
          level: "native",
          evidence: "protocol-spec",
        },
        "observability.child": {
          level: "unsupported",
          evidence: "protocol-spec",
          reasonKey: "sidecarOnly",
        },
        "startup.prewarm": {
          level: "unsupported",
          evidence: "protocol-spec",
          reasonKey: "sidecarOnly",
        },
        "mcp.logs": {
          level: "unsupported",
          evidence: "protocol-spec",
          reasonKey: "agentOwned",
        },
        "rate-limit-reporting": {
          level: "native",
          evidence: "adapter-code",
        },
        "subagents.model-selection": {
          level: "native",
          evidence: "adapter-code",
        },
        "models.list": {
          level: "native",
          evidence: "protocol-spec",
        },
        "web.search": {
          level: "unknown",
          evidence: "none",
        },
        // The write scope is `codexOptions.writableRoots`, fixed on the app-server
        // process; a session cannot be handed more roots.
        "workspace.additional-roots": {
          level: "unsupported",
          evidence: "adapter-code",
          reasonKey: "staticWritableRoots",
        },
      },
    },
  },
}
