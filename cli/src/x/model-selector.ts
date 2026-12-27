/**
 * Interactive model selector for `cognia x <agent>`.
 *
 * Offers the models of the providers configured in the CLI, or the choice
 * remembered from an earlier launch. Uses a simple readline prompt (no external
 * dependencies beyond Node.js) since this runs before the agent TUI takes over
 * the terminal.
 */

import readline from "node:readline/promises"
import { stdin, stdout } from "node:process"

import type { SupportedAgent } from "./detect-cli"

export interface ModelChoice {
  id: string
  label: string
}

export interface ModelSelectorDeps {
  /** Injectable readline for testing. Returns `null` on EOF. */
  readLine?: (prompt: string) => Promise<string | null>
  /** Whether stdin is a TTY. If false, nobody can be asked. */
  isTTY?: boolean
}

/**
 * The model to launch the agent with: the remembered one unless the user
 * changes it, else a pick from `models` or a typed id. Null when nobody chose
 * one, which without a terminal is any launch that remembers none.
 */
export async function selectModel(
  agent: SupportedAgent,
  models: readonly ModelChoice[],
  remembered?: string,
  deps: ModelSelectorDeps = {}
): Promise<string | null> {
  // When readLine is injected (testing), always treat as interactive.
  const isTTY = deps.readLine ? true : (deps.isTTY ?? process.stdin.isTTY ?? false)
  if (!isTTY) return remembered ?? null

  const readLine = deps.readLine ?? createDefaultReadLine()
  const ask = async (prompt: string) => (await readLine(prompt))?.trim() ?? ""
  const pick = (answer: string) =>
    /^\d+$/.test(answer) ? (models[Number(answer) - 1]?.id ?? answer) : answer

  if (remembered) {
    const label = models.find(({ id }) => id === remembered)?.label ?? remembered
    const answer = await ask(
      `\x1b[36m?\x1b[0m Model: ${label} (Enter to keep, "list" to see the others, or type a model id): `
    )
    if (answer !== "list") return answer ? pick(answer) : remembered
  }

  const lines = models.map(({ label }, i) => `  \x1b[33m${i + 1}\x1b[0m) ${label}`)
  const prompt = [
    `\n\x1b[1mSelect a model for ${agent}:\x1b[0m\n`,
    ...lines,
    models.length > 0
      ? `\n  Or type another model id.\n`
      : `  No provider is set up in the CLI yet, so there is no list. Type a model id.\n`,
    `\x1b[36m?\x1b[0m Choice${models.length > 0 ? " [1]" : ""}: `,
  ].join("\n")
  return pick(await ask(prompt)) || (models[0]?.id ?? null)
}

/** Create a default readline-based input reader. */
function createDefaultReadLine(): (prompt: string) => Promise<string | null> {
  let rl: readline.Interface | undefined
  return async (prompt: string) => {
    rl ??= readline.createInterface({ input: stdin, output: stdout })
    try {
      return await rl.question(prompt)
    } catch {
      return null
    } finally {
      rl?.close()
      rl = undefined
    }
  }
}
