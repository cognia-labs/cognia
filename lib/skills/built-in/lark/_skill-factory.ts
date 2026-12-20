/**
 * Shared skill factory for Lark built-in skill families (`base`, `sheets`,
 * `task`, `wiki`, `doc`).
 *
 * Kept separate from `./_helpers` so tests that mock `./_helpers` (`runLarkCli`)
 * intercept calls dispatched by skills built with this factory.
 */

import type { z } from "zod"

import type { BuiltInSkill, BuiltInSkillImAccess, BuiltInSkillMutation } from "../types"
import { argsToFlags, buildConfirmSurface, larkAdapterIdFromCtx, runLarkCli } from "./_helpers"

const LARK_PLATFORMS = ["lark"] as const

export interface LarkSkillInput<S extends z.ZodTypeAny> {
  id: string
  mcpToolName: string
  label: { en: string; "zh-CN": string }
  description: { en: string; "zh-CN": string }
  schema: S
  subcommand: readonly string[]
  mutation: BuiltInSkillMutation
  imAccess: BuiltInSkillImAccess
  confirmTitle?: string
  confirmSummary?: (args: z.infer<S>) => {
    summary: string
    details?: { label: string; value: string }[]
  }
  buildArgs?: (args: z.infer<S>) => string[]
  execute?: BuiltInSkill<S>["execute"]
}

export function createLarkSkillFactory(
  family: string,
  options: { confirmMode?: "bypass" | "destructive-only" } = {}
) {
  const confirmMode = options.confirmMode ?? "bypass"
  return function makeLarkSkill<S extends z.ZodTypeAny>(input: LarkSkillInput<S>): BuiltInSkill<S> {
    const skill: BuiltInSkill<S> = {
      id: input.id,
      family,
      label: input.label,
      description: input.description,
      platforms: LARK_PLATFORMS,
      mutation: input.mutation,
      imAccess: input.imAccess,
      mcpToolName: input.mcpToolName,
      inputSchema: input.schema,
      execute:
        input.execute ??
        (async (args, ctx) =>
          runLarkCli({
            args: [
              ...input.subcommand,
              ...(input.buildArgs?.(args) ?? argsToFlags(args as Record<string, unknown>)),
            ],
            confirmed:
              confirmMode === "destructive-only"
                ? input.mutation === "destructive" &&
                  (ctx.hitlBypass === true || ctx.humanConfirmed === true)
                : ctx.hitlBypass === true,
            adapterId: larkAdapterIdFromCtx(ctx),
            context: ctx,
          })),
    }
    if (input.mutation !== "read") {
      const title = input.confirmTitle ?? input.label.en
      skill.hitlSurface = (args) => {
        const c = input.confirmSummary?.(args) ?? { summary: `${input.label.en}.` }
        return buildConfirmSurface({
          surfaceId: `sfc_${input.id.replace(/\./g, "_")}_${Date.now().toString(36)}`,
          title,
          summary: c.summary,
          details: c.details,
        })
      }
    }
    return skill
  }
}
