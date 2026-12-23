/**
 * Start inputs on a command line: `--field value`, for `/workflow` in the chat
 * and `/workflow run` in the terminal.
 *
 * A value runs to the next ` --field`, so it needs no quotes to hold spaces.
 * Quote it to keep a `--word` inside it. A lone `--` at the end starts the
 * workflow with what the line says, without a form for the optional rest.
 */

import { validateAgainstJsonSchema } from "../nodes/ai/schema-validate"
import { declaredInputs, type DeclaredInput } from "./published-interface"

type InputSchema = Record<string, unknown>

export type InputArgError =
  /** `known` is empty when the workflow declares no inputs at all. */
  | { code: "unknown-input"; name: string; known: string[] }
  | { code: "missing-value"; name: string }
  | { code: "wrong-type"; name: string; expected: string }
  | { code: "not-an-option"; name: string; options: string[] }
  /** The right type, but something inside it is not; `detail` says where. */
  | { code: "does-not-fit"; name: string; detail: string }

export type ParsedInputArgs =
  | {
      ok: true
      /** What the line gave, over the declared defaults. */
      values: Record<string, unknown>
      /** The line gave something and nothing required is missing. */
      complete: boolean
      /** Required inputs without a value. */
      missing: string[]
    }
  | { ok: false; error: InputArgError }

/** The start of a flag: `--name`, or the lone `--` that ends the line. */
const FLAG_START = /(?:^|\s)--(?=\S|$)/
const FLAG = /--([^\s=]*)=?/y
/** A quoted value, only when the quotes hold all of it. */
const QUOTED = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')(?=\s*$|\s+--(?:\S|$))/y

/** Splits `<workflow> --field value …` into the workflow and its inputs. */
export function splitInputArgs(line: string): { target: string; args: string } {
  const at = line.search(FLAG_START)
  return at < 0
    ? { target: line.trim(), args: "" }
    : { target: line.slice(0, at).trim(), args: line.slice(at).trim() }
}

export function parseInputArgs(args: string, schema: InputSchema | undefined): ParsedInputArgs {
  const inputs = declaredInputs(schema)
  const given: Record<string, unknown> = {}

  const line = args.trim()
  let at = 0
  while (at < line.length) {
    FLAG.lastIndex = at
    const name = FLAG.exec(line)?.[1]
    if (!name) break
    const input = inputs.find((candidate) => candidate.name === name)
    if (!input) {
      const known = inputs.map((candidate) => candidate.name)
      return { ok: false, error: { code: "unknown-input", name, known } }
    }
    const from = FLAG.lastIndex
    QUOTED.lastIndex = from
    const quoted = QUOTED.exec(line)
    let text: string
    if (quoted) {
      text = quoted[1]?.replace(/\\(.)/g, "$1") ?? quoted[2]
      at = QUOTED.lastIndex
    } else {
      const next = line.slice(from).search(/\s--(?=\S|$)/)
      at = next < 0 ? line.length : from + next
      text = line.slice(from, at).trim()
    }
    while (/\s/.test(line[at] ?? "")) at++

    const read = readValue(input, text, Boolean(quoted))
    if ("error" in read) return { ok: false, error: read.error }
    given[name] = read.value
  }

  const fits = validateAgainstJsonSchema({ ...schema, required: [] }, given)
  if (!fits.ok) {
    const detail = fits.errors[0]
    const name =
      Object.keys(given).find(
        (key) => detail.startsWith(`${key}.`) || detail.startsWith(`${key}:`)
      ) ?? ""
    return { ok: false, error: { code: "does-not-fit", name, detail } }
  }

  const defaults = inputs.filter((input) => input.default !== undefined)
  const values = { ...Object.fromEntries(defaults.map((i) => [i.name, i.default])), ...given }
  const missing = inputs
    .filter((input) => input.required && !Object.hasOwn(values, input.name))
    .map((input) => input.name)
  return {
    ok: true,
    values,
    complete: line !== "" && validateAgainstJsonSchema(schema, values).ok,
    missing,
  }
}

function readValue(
  { name, type, options }: DeclaredInput,
  text: string,
  quoted: boolean
): { value: unknown } | { error: InputArgError } {
  if (text === "" && !quoted) {
    return type === "boolean" ? { value: true } : { error: { code: "missing-value", name } }
  }
  if (options) {
    const value = options.find((option) => String(option) === text)
    return value === undefined
      ? { error: { code: "not-an-option", name, options: options.map(String) } }
      : { value }
  }
  const wrong = { error: { code: "wrong-type" as const, name, expected: type } }
  switch (type) {
    case "number":
    case "integer": {
      const value = text.trim() === "" ? NaN : Number(text)
      return Number.isFinite(value) && (type === "number" || Number.isInteger(value))
        ? { value }
        : wrong
    }
    case "boolean":
      return text === "true" || text === "false" ? { value: text === "true" } : wrong
    case "object":
    case "array":
      try {
        const value: unknown = JSON.parse(text)
        const fits = type === "array" ? Array.isArray(value) : isRecord(value)
        return fits ? { value } : wrong
      } catch {
        return wrong
      }
    default:
      return { value: text }
  }
}

function isRecord(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The text {@link parseInputArgs} reads back as `value`. */
export function inputText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value)
}

/** The line for a filled form. A blank field is an input left out. */
export function formatInputArgs(texts: Record<string, string>): string {
  const parts = Object.entries(texts)
    .filter(([, text]) => text.trim() !== "")
    .map(([name, text]) => `--${name} ${quoteIfNeeded(text)}`)
  // Without the marker an empty form would only be asked again.
  return parts.length > 0 ? parts.join(" ") : "--"
}

function quoteIfNeeded(text: string): string {
  const plain = text === text.trim() && !/^["']|(?:^|\s)--(?:\S|$)/.test(text)
  return plain ? text : `"${text.replace(/["\\]/g, "\\$&")}"`
}
