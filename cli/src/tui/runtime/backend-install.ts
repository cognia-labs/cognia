/**
 * Installing a missing external-agent CLI from the failure page.
 *
 * When {@link connectBackend} fails at the `command` stage — the agent's binary
 * isn't installed — the failure page offers to install it instead of only
 * telling the user to. This module is the honest, data-driven half of that:
 *
 *  - {@link INSTALL_PLANS} maps each agent binary to its *officially supported*
 *    install methods, ordered by preference (a package-manager install first,
 *    then the vendor's curl installer). Nothing is inferred from prose.
 *  - {@link pickInstallMethod} chooses the first method whose prerequisite tools
 *    are actually present, so a curl installer is never offered without `curl`
 *    and an npm install is never offered without `npm`.
 *  - {@link runInstall} runs the chosen method as a normal (unsandboxed) child —
 *    it is the user's own approved install command, not the untrusted agent — and
 *    streams its output, with the same enriched PATH the resolver uses so
 *    `npm` / `brew` / `curl` are found even from a minimal environment.
 *
 * Every catalog runtime that launches its own binary (the Claude and Codex ACP
 * adapters, Gemini, Qwen, Pi, ...) needs a plan here: making every chat startup
 * depend on `npx` fetching from npm left the UI stuck at "Starting agent", so
 * the catalog moved them to system-installed executables. Only legacy saved
 * launches still go through `npx`, which needs nothing but Node.
 */
import {
  EXTERNAL_AGENT_RUNTIMES,
  findRuntimeById,
  isDistributionInstallable,
} from "@/lib/ai/agent/external/config/install-catalog"

import {
  brew,
  curl,
  npm,
  runToolInstall,
  type InstallMethod,
  type InstallPlan,
  type InstallOwnership,
  type RunInstallResult,
  type ToolInstallDeps,
} from "./tool-install"

const uvTool = (pkg: string, label = "uv"): InstallMethod => ({
  kind: "uv",
  ownership: "user-managed",
  label,
  display: `uv tool install ${pkg}`,
  command: "uv",
  args: ["tool", "install", pkg],
  requires: ["uv"],
})

export {
  pickInstallMethod,
  type InstallMethod,
  type InstallMethodKind,
  type InstallOwnership,
  type InstallPlan,
  type RunInstallResult,
} from "./tool-install"

/**
 * Officially-supported install methods per agent binary. Keyed by the bare
 * command a preset launches, so a `command`-stage failure resolves its plan
 * directly from `failure.command`.
 */
