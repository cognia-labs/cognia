// The overlay is painted after the face. Keep reactions at the edges and
// below the feet so a jumping pet never has to look through a particle.
import { motion } from "motion/react"
import type { PetOneShot, PetRarity, PetVisualState } from "@cognia/plugin-contract/types/pet/index"
import { resolvePetMotion } from "@/lib/pet/animation/motion-spec"
import { resolveRarityVfx, resolveShinyVfx } from "@/lib/pet/skins/rarity-vfx"

const gold = "#ffcf55"
const ice = "#89efff"
const shimmerSpots = [
  [9, 53, "#ff8fab"],
  [22, 11, gold],
  [88, 78, ice],
] as const
const outline = { stroke: "#493351", strokeWidth: 1.4, strokeLinejoin: "round" } as const

// A broken orbital track keeps the silhouette readable at icon size. Offset
// the inner radiant track so both colors survive on a legendary pet.
function Aura({ color, still, inner = false }: { color: string; still: boolean; inner?: boolean }) {
  const ring = {
    cx: 50,
    cy: 50,
    r: inner ? 42 : 45,
    fill: "none",
    stroke: color,
    strokeLinecap: "round",
    strokeWidth: inner ? 1.2 : 1.6,
    strokeDasharray: inner ? "5 5 27 29" : "45 6 3 16.7",
    strokeDashoffset: inner ? 5 : 22.5,
  } as const
  if (still) return <circle data-pet-vfx="aura" data-static="true" {...ring} opacity={0.64} />
  return (
    <motion.circle
      data-pet-vfx="aura"
      {...ring}
      initial={{ opacity: 0.36 }}
      animate={{ opacity: [0.36, 0.78, 0.36] }}
      transition={{ duration: 3, repeat: Infinity, ease: "easeInOut" }}
    />
  )
}

function glint(x: number, y: number) {
  return `M${x} ${y - 6} q1 5 5 6 q-4 1 -5 6 q-1 -5 -5 -6 q4 -1 5 -6Z`
}

/** One transform moves the whole constellation, even with five stars. */
function Motes({ count, color, orbit }: { count: number; color: string; orbit: boolean }) {
  const stars = Array.from({ length: count }, (_, i) => {
    const angle = (i / count) * Math.PI * 2 - 0.2
    const cx = 50 + Math.cos(angle) * 45
    const cy = 50 + Math.sin(angle) * 45
    return (
      <path
        key={i}
        data-pet-vfx="mote"
        d={glint(0, 0)}
        transform={`translate(${cx} ${cy}) scale(.68)`}
        fill={i % 2 ? "#fff6d5" : color}
        stroke={i % 2 ? color : "#72516a"}
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    )
  })
  if (!orbit) return <g data-pet-vfx="motes">{stars}</g>
  return (
    <motion.g
      data-pet-vfx="motes"
      animate={{ rotate: 360 }}
      transition={{ duration: 8, repeat: Infinity, ease: "linear" }}
      style={{ transformOrigin: "50px 50px" }}
    >
      {stars}
    </motion.g>
  )
}

function Heart({
  x,
  y,
  duration,
  delay,
  small,
}: {
  x: number
  y: number
  duration: number
  delay: number
  small?: boolean
}) {
  const dir = x < 50 ? -1 : 1
  const size = small ? 0.74 : 1
  return (
    <motion.g
      data-pet-vfx="heart"
      initial={{ opacity: 0, y: 0, scale: 0.4 }}
      animate={{
        opacity: [0, 1, 1, 0],
        x: [0, dir * 3, dir, dir * 3],
        y: [0, -7, -14, -21],
        rotate: [0, dir * 15, dir * 3, dir * 10],
        scale: [0.4, size * 1.08, size, size * 0.85],
      }}
      transition={{ duration, delay, ease: "easeOut" }}
      style={{ transformOrigin: `${x}px ${y}px` }}
    >
      <path
        d={`M${x} ${y + 7} C${x - 16} ${y - 3} ${x - 5} ${y - 11} ${x} ${y - 5} c5 -6 16 2 0 12Z`}
        fill={small ? "#ff997d" : "#ff5881"}
        {...outline}
      />
      <path
        d={`M${x - 5} ${y - 2} q.3 -2.6 2.6 -2.2`}
        fill="none"
        stroke="#fff6ef"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </motion.g>
  )
}

