/**
 * The startup warning for an incognito chat (`cognia-agent chat --no-session`)
 * hosted by an external agent.
 *
 * Incognito keeps everything Cognia controls off disk: its transcript, the
 * built-in engine's native session (the sidecar's memory store), checkpoints
 * and workspace capture. An external agent (Codex, Claude Code, Gemini CLI,
 * …) is a separate program that records its own sessions wherever it always
 * does, and no launch option Cognia passes can stop it. The user decided that
 * the honest answer is to say so up front rather than imply a guarantee the
 * session cannot keep, so both the TUI and the readline REPL show this notice
 * when the chat starts (and the TUI again whenever `/backend` switches to an
 * external agent).
 */
import { getPresetConfig } from "@/lib/ai/agent/external/config/presets"
import type { ResolvedConfig } from "../../config/schema"
import { createCliTranslator } from "../i18n"
import { isBuiltinBackend } from "./backend-capabilities"

/**
 * The localized warning when an incognito chat runs on an external agent, or
 * `undefined` when it does not apply (not incognito, or the built-in agent).
 */
export function incognitoBackendNotice(
  config: Pick<ResolvedConfig, "agentBackend" | "locale">,
  incognito: boolean
): string | undefined {
  const backend = config.agentBackend
  if (!incognito || isBuiltinBackend(backend)) return undefined
  const name = getPresetConfig(backend!)?.name ?? backend!
  return createCliTranslator(config.locale, "cliUiStartup")("incognitoExternalAgent", {
    backend: name,
  })
}
