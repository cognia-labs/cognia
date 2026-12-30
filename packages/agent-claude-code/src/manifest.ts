/**
 * Claude Code integration manifest (ADR-0217).
 *
 * Pure data: importing it never loads the history reader. Claude Code runs over
 * ACP through `@cognia/agent-acp`, which owns the protocol semantics, so this
 * manifest declares no protocol of its own.
 */

import type {
  AgentCapabilityContribution,
  AgentIntegrationManifest,
} from "@cognia/agent-contracts/ecosystem"
import type { ExternalAgentRuntimeCatalogEntry } from "@cognia/agent-contracts/external-agent-lifecycle"

export const CLAUDE_CODE_ECOSYSTEM_ID = "claude-code"
/** The session-history source id Claude Code transcripts are imported under. */
export const CLAUDE_CODE_SESSION_SOURCE_ID = "claude-code"
/** The preset that resumes an imported Claude Code session. */
export const CLAUDE_CODE_PRESET_ID = "claude-code"

/**
 * The Claude Code preset's refinement of the ACP capability row. Edit it here,
 * never in `protocol/agent-capabilities.json`.
 *
 * Claude Code runs the Claude Agent SDK, which reads the machine's managed
 * settings file itself (it sits outside `CLAUDE_CONFIG_DIR`) and enforces its
 * hooks, so a managed guard holds there without the host (ADR-0040, D24).
 */
export const CLAUDE_CODE_CAPABILITIES: AgentCapabilityContribution = {
  presetRefinements: {
    [CLAUDE_CODE_PRESET_ID]: {
      protocol: "acp",
      note: "Claude Code over claude-agent-acp enforces the machine's managed settings hooks itself (D24), so a managed guard never refuses its session.",
      capabilities: {},
      hooks: { nativeManagedSettings: true },
    },
  },
}

/**
 * Claude Code's runtime catalog rows. `pnpm gen:external-agent-runtimes` writes
 * them into `protocol/external-agent-runtimes.json`; edit them here, never there.
 */
export const CLAUDE_CODE_RUNTIMES: readonly ExternalAgentRuntimeCatalogEntry[] = [
  {
    runtimeId: "claude-agent-acp",
    presetIds: [CLAUDE_CODE_PRESET_ID],
    displayName: "Claude Code ACP adapter",
    ownership: "system",
    protocol: "acp",
    transport: "stdio",
    platforms: ["darwin", "linux", "win32"],
    systemCommand: "claude-agent-acp",
    launchArgs: [],
    versionProbe: {
      args: ["--version"],
      parser: "semver-anywhere",
      timeoutMs: 10000,
    },
    install: [{ kind: "npm", package: "@agentclientprotocol/claude-agent-acp" }],
    sandbox: {
      required: true,
      windowsExceptionEligible: true,
    },
    docsUrl: "https://github.com/agentclientprotocol/claude-agent-acp",
  },
]

export const claudeCodeManifest: AgentIntegrationManifest = Object.freeze({
  ecosystem: Object.freeze({
    id: CLAUDE_CODE_ECOSYSTEM_ID,
    runtimeIds: ["claude-agent-acp"],
    sessionSourceIds: [CLAUDE_CODE_SESSION_SOURCE_ID],
    migrationVendor: "claude-code",
    vendorRootKeys: ["claudeConfigDir"],
    configRootKey: "claudeConfigDir",
    probeRootKeys: ["claudeConfigDir"],
    pluginEcosystem: "claude-code",
    subagentSourceId: "claude-code",
    memoryAgentId: "claude-code",
  }),
  protocols: [],
  launch: [
    {
      id: "claude-code",
      match: {
        kind: "target",
        values: [
          "claude",
          "claude-agent-acp",
          "claude-code-acp",
          "@agentclientprotocol/claude-agent-acp",
          "@anthropic-ai/claude-code",
          "@zed-industries/claude-code-acp",
        ],
      },
      env: {
        prefixes: ["ANTHROPIC_", "CLAUDE_"],
        // Bedrock, Vertex, and Microsoft Foundry sign-in / workload identity
        // (`CLAUDE_CODE_USE_BEDROCK` / `_VERTEX` / `_FOUNDRY`). Credential
        // file-path pointers (`GOOGLE_APPLICATION_CREDENTIALS`,
        // `AWS_SHARED_CREDENTIALS_FILE`, `AWS_CONFIG_FILE`) stay on the Rust
        // denylist in `presets.rs` so config payloads cannot point at arbitrary
        // host files.
        keys: [
          "AWS_REGION",
          "AWS_DEFAULT_REGION",
          "AWS_PROFILE",
          "AWS_ROLE_ARN",
          "AWS_WEB_IDENTITY_TOKEN_FILE",
          "AWS_BEARER_TOKEN_BEDROCK",
          "CLOUD_ML_REGION",
          "AZURE_TENANT_ID",
          "AZURE_CLIENT_ID",
          "AZURE_FEDERATED_TOKEN_FILE",
          "AZURE_AUTHORITY_HOST",
        ],
      },
      stateRoots: [".claude", ".claude.json", ".claude.json.backup"],
      fileRoots: [".claude.json", ".claude.json.backup"],
      isolation: {
        env: { CLAUDE_CONFIG_DIR: "claude" },
        denyReadable: [".claude", ".claude.json", ".claude.json.backup"],
      },
      relocation: { env: ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_PLUGIN_CACHE_DIR"] },
      // The official harness runs on the person's own Claude Code sign-in.
      defaultStateIsolation: "shared",
    },
  ],
  runtimes: CLAUDE_CODE_RUNTIMES,
}) as AgentIntegrationManifest
