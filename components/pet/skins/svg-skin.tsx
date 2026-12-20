// The SVG skin combines species artwork, expression and VFX. The body owns
// travel while the illustration animates its joints on the same cadence.
// Pause and reduced motion suppress both layers.

import { useMemo, useState } from "react"
import { motion } from "motion/react"
import type { PetBones, PetSkin, PetSkinRenderProps } from "@cognia/plugin-contract/types/pet/index"
import { PET_SKIN_CAPABILITIES } from "@/lib/pet/skin-governance"
import { resolvePetMotion } from "@/lib/pet/animation/motion-spec"
import {
  resolveClimbMotion,
  resolveFallMotion,
  resolveWalkMotion,
} from "@/lib/pet/animation/walk-spec"
import { resolveBlink } from "@/lib/pet/animation/blink-spec"
import { useIdleQuiescence } from "@/hooks/pet/use-idle-quiescence"
import { stageScale, isEggStage } from "@/lib/pet/skins/stage-visual"
import { resolveFlavorVfx } from "@/lib/pet/skins/flavor-vfx"
import { PetBody, PetEgg } from "./svg/pet-body"
import { PetEyesGroup, PetMouth } from "./svg/pet-face"
import { PetVfx } from "./svg/pet-vfx"

/** Deterministic per-pet seed (never Math.random in render paths). */
function blinkSeed(bones: PetBones): number {
  return bones.species.charCodeAt(0) * 97 + bones.stats.chaos * 13 + bones.stats.wisdom
}

/**
 * Blend-in keyframes: `null` first tells framer-motion to tween from the
 * CURRENT value instead of snapping to the spec's resting frame on every
 * state switch (the audit's "transitions snap" gap). Single-frame arrays
 * stay as-is (nothing to blend).
 */
function blendFrom(frames: number[], map: (v: number) => number = (v) => v): (number | null)[] {
  const mapped = frames.map(map)
  if (mapped.length <= 1) return mapped
  return [null, ...mapped.slice(1)]
}

