"use client"

import { useEffect, useEffectEvent } from "react"
import type {
  Live2dMotionOverrides,
  PetLocomotion,
  PetOneShot,
  PetPlaybackInfo,
  PetSkinRenderProps,
  PetVisualState,
} from "@cognia/plugin-contract/types/pet/index"
import { resolveLive2dPlan } from "@/lib/pet/live2d/state-mapping"
import { getPetSkinRuntime } from "@/lib/pet/skin-runtime"
import type { Live2dCapabilities, MotionPlan } from "@/lib/pet/live2d/types"

/** Structural slice of a loaded Live2D model the motion driver needs. */
export interface Live2dModelLike {
  motion(
    group: string,
    index?: number,
    priority?: number,
    options?: { loop: boolean }
  ): Promise<boolean>
  expression(id?: number | string): unknown
  internalModel?: {
    motionManager?: {
      expressionManager?: {
        defaultExpression?: unknown
        currentExpression?: unknown
        reserveExpressionIndex?: number
        resetExpression?: () => void
      }
      motionGroups?: Record<string, Array<{ getDuration?: () => number } | undefined>>
      state?: { currentGroup?: string; reservedGroup?: string; reservedIdleGroup?: string }
      destroyed?: boolean
      stopAllMotions?: () => void
      on?(event: string, handler: () => void): unknown
      off?(event: string, handler: () => void): unknown
    }
  }
}

// Mirrors the engine's MotionPriority enum (NONE=0, IDLE=1, NORMAL=2, FORCE=3)
// without importing it — keeps the engine out of this module's graph.
const PRIORITY_VALUE: Record<MotionPlan["priority"], number> = {
  idle: 1,
  normal: 2,
  force: 3,
}

// Cubism expressions are persistent poses and have no motionFinish event.
const EXPRESSION_HOLD_MS = 1000

/**
 * Apply a resolved plan to the model. A plan with a group but no index means
 * "random each play" (the override editor's Random option) — the index is
 * drawn here, at play time, from the group's motion count when known.
 */
function applyPlan(
  model: Live2dModelLike,
  plan: MotionPlan,
  caps: Live2dCapabilities,
  loop: boolean
) {
  if (plan.expressionId === undefined) {
    // Returning to an unconfigured/neutral plan must release the old expression.
    // The engine does not clear expressions for Idle-priority motions.
    const manager = model.internalModel?.motionManager?.expressionManager
    if (manager?.resetExpression) {
      // resetExpression alone is transient: later motions restore currentExpression,
      // and an in-flight expression load can still win its reservation.
      manager.reserveExpressionIndex = -1
      manager.currentExpression = manager.defaultExpression
      manager.resetExpression()
    }
  }
  // parameterFallback === true means no motion matched: leave the engine's
  // native breathing / eye-blink in control rather than forcing a motion.
  if (!plan.parameterFallback && plan.motionGroup !== undefined) {
    let index = plan.motionIndex
    if (index === undefined) {
      const count = caps.motionGroupCounts?.[plan.motionGroup] ?? 0
      index = count > 1 ? Math.floor(Math.random() * count) : 0
    }
    const priority = PRIORITY_VALUE[plan.priority]
    const manager = model.internalModel?.motionManager
    const state = manager?.state
    // Cubism rejects an already playing or reserved group even at FORCE priority.
    if (
      plan.priority === "force" &&
      (state?.currentGroup === plan.motionGroup ||
        state?.reservedGroup === plan.motionGroup ||
        state?.reservedIdleGroup === plan.motionGroup)
    ) {
      manager?.stopAllMotions?.()
    }
    const started =
      plan.priority === "force"
        ? model.motion(plan.motionGroup, index, priority, { loop })
        : model.motion(plan.motionGroup, index, priority)
    return { group: plan.motionGroup, index, started }
  }
}

/** True when a plan's motion group is the model's own auto-looping Idle. */
function isIdleGroup(plan: MotionPlan): boolean {
  return (plan.motionGroup ?? "").replace(/[^a-z0-9]/gi, "").toLowerCase() === "idle"
}

interface MotionOptions extends Pick<
  PetSkinRenderProps,
  "onActionEnd" | "onPlaybackChange" | "previewClip" | "activity"
> {
  previewStateOnce?: boolean
  figureMode?: "held" | Exclude<PetLocomotion["mode"], "resting">
  figureGroup?: string
  onFigureGroupUnavailable?: (group: string) => void
}

