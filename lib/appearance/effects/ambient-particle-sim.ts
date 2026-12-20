// Unified headless particle simulation for BOTH full-viewport ambient seasonal
// effects (`<AmbientEffectLayer />`) and composer-anchored local snowfall
// (`<ComposerDecorationLayer />`).
//
// Pure and DOM-free so physics, bounds, center-column calm attenuation, and
// composer roof-landing/flank-drift behavior are fully unit-testable without a
// real canvas. Actual canvas painting delegates to `drawAmbientParticle()` in
// `lib/appearance/cursor/effects/effect-renderer.ts` — one shared shape drawer
// across pointer effects, ambient snowfall, and composer snowfall.

import type {
  AmbientEffectPreset,
  AmbientEffectShape,
  ComposerLocalParticlePreset,
} from "@cognia/plugin-contract/types/appearance/index"
import { drawAmbientParticle } from "../cursor/effects/effect-renderer"

export type AmbientSimMode = "viewport-ambient" | "composer-local"

export interface AmbientParticle {
  x: number
  y: number
  vx: number
  vy: number
  size: number
  swayAmp: number
  swayFreq: number
  phase: number
  rotation: number
  spin: number
  alpha: number
  shape: AmbientEffectShape
  seed: number
}

export interface AmbientSimConfig {
  mode: AmbientSimMode
  preset: AmbientEffectPreset | ComposerLocalParticlePreset
  shape?: AmbientEffectShape
  /** Density multiplier (0.2..2.0). */
  intensity: number
  /** Viewport ambient only: 0..1 attenuation across the center reading column. */
  centerColumnCalm?: number
  /** Composer-local only: horizontal flank width in px that drifts past the composer rim. */
  flankPx?: number
  /** Composer-local only: y coordinate where center particles settle on the top rim. */
  roofOffsetFromBottomPx?: number
}

export interface AmbientSimState {
  particles: AmbientParticle[]
  width: number
  height: number
  rng: () => number
}

const MAX_AMBIENT_PARTICLES = 120

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

function defaultShapeForPreset(
  preset: AmbientEffectPreset | ComposerLocalParticlePreset
): AmbientEffectShape {
  switch (preset) {
    case "petals":
      return "petal"
    case "stardust":
      return "star"
    case "sparks":
      return "spark"
    case "rain":
      return "dot"
    case "snow":
    case "snowfall":
    default:
      return "flake"
  }
}

export function targetParticleCount(config: AmbientSimConfig): number {
  const base = config.mode === "composer-local" ? 56 : 50
  const scaled = Math.round(base * clamp(config.intensity, 0.2, 2))
  return Math.min(MAX_AMBIENT_PARTICLES, Math.max(6, scaled))
}

export function createAmbientSim(
  width: number,
  height: number,
  rng: () => number = Math.random
): AmbientSimState {
  return {
    particles: [],
    width: Math.max(1, width),
    height: Math.max(1, height),
    rng,
  }
}

export function resizeAmbientSim(state: AmbientSimState, width: number, height: number): void {
  state.width = Math.max(1, width)
  state.height = Math.max(1, height)
}

function spawnParticle(
  state: AmbientSimState,
  config: AmbientSimConfig,
  randomY: boolean
): AmbientParticle {
  const r = state.rng
  const primaryShape = config.shape ?? defaultShapeForPreset(config.preset)
  const isRain = config.preset === "rain"

  if (config.mode === "composer-local") {
    const roll = r()
    const depth = roll < 0.48 ? 0 : roll < 0.78 ? 1 : 2
    const shape: AmbientEffectShape =
      depth === 2 ? primaryShape : isRain ? "dot" : primaryShape === "petal" ? "petal" : "dot"
    const size = depth === 0 ? 0.9 + r() * 0.9 : depth === 1 ? 1.5 + r() * 1.1 : 2.6 + r() * 1.4
    const vyBase = isRain ? 95 : depth === 0 ? 14 : depth === 1 ? 22 : 29
    return {
      x: r() * state.width,
      y: randomY ? r() * Math.max(1, state.height - 12) : -4 - r() * 14,
      vx: isRain ? -18 : 0,
      vy: vyBase * (0.8 + r() * 0.45),
      size,
      swayAmp: isRain ? 0 : (depth === 0 ? 5 : depth === 1 ? 9 : 13) * (0.6 + r() * 0.6),
      swayFreq: 0.7 + r() * 0.9,
      phase: r() * Math.PI * 2,
      rotation: r() * Math.PI * 2,
      spin: isRain ? 0 : (r() - 0.5) * 1.1,
      alpha: depth === 0 ? 0.45 : depth === 1 ? 0.72 : 0.85,
      shape,
      seed: r(),
    }
  }

  // Viewport ambient mode
  const useHeroShape = r() < (primaryShape === "flake" ? 0.3 : 0.55)
  const shape: AmbientEffectShape = useHeroShape ? primaryShape : "dot"
  const size = useHeroShape ? 3.0 + r() * 2.4 : 1.0 + r() * 1.6
  const vy = isRain ? 130 + r() * 60 : 14 + r() * 22
  return {
    x: r() * state.width,
    y: randomY ? r() * state.height : -10 - r() * 20,
    vx: isRain ? -24 : -4 + r() * 10,
    vy,
    size,
    swayAmp: isRain ? 0 : 10 + r() * 18,
    swayFreq: 0.35 + r() * 0.5,
    phase: r() * Math.PI * 2,
    rotation: r() * Math.PI * 2,
    spin: isRain ? 0 : (r() - 0.5) * 0.8,
    alpha: useHeroShape ? 0.28 + r() * 0.24 : 0.18 + r() * 0.26,
    shape,
    seed: r(),
  }
}

