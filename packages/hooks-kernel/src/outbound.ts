import { hasNoLeakingPii, hasNoLeakingPiiDeep, redactText } from "@cognia/redact"

export const HOOK_PII_BLOCK_REASON = "Hook data blocked by the PII redaction gate"

/** What a diagnostic text reads as when redaction cannot clean it. */
export const HOOK_TEXT_WITHHELD = "[withheld: personal data]"

/**
 * A hook's own text — a block reason, a warning naming its stderr — as an
 * audit frame, a chat notice or a log may carry it (F24): redacted, and
 * withheld whole when a detector still finds data the redactor could not
 * remove.
 */
export function redactHookText(text: string): string {
  const redacted = redactText(text).redacted
  return hasNoLeakingPii(redacted) ? redacted : HOOK_TEXT_WITHHELD
}

/**
 * What a hook whose payload leaves the runner — an HTTP endpoint, a plugin, a
 * model-backed hook — may receive: the redacted payload, and nothing at all
 * when a detector still finds data the redactor could not remove. Every runner
 * applies the same gate, so an outbound hook never sees the raw turn on one
 * rail and the redacted one on another.
 */
export function gateHookPayload(payloadJson: string): { body: string } | { block: string } {
  const body = redactText(payloadJson).redacted
  return hasNoLeakingPiiDeep(body) ? { body } : { block: HOOK_PII_BLOCK_REASON }
}