function Sparkle({
  x,
  y,
  duration,
  delay,
  cool = false,
}: {
  x: number
  y: number
  duration: number
  delay: number
  cool?: boolean
}) {
  return (
    <motion.g
      data-pet-vfx="sparkle"
      initial={{ opacity: 0, scale: 0 }}
      animate={{ opacity: [0, 1, 1, 0], scale: [0.2, 1.4, 1, 0.1], rotate: [-25, 0, 12, 38] }}
      transition={{ duration, delay, ease: "easeOut" }}
      style={{ transformOrigin: `${x}px ${y}px` }}
    >
      <path
        d={glint(x, y)}
        fill={cool ? ice : gold}
        stroke={cool ? "#367bad" : "#ce6d21"}
        strokeWidth="1.1"
        strokeLinejoin="round"
      />
      <circle cx={x} cy={y} r={1.4} fill="white" />
    </motion.g>
  )
}

function LevelUpRing({ duration, delay }: { duration: number; delay: number }) {
  return (
    <motion.g
      data-pet-vfx="levelup-ring"
      initial={{ opacity: 0, scale: 0.5 }}
      animate={{ opacity: [0, 1, 0.85, 0], scale: [0.5, 0.9, 1.06, 1.14], y: [0, 0, -3, -5] }}
      transition={{ duration, delay, ease: "easeOut" }}
      style={{ transformOrigin: "50px 88px" }}
    >
      <ellipse
        cx="50"
        cy="88"
        rx="39"
        ry="7"
        fill="none"
        stroke={delay ? "#ffac3c" : gold}
        strokeWidth="2.4"
      />
      <path
        d="M20 88l-4 -7 -4 7m68 0 4 -7 4 7"
        stroke="#fff6d2"
        strokeWidth="2.3"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </motion.g>
  )
}

/** Hand-drawn sleep marks drift from the outside cheek, clear of ears. */
function Zzz({ delay, loop }: { delay: number; loop: boolean }) {
  return (
    <motion.g
      data-pet-vfx="zzz"
      initial={{ opacity: 0, y: 0, x: 0 }}
      animate={{
        opacity: [0, 1, 1, 0],
        scale: [0.6, 0.85, 1, 1.14],
        y: -27,
        x: [0, 6, 3, 7],
        rotate: [-11, 4, -12, 2],
      }}
      transition={{
        duration: loop ? 2.4 : 1.2,
        delay,
        repeat: loop ? Infinity : 0,
        ease: "easeInOut",
      }}
      style={{ transformOrigin: "81px 35px" }}
    >
      <path
        d="M76 29H86Q89 29 87 32L81 38H87V41H76Q73 41 75 38L81 32H76Z"
        fill={ice}
        {...outline}
      />
      <path d="M74 23l.9 2.3L77 26l-2.1.7L74 29l-.9-2.3L71 26l2.1-.7Z" fill={gold} />
    </motion.g>
  )
}

function Crumb({ x, delay, duration }: { x: number; delay: number; duration: number }) {
  return (
    <motion.path
      data-pet-vfx="crumb"
      d={`M${x} 64l2.6 1.4-.6 3-3.4.3-1.2-3Z`}
      fill="#ffc06a"
      stroke="#925235"
      strokeWidth="1.1"
      initial={{ opacity: 0 }}
      animate={{ opacity: [0, 1, 1, 0], y: [0, -2, 6, 16], x: (x - 50) * 1.35, rotate: 125 }}
      transition={{ duration, delay, ease: "easeIn" }}
      style={{ transformOrigin: `${x}px 66px` }}
    />
  )
}