export const INSTALL_PLANS: Record<string, InstallPlan> = {
  "claude-agent-acp": {
    command: "claude-agent-acp",
    runtimeId: "claude-agent-acp",
    name: "Claude Agent ACP adapter",
    methods: [npm("npm", "@agentclientprotocol/claude-agent-acp")],
    docsUrl: "https://github.com/agentclientprotocol/claude-agent-acp",
  },
  codex: {
    command: "codex",
    runtimeId: "codex-app-server",
    name: "OpenAI Codex CLI",
    methods: [npm("npm", "@openai/codex"), brew("codex")],
    docsUrl: "https://developers.openai.com/codex/cli",
  },
  "codex-acp": {
    command: "codex-acp",
    runtimeId: "codex-acp",
    name: "Codex ACP adapter",
    methods: [npm("npm", "@agentclientprotocol/codex-acp")],
    docsUrl: "https://github.com/agentclientprotocol/codex-acp",
  },
  gemini: {
    command: "gemini",
    runtimeId: "gemini-cli",
    name: "Gemini CLI",
    methods: [npm("npm", "@google/gemini-cli"), brew("gemini-cli")],
    docsUrl: "https://github.com/google-gemini/gemini-cli",
  },
  qwen: {
    command: "qwen",
    runtimeId: "qwen-code",
    name: "Qwen Code",
    methods: [npm("npm", "@qwen-code/qwen-code"), brew("qwen-code")],
    docsUrl: "https://github.com/QwenLM/qwen-code",
  },
  copilot: {
    command: "copilot",
    runtimeId: "copilot-cli",
    name: "GitHub Copilot CLI",
    methods: [npm("npm", "@github/copilot")],
    docsUrl: "https://docs.github.com/copilot/reference/copilot-cli-reference/acp-server",
  },
  pi: {
    // Pi's own certified floor is 0.84.1 (ADR-0119), but the plan installs the
    // current release rather than pinning it: the preset rejects anything
    // BELOW the floor and merely marks anything above as unverified, so a pin
    // would freeze users onto an older build than the one Cognia will happily
    // run.
    command: "pi",
    runtimeId: "pi",
    name: "Pi",
    methods: [npm("npm", "@earendil-works/pi-coding-agent")],
    docsUrl: "https://pi.dev/docs/latest/rpc",
  },
  kimi: {
    command: "kimi",
    runtimeId: "kimi",
    name: "Kimi Code (Node.js 22.19+; 24.15+ for 2.10+)",
    methods: [npm("Kimi Code", "@moonshot-ai/kimi-code@2.2.0")],
    docsUrl: "https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started",
  },
  cline: {
    command: "cline",
    runtimeId: "cline",
    name: "Cline",
    methods: [npm("Cline", "cline@3.0.77")],
    docsUrl: "https://docs.cline.bot/usage/acp",
  },
  qoder: {
    command: "qoder",
    runtimeId: "qoder",
    name: "Qoder",
    methods: [
      {
        ...curl("https://qoder.com/install", "bash"),
        args: ["-o", "pipefail", "-c", "curl -fsSL https://qoder.com/install | bash"],
      },
      npm("npm", "@qoder-ai/qodercli"),
    ],
    docsUrl: "https://docs.qoder.com/cli/installation",
  },
  mcode: {
    command: "mcode",
    runtimeId: "minimax-code",
    name: "MiniMax Code",
    methods: [npm("npm", "@minimax-ai/code")],
    docsUrl: "https://github.com/MiniMax-AI/minimax-code",
  },
  codebuddy: {
    command: "codebuddy",
    runtimeId: "codebuddy",
    name: "CodeBuddy",
    methods: [npm("npm", "@tencent-ai/codebuddy-code")],
    docsUrl: "https://www.codebuddy.ai/docs/cli/acp",
  },
  "zcode-acp-server": {
    command: "zcode-acp-server",
    runtimeId: "zcode",
    name: "ZCode (zcode-acp-server)",
    methods: [npm("npm", "zcode-acp-server")],
    docsUrl: "https://github.com/william0wang/zcode-acp",
  },
  traecli: {
    command: "traecli",
    runtimeId: "trae-cli",
    name: "TRAE CLI",
    methods: [curl("https://trae.cn/trae-cli/install_v2.sh", "sh")],
    docsUrl: "https://docs.trae.cn/cli_agent-client-protocol",
  },
  "glm-acp-agent": {
    command: "glm-acp-agent",
    runtimeId: "glm-acp",
    name: "GLM Agent",
    methods: [npm("npm", "glm-acp-agent")],
    docsUrl: "https://github.com/stefandevo/glm-acp-agent",
  },
  grok: {
    command: "grok",
    runtimeId: "grok",
    name: "Grok Build",
    methods: [npm("npm", "@xai-official/grok@1.0.116")],
    docsUrl: "https://github.com/xai-org/grok-build",
  },
  auggie: {
    command: "auggie",
    runtimeId: "auggie",
    name: "Auggie",
    methods: [npm("npm", "@augmentcode/auggie")],
    docsUrl: "https://docs.augmentcode.com/cli/acp/agent",
  },
  autohand: {
    command: "autohand",
    runtimeId: "autohand-code",
    name: "Autohand Code",
    methods: [npm("npm", "autohand-cli")],
    docsUrl: "https://github.com/autohandai/code-cli/blob/v0.9.8/docs/guides/ACP.md",
  },
  commandcode: {
    command: "commandcode",
    runtimeId: "command-code",
    name: "Command Code",
    methods: [npm("npm", "command-code")],
    docsUrl: "https://commandcode.ai/docs/acp",
  },
  kilo: {
    command: "kilo",
    runtimeId: "kilocode",
    name: "Kilo Code",
    methods: [npm("npm", "@kilocode/cli")],
    docsUrl: "https://kilo.ai/docs/code-with-ai/platforms/cli",
  },
  "vibe-acp": {
    command: "vibe-acp",
    runtimeId: "mistral-vibe",
    name: "Mistral Vibe",
    methods: [uvTool("mistral-vibe")],
    docsUrl: "https://github.com/mistralai/mistral-vibe/blob/v3.0.1/docs/acp-setup.md",
  },
  hermes: {
    command: "hermes",
    runtimeId: "hermes-agent",
    name: "Hermes Agent",
    methods: [uvTool("hermes-agent[acp]")],
    docsUrl:
      "https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/acp.md",
  },
  omp: {
    command: "omp",
    runtimeId: "oh-my-pi",
    name: "oh-my-pi",
    methods: [npm("npm", "@oh-my-pi/pi-coding-agent@19.8.2")],
    docsUrl: "https://github.com/can1357/oh-my-pi",
  },
  "amp-acp": {
    command: "amp-acp",
    runtimeId: "amp",
    name: "Amp",
    methods: [npm("npm", "amp-acp")],
    docsUrl: "https://github.com/tao12345666333/amp-acp",
  },
  openclaude: {
    command: "openclaude",
    runtimeId: "openclaude",
    name: "OpenClaude",
    methods: [npm("npm", "@twigpine/openclaude@0.39.0")],
    docsUrl: "https://github.com/Twigpine/openclaude",
  },
  cn: {
    command: "cn",
    runtimeId: "continue-dev",
    name: "Continue CLI",
    methods: [npm("npm", "@continuedev/cli@1.5.47")],
    docsUrl: "https://docs.continue.dev/cli/quickstart",
  },
  goose: {
    command: "goose",
    runtimeId: "goose",
    name: "Goose",
    methods: [
      brew("block-goose-cli"),
      {
        ...curl(
          "https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh",
          "bash"
        ),
        display:
          "curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | CONFIGURE=false bash",
        args: [
          "-o",
          "pipefail",
          "-c",
          "curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | CONFIGURE=false bash",
        ],
      },
    ],
    docsUrl: "https://goose-docs.ai/docs/getting-started/installation/",
  },
  aider: {
    command: "aider",
    runtimeId: "aider",
    name: "Aider",
    methods: [
      {
        kind: "uv",
        ownership: "user-managed",
        label: "uv (isolated Python 3.12)",
        display: "uv tool install --force --python python3.12 --with pip aider-chat==0.86.2",
        command: "uv",
        args: [
          "tool",
          "install",
          "--force",
          "--python",
          "python3.12",
          "--with",
          "pip",
          "aider-chat==0.86.2",
        ],
        requires: ["uv"],
      },
    ],
    docsUrl: "https://aider.chat/docs/install.html",
  },
  devin: {
    command: "devin",
    runtimeId: "devin",
    name: "Devin CLI",
    methods: [curl("https://cli.devin.ai/install.sh", "bash"), brew("devin-cli", { cask: true })],
    docsUrl: "https://docs.devin.ai/cli/index",
  },
  opencode: {
    command: "opencode",
    runtimeId: "opencode-acp",
    name: "OpenCode",
    methods: [
      npm("npm", "@opencode/cli"),
      brew("anomalyco/tap/opencode-v2"),
      curl("https://opencode.ai/v2/install", "bash"),
    ],
    docsUrl: "https://opencode.ai/docs/cli/",
  },
  "cursor-agent": {
    command: "cursor-agent",
    runtimeId: "cursor-agent",
    name: "Cursor CLI",
    methods: [curl("https://cursor.com/install", "bash", "-fsS")],
    docsUrl: "https://docs.cursor.com/en/cli/overview",
  },
  droid: {
    command: "droid",
    runtimeId: "droid",
    name: "Factory Droid",
    methods: [curl("https://app.factory.ai/cli", "sh")],
    docsUrl: "https://docs.factory.ai/cli/getting-started/quickstart",
  },
  "kiro-cli": {
    // Kiro's installer requires an interactive AWS Builder ID / IAM Identity
    // Center browser sign-in, so it cannot run unattended — docs only.
    command: "kiro-cli",
    runtimeId: "kiro-cli",
    name: "Kiro CLI",
    methods: [],
    docsUrl: "https://kiro.dev/docs/cli/installation/",
  },
  npx: {
    // A missing `npx` means Node itself is absent; installing Node is out of
    // scope for an in-TUI installer, so this is docs-only.
    // No `runtimeId`: Node is a prerequisite, not an agent runtime.
    command: "npx",
    name: "Node.js (provides npx)",
    methods: [],
    docsUrl: "https://nodejs.org/en/download",
  },
}

