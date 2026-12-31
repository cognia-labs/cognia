/**
 * Which shell commands check work: tests, type checks, linters and builds.
 *
 * Two readers with different needs share the list. A team task is certified by
 * a check ({@link VERIFIER_INVOCATION}, applied to one plain command), and a
 * handoff or a retrospective reports what was checked ({@link verificationOf},
 * applied to whatever an agent typed).
 */

/** A command that is one plain call of a verifier. */
export const VERIFIER_INVOCATION =
  /^(?:rtk\s+)?(?:(?:pnpm|npm|yarn|bun)(?:\s+(?:exec|run))?\s+(?:test(?::[\w-]+)?|vitest|jest|playwright\s+test|lint|typecheck|tsc|build)|(?:npx\s+)?(?:vitest|jest|tsc)|cargo\s+(?:test|check|build))(?=\s|$)/i

/** Verifiers outside the certified set, and script names such as `lint:i18n`. */
const OTHER_VERIFIERS =
  /^(?:(?:pnpm|npm|yarn|bun)(?:\s+-\w+)*(?:\s+(?:exec|run))?\s+(?:(?:test|lint|typecheck|type-check|check|build)(?::[\w:-]+)?|eslint|mocha|playwright\s+test)|(?:npx\s+|bunx\s+)?(?:eslint|mocha|playwright\s+test|biome\s+check|prettier\s+--check)|node\s+--test|deno\s+(?:test|check|lint)|cargo\s+(?:clippy|nextest)|(?:python3?\s+-m\s+|uv\s+run\s+|poetry\s+run\s+)?(?:pytest|mypy|unittest)|ruff\s+check|go\s+(?:test|vet|build)|swift\s+(?:test|build)|dotnet\s+(?:test|build)|(?:mvn|\.\/mvnw)\s+.*\b(?:test|verify)|(?:gradle|\.\/gradlew)\s+.*\b(?:test|check|build)|make\s+(?:test|check|lint|build)|(?:bundle\s+exec\s+)?rspec|ctest|phpunit)(?=\s|$)/i

/** What may stand before the command itself: assignments and transparent wrappers. */
const LEADING_NOISE = /^(?:(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)|rtk|time|command|env)\s+)+/

const REDIRECTIONS = /\s+(?:\d|&)?>{1,2}\s*\S+/g

export interface VerificationCall {
  /** The verifier's own command, without what surrounded it. */
  command: string
  /**
   * What the shell's exit status says about it. `own`: it is the verifier's.
   * `success-only`: more ran after it if it passed, so success is certain and
   * failure is not. `hidden`: a pipe or a later command replaced it, and only
   * what the verifier printed can say how it went.
   */
  exitStatus: "own" | "success-only" | "hidden"
}

/** The check a shell command runs, or null when it runs none. */
export function verificationOf(command: string): VerificationCall | null {
  // Separators only. A quoted separator splits a command that is then not
  // recognised, which reads as "no check" and never as a passed one.
  const parts = command.split(/(\|\||&&|;|\n|\|)/)
  for (let index = parts.length - 1; index >= 0; index -= 2) {
    const own = parts[index]!.trim().replace(LEADING_NOISE, "").replace(REDIRECTIONS, "")
    if (!VERIFIER_INVOCATION.test(own) && !OTHER_VERIFIERS.test(own)) continue
    const next = parts[index + 1]
    const last =
      index === parts.length - 1 ||
      parts
        .slice(index + 2)
        .join("")
        .trim() === ""
    return {
      command: own,
      exitStatus: last ? "own" : next === "&&" ? "success-only" : "hidden",
    }
  }
  return null
}

/**
 * How a check went, from the shell's answer and the failures the verifier
 * printed (absent when it printed no counts). The counts are its own word; the
 * exit status may be another command's.
 */
export function checkResultOf(
  call: Pick<VerificationCall, "exitStatus">,
  answer: { ok: boolean; printedFailures?: number }
): "passed" | "failed" | "unclear" {
  const { ok, printedFailures } = answer
  const certain = call.exitStatus === "own" || (call.exitStatus === "success-only" && ok)
  if (certain) return ok && !printedFailures ? "passed" : "failed"
  if (printedFailures === undefined) return "unclear"
  return printedFailures > 0 ? "failed" : "passed"
}

const REFUSED =
  /\b(?:user (?:rejected|denied|doesn't want)|(?:rejected|denied) by (?:the )?(?:user|policy)|requires approval|needs a human approval|reviewed the request to use tool "[^"]*" and denied it)(?!\w)/i

/**
 * Whether a failed call's answer says a person or a policy refused it, so it
 * never ran. The system's own "Permission denied" is a failure.
 */
export function isRefusalText(text: string): boolean {
  return REFUSED.test(text)
}