function PetSvgContent({
  bones,
  stage,
  state,
  oneShot,
  reducedMotion,
  locomotion,
  paused,
  flavor,
  mood,
  speaking,
  held,
  lookTarget,
  lowPower = false,
}: PetSkinRenderProps) {
  // After a stretch of plain idle the breathing loop has nothing to express;
  // quiescing collapses it to a still frame (zero rAF) until something changes.
  const mode = locomotion?.mode ?? "resting"
  const active = mode !== "resting" || Boolean(held || speaking)
  const quiescent = useIdleQuiescence(state, oneShot, lowPower, active)
  // `paused` renders the same still frame as reduced motion (the face still
  // expresses the emotion) — used while the window is hidden / minimized.
  const suspended = reducedMotion || Boolean(paused)
  const still = suspended || quiescent
  const baseSpec = resolvePetMotion(state, oneShot, still, bones.eyes, { lowPower, mood, held })
  // Locomotion overlays replace the resting body motion; one-shots keep
  // priority, and the held pose (already resolved above) beats walking.
  const spec =
    oneShot !== null || still || held
      ? baseSpec
      : mode === "walking"
        ? resolveWalkMotion(baseSpec, still, locomotion?.speedPxPerSec, bones.species)
        : mode === "falling"
          ? resolveFallMotion(baseSpec, still)
          : mode === "climbing"
            ? resolveClimbMotion(baseSpec, still)
            : baseSpec
  const scale = stageScale(stage)
  const egg = isEggStage(stage)
  // Evolution-flavor accent: plain desaturates the body (static filter,
  // survives stillness); radiant adds a warm aura via the VFX layer.
  const flavorVfx = egg ? null : resolveFlavorVfx(flavor, { reducedMotion: still, lowPower })
  const blink = egg ? null : resolveBlink(spec.eyes, still || oneShot !== null, blinkSeed(bones))

  // The egg is not inert: a slow shell-bottom pendulum hints at the life
  // inside (replaces the generic breathing bob, which read as a floating egg).
  const eggWobble = egg && !still

  // Motion resolves the leading null to the pose at interruption. Repeating
  // that captured value would bring the old pose back on every stride. Play
  // the blend once, then cycle between the authored resting endpoints.
  const cycle = useMemo(
    () => ({ state, oneShot, mode, held, still, stage, duration: spec.durationSec }),
    [state, oneShot, mode, held, still, stage, spec.durationSec]
  )
  const [settled, setSettled] = useState<typeof cycle | null>(null)
  const entering = spec.loop && !egg && !still && settled !== cycle
  const bodyAnimate = still
    ? { scale: spec.body.scale[0] * scale, x: 0, y: 0, rotate: 0 }
    : eggWobble
      ? { scale, x: 0, y: 0, rotate: [-3, 3, -3] }
      : spec.loop && !entering
        ? { ...spec.body, scale: spec.body.scale.map((s) => s * scale) }
        : {
            scale: blendFrom(spec.body.scale, (s) => s * scale),
            y: blendFrom(spec.body.y),
            x: blendFrom(spec.body.x),
            rotate: blendFrom(spec.body.rotate),
          }

  const bodyTransition = still
    ? { duration: 0 }
    : eggWobble
      ? { duration: 3.4, repeat: Infinity, ease: "easeInOut" as const }
      : {
          duration: spec.durationSec,
          repeat: spec.loop && !entering ? Infinity : 0,
          ease: "easeInOut" as const,
        }

  // Lip flap while a bubble is showing (SVG parity with Live2D's lip sync).
  // One-shots own the mouth for their moment.
  const lipFlap = Boolean(speaking) && !still && oneShot === null
  // Native gaze samples arrive even for a stationary pointer. Keep eyes
  // responsive without keeping every idle animation awake.
  const gazeActive =
    Boolean(lookTarget) &&
    state === "idle" &&
    oneShot === null &&
    mode === "resting" &&
    !held &&
    !suspended
  const gazeX = gazeActive ? Math.max(-1, Math.min(1, lookTarget?.x ?? 0)) * 2.2 : 0
  const gazeY = gazeActive ? Math.max(-1, Math.min(1, lookTarget?.y ?? 0)) * 1.4 : 0

  return (
    <g
      data-pet-skin="svg"
      data-pet-state={state}
      data-pet-oneshot={oneShot ?? "none"}
      data-pet-loop-sec={spec.durationSec}
      data-pet-blink={blink ? "on" : "off"}
      data-pet-held={held || undefined}
    >
      {/* Ground shadow — squashes slightly as the body bobs; detaches (fades)
          while airborne so the pet doesn't look glued to the floor mid-throw. */}
      <motion.ellipse
        data-pet-part="shadow"
        cx={50}
        cy={92}
        rx={22}
        ry={5}
        fill="#00000022"
        opacity={1}
        animate={
          still
            ? { scaleX: 1, opacity: 1 }
            : mode === "falling" || held
              ? { scaleX: 0.7, opacity: 0.35 }
              : { scaleX: [1, 0.9, 1], opacity: 1 }
        }
        transition={
          still
            ? { duration: 0 }
            : mode === "falling" || held
              ? { duration: 0.25 }
              : {
                  // Only the width breathes. A repeating opacity restore after
                  // a fall otherwise survives the return to a still frame.
                  opacity: { duration: 0.2 },
                  scaleX: {
                    duration: spec.durationSec,
                    repeat: spec.loop ? Infinity : 0,
                    ease: "easeInOut",
                  },
                }
        }
        style={{ transformOrigin: "50px 92px" }}
      />

      <motion.g
        animate={bodyAnimate}
        transition={bodyTransition}
        onAnimationComplete={entering ? () => setSettled(cycle) : undefined}
        data-pet-flavor={flavorVfx ? (flavor ?? "normal") : "normal"}
        style={{
          // Motion scales SVG around its fill box. Keep the shell on the
          // ground when rocking, paused or rendered as a still thumbnail.
          originY: egg ? 1 : 0.5,
          ...(flavorVfx && flavorVfx.saturate !== 1
            ? { filter: `saturate(${flavorVfx.saturate})` }
            : {}),
        }}
      >
        {egg ? (
          <PetEgg palette={bones.palette} />
        ) : (
          <PetBody
            bones={bones}
            motion={
              still
                ? undefined
                : {
                    pose: oneShot ?? (held ? "held" : mode === "resting" ? state : mode),
                    durationSec: spec.durationSec,
                    loop: spec.loop,
                  }
            }
          >
            <motion.g
              data-pet-part="gaze"
              animate={{ x: gazeX, y: gazeY }}
              transition={suspended ? { duration: 0 } : { duration: 0.12, ease: "easeOut" }}
            >
              {blink ? (
                <motion.g
                  data-pet-part="blink"
                  animate={{ scaleY: blink.scaleY }}
                  transition={{
                    duration: blink.intervalSec,
                    times: blink.times,
                    repeat: Infinity,
                    ease: "easeInOut",
                  }}
                  style={{ transformOrigin: "50px 50px" }}
                >
                  <PetEyesGroup kind={spec.eyes} />
                </motion.g>
              ) : (
                <PetEyesGroup kind={spec.eyes} />
              )}
              <g transform="translate(50 59) scale(.65) translate(-50 -66)">
                {lipFlap ? (
                  <motion.g
                    data-pet-part="lip-flap"
                    animate={{ scaleY: [1, 0.5, 1] }}
                    transition={{ duration: 0.35, repeat: Infinity, ease: "easeInOut" }}
                    style={{ transformOrigin: "50px 66px" }}
                  >
                    <PetMouth shape={spec.mouth === "frown" ? spec.mouth : "o"} />
                  </motion.g>
                ) : (
                  <PetMouth shape={spec.mouth} />
                )}
              </g>
            </motion.g>
          </PetBody>
        )}
      </motion.g>

      {!egg && (
        <PetVfx
          state={state}
          oneShot={oneShot}
          shiny={bones.shiny}
          rarity={bones.rarity}
          reducedMotion={still}
          lowPower={lowPower}
          flavorAuraColor={flavorVfx?.aura ? flavorVfx.auraColor : null}
        />
      )}
    </g>
  )
}

export const svgSkin: PetSkin = {
  id: "svg",
  capabilities: PET_SKIN_CAPABILITIES.svg,
  render(props: PetSkinRenderProps) {
    const facing = props.locomotion?.facing ?? "right"
    return (
      <svg
        viewBox="0 0 100 100"
        width={props.size}
        height={props.size}
        role="img"
        data-pet-skin-root="svg"
        data-pet-facing={facing}
        data-pet-locomotion={props.locomotion?.mode ?? "resting"}
        data-pet-paused={props.paused || undefined}
        data-pet-render-mode={props.renderMode}
        style={{ overflow: "visible" }}
      >
        {/* The art faces right by default; walking left mirrors the content
            group. A motion tween squeezes scaleX through 0 over ~150ms — a
            cartoon turn instead of an instant 1-frame mirror teleport. */}
        <motion.g
          data-pet-facing-group
          animate={{ scaleX: facing === "left" ? -1 : 1 }}
          transition={
            props.reducedMotion || props.paused
              ? { duration: 0 }
              : { duration: 0.15, ease: "easeInOut" }
          }
          style={{ transformOrigin: "50px 50px" }}
        >
          <PetSvgContent {...props} />
        </motion.g>
      </svg>
    )
  },
}