// New catalog binaries get their governed docs until an explicit, supported
// installation method is available. Keep curated methods for shared commands.
for (const { systemCommand, runtimeId, displayName, docsUrl } of EXTERNAL_AGENT_RUNTIMES) {
  if (systemCommand)
    INSTALL_PLANS[systemCommand] ??= {
      command: systemCommand,
      runtimeId,
      name: displayName,
      methods: [],
      docsUrl,
    }
}

/**
 * What Cognia can offer for a missing runtime, catalog first.
 *
 * A `cognia-managed` offer means Cognia installs into a root it owns, verifies
 * it, and can update, roll back and remove it. Anything else is an explicit
 * handoff: the install runs the user's own package manager, leaves no receipt,
 * and Cognia will never touch those files again. The TUI has to be able to tell
 * the two apart, which is why this returns the ownership rather than a bare
 * list of commands.
 */
export interface InstallOffer {
  ownership: InstallOwnership
  /** Present for a managed offer: what the catalog would install. */
  managedVersion?: string
  /** User-managed methods, most-preferred first. Empty for docs-only agents. */
  methods: InstallMethod[]
  docsUrl?: string
}

export function installOfferFor(plan: InstallPlan): InstallOffer {
  const entry = plan.runtimeId ? findRuntimeById(plan.runtimeId) : undefined
  const managed = entry?.distributions.find(isDistributionInstallable)

  if (managed) {
    return {
      ownership: "cognia-managed",
      managedVersion: managed.version,
      // A managed install supersedes the global ones rather than sitting
      // alongside them: offering both would let a user install the governed
      // copy and then shadow it with an unpinned global one.
      methods: [],
      docsUrl: entry?.docsUrl ?? plan.docsUrl,
    }
  }

  return {
    ownership: "user-managed",
    methods: plan.methods,
    docsUrl: entry?.docsUrl ?? plan.docsUrl,
  }
}

