import { isRecord } from "@/lib/utils/guards"
import { parseExpression, tokenize } from "@/lib/workflow/runtime/expression"

type PluginArguments = Record<string, unknown> | string

export function isPluginArguments(value: unknown): value is PluginArguments {
  if (typeof value !== "string") return isRecord(value)
  const parts = parseExpression(value)
  return parts.length === 1 && parts[0].kind === "expr" && tokenize(parts[0].value).length > 0
}

export function parsePluginArguments(text: string): PluginArguments | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return isPluginArguments(value) ? value : undefined
  } catch {
    return undefined
  }
}
