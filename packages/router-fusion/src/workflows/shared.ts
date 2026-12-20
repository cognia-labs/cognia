/**
 * Shared helpers used across multi-step router-fusion workflows (`delegate`,
 * `panel`, and `code-acceptance`).
 */

import type { z } from "zod"

import type { Message, VerificationCheck, VerificationReport } from "../contracts/schemas"
import type { ToolIntent, ToolReceipt } from "./ports"
import { parseJsonDocument } from "../verify/text-verifiers"

export const FORMAT_REPAIR_INSTRUCTION =
  "The previous answer did not match the required JSON schema. Return only a JSON document that matches the schema; change nothing else."

/** Build a synthetic refused tool receipt for a denied or disallowed tool call. */
export function refusedReceipt(intent: ToolIntent, code: string): ToolReceipt {
  return {
    operationId: `refused:${intent.id}`,
    toolCallId: intent.id,
    name: intent.name,
    status: "refused",
    refusalCode: code,
    evidence: [],
    summary: `refused: ${code}`,
  }
}

/** Collapse individual verification checks into the overall report status. */
export function aggregateVerificationChecks(
  checks: readonly VerificationCheck[]
): VerificationReport["status"] {
  if (checks.some((c) => c.status === "failed")) return "failed"
  if (checks.some((c) => c.status === "inconclusive")) return "inconclusive"
  return "passed"
}

export type StructuredModelCall = (
  role: string,
  deploymentId: string,
  logicalStepId: string,
  messages: Message[],
  options: {
    reserve: number
    stageId?: string
    maxOutputTokens: number
    jsonSchema?: Record<string, unknown>
  }
) => Promise<{ text: string }>

export interface JsonFormatRepairCallerOptions {
  call: StructuredModelCall
  canRepair: () => boolean
  consumeRepair: () => void
}

/**
 * Create a structured JSON model caller with bounded one-shot format repair.
 * Returns `null` when both the primary output and any allowed repair stay invalid.
 */
export function createJsonFormatRepairCaller({
  call,
  canRepair,
  consumeRepair,
}: JsonFormatRepairCallerOptions) {
  return async <T>(
    role: string,
    deploymentId: string,
    logicalStepId: string,
    messages: Message[],
    schema: Record<string, unknown>,
    parser: z.ZodType<T>,
    options: { reserve: number; stageId?: string; maxOutputTokens: number }
  ): Promise<T | null> => {
    const parse = (text: string): T | null => {
      const document = parseJsonDocument(text)
      if (!document.ok) return null
      const parsed = parser.safeParse(document.value)
      return parsed.success ? parsed.data : null
    }
    const first = await call(role, deploymentId, logicalStepId, messages, {
      ...options,
      jsonSchema: schema,
    })
    const value = parse(first.text)
    if (value !== null || !canRepair()) return value
    consumeRepair()
    const repaired = await call(
      role,
      deploymentId,
      `${logicalStepId}:format_repair`,
      [
        ...messages,
        { role: "assistant", content: first.text.length > 0 ? first.text : "(empty)" },
        { role: "user", content: FORMAT_REPAIR_INSTRUCTION },
      ],
      { reserve: options.reserve, maxOutputTokens: options.maxOutputTokens, jsonSchema: schema }
    )
    return parse(repaired.text)
  }
}