function Dust({
  x,
  dir,
  delay,
  duration,
}: {
  x: number
  dir: 1 | -1
  delay: number
  duration: number
}) {
  const size = delay ? 0.65 : 1
  return (
    <motion.path
      data-pet-vfx="dust"
      d={`M${x - 5} 92c-5 0 -5 -6 -1 -6 0 -6 9 -6 10 -1 6 -1 6 7 1 7Z`}
      fill="#ffedc4"
      stroke="#9b716c"
      strokeWidth="1.3"
      initial={{ opacity: 0, scale: 0.5, x: 0 }}
      animate={{
        opacity: [0, 1, 0.9, 0],
        scale: [0.5, size, size, 0.3],
        x: dir * 17,
        y: [0, -1, -3, -7],
      }}
      transition={{ duration, delay, ease: "easeOut" }}
      style={{ transformOrigin: `${x}px 90px` }}
    />
  )
}

export function PetVfx({
  state,
  oneShot,
  shiny,
  rarity,
  reducedMotion,
  lowPower = false,
  flavorAuraColor = null,
}: {
  state: PetVisualState
  oneShot: PetOneShot | null
  shiny: boolean
  rarity: PetRarity
  reducedMotion: boolean
  lowPower?: boolean
  /** Radiant evolution-flavor aura color, or null when none. */
  flavorAuraColor?: string | null
}) {
  const still = reducedMotion || lowPower
  const shot = still ? null : oneShot
  // In these poses large or asymmetric heads sweep across the orbit. Let
  // the reaction replace the ambient decoration for the brief burst.
  const burst = shot === "hatch" || shot === "evolving" || shot === "levelUp" || shot === "land"
  const rarityVfx = burst ? null : resolveRarityVfx(rarity, { reducedMotion, lowPower })
  const shinyVfx = burst ? null : resolveShinyVfx(shiny, { reducedMotion, lowPower })
  const radiant = !burst && !reducedMotion && flavorAuraColor
  const sleeping = !still && !burst && (state === "sleeping" || shot === "sleepy")
  const error = !still && !burst && state === "error"
  if (!rarityVfx && !radiant && !shinyVfx && !shot && !sleeping && !error) return null

  // Match the one-shot queue's release time. A short petting gesture should
  // complete both hearts before the next semantic state takes over.
  const time = shot ? resolvePetMotion(state, shot, false, "dot").durationSec : 0

  return (
    <g
      data-pet-part="vfx"
      data-vfx-static={still || undefined}
      aria-hidden="true"
      pointerEvents="none"
    >
      {rarityVfx?.aura && <Aura color={rarityVfx.auraColor} still={still} />}
      {radiant && (
        <g data-pet-vfx="flavor-aura">
          <Aura color={radiant} inner still={still} />
        </g>
      )}
      {rarityVfx && rarityVfx.particleCount > 0 && (
        <Motes
          count={rarityVfx.particleCount}
          color={rarityVfx.auraColor}
          orbit={rarityVfx.orbit}
        />
      )}
      {shinyVfx &&
        shimmerSpots.slice(0, shinyVfx.shimmerCount).map(([x, y, color], i) => {
          const shine = {
            d: glint(x, y),
            fill: shinyVfx.rainbow ? color : "white",
            stroke: "#fff9ee",
            strokeWidth: 1.2,
          }
          return still ? (
            <path key={i} data-pet-vfx="shiny" {...shine} />
          ) : (
            <motion.path
              key={i}
              data-pet-vfx="shiny"
              {...shine}
              initial={{ opacity: 0 }}
              animate={{ opacity: [0, 1, 0, 0], scale: [0.3, 1.06, 0.3, 0.3] }}
              transition={{ duration: 2.4, repeat: Infinity, delay: i * 0.4, ease: "easeInOut" }}
              style={{ transformOrigin: `${x}px ${y}px` }}
            />
          )
        })}
      {(shot === "petted" || shot === "love") && (
        <>
          <Heart x={14} y={38} duration={time * 0.64} delay={0} />
          <Heart x={85} y={34} duration={time * 0.7} delay={time * 0.16} />
          {shot === "love" && (
            <Heart x={27} y={28} small duration={time * 0.58} delay={time * 0.4} />
          )}
        </>
      )}
      {shot === "levelUp" && (
        <>
          <LevelUpRing duration={time * 0.63} delay={0} />
          <LevelUpRing duration={time * 0.62} delay={time * 0.34} />
          <motion.path
            data-pet-vfx="rays"
            d="M5 71l5-6 5 6m70 0 5-6 5 6M5 80l5-6 5 6m70 0 5-6 5 6"
            fill="none"
            stroke={gold}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={3.4}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: [0, 1, 1, 0], y: -13 }}
            transition={{ duration: time * 0.8, ease: "easeOut" }}
          />
        </>
      )}
      {(shot === "hatch" || shot === "evolving") && (
        <>
          <Sparkle x={10} y={24} delay={0} duration={time * 0.7} />
          <Sparkle x={89} y={17} delay={time * 0.13} duration={time * 0.7} cool />
          <Sparkle x={28} y={11} delay={time * 0.27} duration={time * 0.7} />
          {shot === "evolving" && (
            <>
              <Sparkle x={10} y={84} delay={time * 0.26} duration={time * 0.69} cool />
              <Sparkle x={90} y={82} delay={time * 0.15} duration={time * 0.65} />
            </>
          )}
        </>
      )}
      {shot === "fed" && (
        <>
          <Crumb x={44} duration={time * 0.62} delay={0} />
          <Crumb x={52} duration={time * 0.62} delay={time * 0.19} />
          <Crumb x={58} duration={time * 0.62} delay={time * 0.36} />
        </>
      )}
      {shot === "surprised" && (
        <motion.g
          data-pet-vfx="exclaim"
          initial={{ opacity: 0, scale: 0.4 }}
          animate={{ opacity: [0, 1, 1, 0], scale: [0.4, 1.15, 1, 1], rotate: [6, -15, -9, -10] }}
          transition={{ duration: time * 0.95, ease: "easeOut" }}
          style={{ transformOrigin: "14px 23px" }}
        >
          <path d="M12 26L10 16Q10 12 14 12T18 16L16 26Z" fill={gold} {...outline} />
          <circle cx={14} cy={31} r="2.8" fill={gold} {...outline} />
          <path d="M12.5 18V16" stroke="#fff8dd" strokeWidth="2" strokeLinecap="round" />
        </motion.g>
      )}
      {shot === "land" && (
        <>
          <Dust x={27} dir={-1} duration={time * 0.8} delay={0} />
          <Dust x={73} dir={1} duration={time * 0.8} delay={0} />
          <Dust x={34} dir={-1} duration={time * 0.7} delay={time * 0.25} />
          <Dust x={66} dir={1} duration={time * 0.7} delay={time * 0.25} />
        </>
      )}
      {sleeping && (
        <>
          <Zzz delay={0} loop={state === "sleeping"} />
          <Zzz delay={state === "sleeping" ? 1.2 : time * 0.31} loop={state === "sleeping"} />
        </>
      )}
      {error && (
        <motion.g
          data-pet-vfx="sweat"
          initial={{ opacity: 0, y: -3 }}
          animate={{ opacity: [0, 1, 1, 0], y: [-3, -2, 1, 10] }}
          transition={{ duration: 1.1, repeat: Infinity, ease: "easeIn" }}
        >
          <path d="M14 22C13 26 8 31 8 34A6 6 0 0 0 20 34Q20 30 14 22Z" fill={ice} {...outline} />
          <path d="M11 34L12 32" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" />
        </motion.g>
      )}
    </g>
  )
}