export function syncAmbientParticleCount(state: AmbientSimState, config: AmbientSimConfig): void {
  const target = targetParticleCount(config)
  while (state.particles.length < target) {
    state.particles.push(spawnParticle(state, config, true))
  }
  if (state.particles.length > target) {
    state.particles.length = target
  }
}

export interface PositionedAmbientParticle {
  x: number
  y: number
  size: number
  rotation: number
  shape: AmbientEffectShape
  alpha: number
  seed: number
}

/**
 * Advance the simulation by `dtSec` seconds and return visible particles with
 * resolved screen coordinates and opacity attenuation (top fade-in, roof
 * landing vs flank drift, and center reading-column calm attenuation).
 */
export function stepAmbientSim(
  state: AmbientSimState,
  config: AmbientSimConfig,
  dtSec: number,
  nowSec: number
): PositionedAmbientParticle[] {
  syncAmbientParticleCount(state, config)
  const out: PositionedAmbientParticle[] = []
  const flankPx = config.flankPx ?? 22
  const roofY = Math.max(12, state.height - (config.roofOffsetFromBottomPx ?? 20))
  const calm = clamp(config.centerColumnCalm ?? 0.58, 0, 1)

  for (let i = 0; i < state.particles.length; i++) {
    const p = state.particles[i]
    p.y += p.vy * dtSec
    p.x += p.vx * dtSec
    p.rotation += p.spin * dtSec

    const drawX = p.x + Math.sin(nowSec * p.swayFreq + p.phase) * p.swayAmp

    if (config.mode === "composer-local") {
      const onFlank = drawX < flankPx || drawX > state.width - flankPx
      const endY = onFlank ? state.height : roofY
      if (p.y > endY + 2) {
        state.particles[i] = spawnParticle(state, config, false)
        continue
      }
      let alpha = p.alpha
      if (p.y < 24) alpha *= Math.max(0, p.y / 24)
      const fadeDist = onFlank ? 22 : 10
      if (p.y > endY - fadeDist) alpha *= Math.max(0, (endY - p.y) / fadeDist)
      if (alpha <= 0.01) continue
      out.push({
        x: drawX,
        y: p.y,
        size: p.size,
        rotation: p.rotation,
        shape: p.shape,
        alpha,
        seed: p.seed,
      })
      continue
    }

    // Viewport ambient mode
    if (p.y > state.height + 14) {
      state.particles[i] = spawnParticle(state, config, false)
      continue
    }
    if (drawX < -20) p.x = state.width + 10
    if (drawX > state.width + 20) p.x = -10

    const centerNorm = Math.min(1, Math.abs(drawX / state.width - 0.5) * 2)
    const minFactor = 1 - calm * 0.65
    const columnFactor = minFactor + centerNorm * (1 - minFactor)
    const alpha = p.alpha * columnFactor
    if (alpha <= 0.01) continue

    out.push({
      x: drawX,
      y: p.y,
      size: p.size,
      rotation: p.rotation,
      shape: p.shape,
      alpha,
      seed: p.seed,
    })
  }

  return out
}

/**
 * Clear and paint one ambient or composer-local frame using the shared
 * `drawAmbientParticle` shape primitives from `effect-renderer.ts`.
 */
export function renderAmbientFrame(
  ctx: CanvasRenderingContext2D,
  state: AmbientSimState,
  config: AmbientSimConfig,
  color: string,
  dtSec: number,
  nowSec: number,
  opacityScale = 1
): void {
  ctx.clearRect(0, 0, state.width, state.height)
  const visible = stepAmbientSim(state, config, dtSec, nowSec)
  for (const p of visible) {
    drawAmbientParticle(ctx, {
      x: p.x,
      y: p.y,
      size: p.size,
      rotation: p.rotation,
      shape: p.shape,
      color,
      alpha: p.alpha * opacityScale,
      seed: p.seed,
    })
  }
}

/**
 * Pure snowdrift vertical scale helper: maps session context occupancy (`0..1`)
 * into a tasteful `0.65..1.45` vertical thickness multiplier so a fresh chat
 * starts with a light dusting and deepens gently as context grows.
 */
export function computeSnowdriftScale(
  contextFraction: number | null | undefined,
  scaleWithContext: boolean
): number {
  if (
    !scaleWithContext ||
    typeof contextFraction !== "number" ||
    !Number.isFinite(contextFraction)
  ) {
    return 1
  }
  const clamped = clamp(contextFraction, 0, 1)
  return Math.round((0.65 + clamped * 0.8) * 100) / 100
}