export function useLive2dMotion(
  model: Live2dModelLike | null,
  state: PetVisualState,
  oneShot: PetOneShot | null,
  caps: Live2dCapabilities,
  reducedMotion: boolean,
  overrides?: Live2dMotionOverrides,
  {
    onActionEnd,
    onPlaybackChange,
    previewClip,
    previewStateOnce = false,
    activity,
    figureMode,
    figureGroup,
    onFigureGroupUnavailable,
  }: MotionOptions = {}
): void {
  const report = useEffectEvent((playback: PetPlaybackInfo) => onPlaybackChange?.(playback))
  const retireGroup = useEffectEvent((group: string) => onFigureGroupUnavailable?.(group))
  const activeShot = previewClip || figureMode ? null : oneShot
  const once = Boolean(activeShot || previewClip || previewStateOnce || figureMode === "walking")
  const loop = figureMode === "held" || figureMode === "falling"
  const activeState = (once || loop) && !reducedMotion && !previewStateOnce ? "idle" : state
  const activeActivity = once || loop ? undefined : activity
  const activeOverrides = previewClip || figureMode ? undefined : overrides
  const actionEnd = once ? onActionEnd : undefined

  useEffect(() => {
    if (!model) return
    if (reducedMotion) {
      report({ clip: activeState, clipKind: "pose", stillFrame: 0, substitute: once || loop })
      actionEnd?.()
      return
    }

    const manager = model.internalModel?.motionManager
    const group = previewClip ?? figureGroup
    const plan: MotionPlan = group
      ? caps.motionGroups.includes(group)
        ? { motionGroup: group, motionIndex: 0, priority: "force", parameterFallback: false }
        : { priority: "force", parameterFallback: true }
      : resolveLive2dPlan(activeState, activeShot, caps, false, activeOverrides, activeActivity)
    if (previewStateOnce) plan.priority = "force"
    let active = true
    let expressionTimer: ReturnType<typeof setTimeout> | undefined
    let releaseTimer: (() => void) | undefined
    let started = false
    let completed = false
    const complete = () => {
      if (!active || completed) return
      completed = true
      actionEnd?.()
    }
    const play = () => {
      const expression = plan.expressionId
      const applied =
        expression === undefined
          ? undefined
          : Promise.resolve(model.expression(expression)).catch(() => false)
      const fallback = () => {
        if (!active) return
        if (figureGroup) {
          retireGroup(figureGroup)
          return
        }
        const idle = () => {
          report({ clip: "idle", clipKind: "pose", substitute: true })
          complete()
        }
        if (!applied || expression === undefined) return idle()
        void applied.then((ok) => {
          if (!active) return
          if (ok === false) return idle()
          report({
            clip: expression,
            clipKind: "asset",
            durationMs: once ? EXPRESSION_HOLD_MS : undefined,
            substitute: false,
          })
          if (!once) return
          releaseTimer = getPetSkinRuntime().track("timers")
          expressionTimer = setTimeout(() => {
            releaseTimer?.()
            complete()
          }, EXPRESSION_HOLD_MS)
        })
      }
      const motion = applyPlan(model, plan, caps, loop)
      if (!motion) {
        fallback()
        return
      }
      // The engine can finish an earlier motion while the requested file loads.
      // Only consume a finish after startMotion has accepted this invocation.
      void Promise.resolve(motion.started).then((ok) => {
        if (!active) return
        if (ok === false) {
          fallback()
          return
        }
        started = true
        const duration = manager?.motionGroups?.[motion.group]?.[motion.index]?.getDuration?.()
        report({
          clip: motion.group,
          substitute:
            !once &&
            (activeState !== "idle" || (activeActivity ?? "idle") !== "idle") &&
            isIdleGroup(plan) &&
            !plan.expressionId,
          durationMs: duration && duration > 0 ? Math.round(duration * 1000) : undefined,
        })
        if (!manager?.on || !manager.off) complete()
      }, fallback)
    }
    const finish = () => {
      if (!started) return
      started = false
      if (once) complete()
      else if (!isIdleGroup(plan)) {
        // The manager releases the finished group after emitting motionFinish.
        queueMicrotask(() => {
          if (active) play()
        })
      }
    }
    if (!loop) manager?.on?.("motionFinish", finish)
    play()
    return () => {
      active = false
      clearTimeout(expressionTimer)
      releaseTimer?.()
      if (!loop) manager?.off?.("motionFinish", finish)
      // A looping state otherwise blocks the next equal or lower priority plan.
      if ((!once || !completed) && !manager?.destroyed) manager?.stopAllMotions?.()
    }
  }, [
    model,
    activeState,
    activeActivity,
    activeShot,
    caps,
    reducedMotion,
    activeOverrides,
    actionEnd,
    once,
    loop,
    figureGroup,
    previewClip,
    previewStateOnce,
  ])
}