/**
 * Cognia-managed runtime install plans (separate from user-managed `INSTALL_PLANS`
 * whose entries map 1:1 onto `systemCommand` executables). Managed runtimes own
 * their own isolated root, verification and rollback rather than handing off to
 * a global package manager.
 */
export const MANAGED_INSTALL_PLANS: Record<string, InstallPlan> = {
  "deepseek-harness": {
    command: "deepseek-harness",
    runtimeId: "deepseek-harness",
    name: "DeepSeek Harness",
    methods: [
      {
        kind: "managed",
        ownership: "cognia-managed",
        label: "Cognia managed runtime",
        display: "cognia-agent backend install deepseek-harness",
        command: "cognia-agent",
        args: ["backend", "install", "deepseek-harness"],
        requires: ["node", "npm"],
      },
    ],
    docsUrl: "https://github.com/deepseek-ai/deepseek-harness",
  },
}

/** The install plan for a missing command or managed runtime, or `undefined` when none is known. */
export function resolveInstallPlan(command: string | undefined): InstallPlan | undefined {
  if (!command) return undefined
  const key = command.trim()
  return INSTALL_PLANS[key] ?? MANAGED_INSTALL_PLANS[key]
}

export interface RunInstallDeps extends ToolInstallDeps {
  /** Injectable seam for Cognia-managed runtime installs. */
  installManagedRuntime?: (
    runtimeId: string,
    opts: { onLine?: (line: string) => void; signal?: AbortSignal }
  ) => Promise<RunInstallResult>
}

/**
 * Run one install method to completion. Never rejects — the failure page needs a
 * value it can render, and a spawn error (`ENOENT`, a shell that isn't there) is
 * a normal "install failed" outcome, not an exception.
 */
export async function runInstall(deps: RunInstallDeps): Promise<RunInstallResult> {
  if (deps.method.kind === "managed") {
    const runtimeId = deps.method.args[deps.method.args.length - 1] ?? ""
    if (deps.installManagedRuntime) {
      return await deps.installManagedRuntime(runtimeId, {
        onLine: deps.onLine,
        signal: deps.signal,
      })
    }
    if (runtimeId === "deepseek-harness" && !deps.spawnFn) {
      if (deps.signal?.aborted) {
        return { ok: false, exitCode: null, signal: "SIGTERM" }
      }
      try {
        deps.onLine?.("Installing Cognia-managed DeepSeek Harness runtime...")
        const [{ defaultDataRoot, installDshRuntime }, { resolveRuntimeSourceDir }] =
          await Promise.all([
            import("../../runtime/external/dsh-installer"),
            import("../../cli/backend-command"),
          ])
        const dataRoot = defaultDataRoot()
        const channel = await installDshRuntime({
          dataRoot,
          sourceDir: resolveRuntimeSourceDir(import.meta.url),
          onProgress: deps.onLine,
          signal: deps.signal,
        })
        if (deps.signal?.aborted) {
          return { ok: false, exitCode: null, signal: "SIGTERM" }
        }
        deps.onLine?.(`Installed DeepSeek Harness (${channel.channelId})`)
        return { ok: true, exitCode: 0, signal: null }
      } catch (error) {
        if (deps.signal?.aborted) return { ok: false, exitCode: null, signal: "SIGTERM" }
        deps.onLine?.(error instanceof Error ? error.message : String(error))
        return { ok: false, exitCode: 1, signal: null }
      }
    }
  }
  return runToolInstall(deps)
}
