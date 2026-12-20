// Face primitives for the SVG skin: eyes (6 shapes) and mouth (7 shapes).
// Presentational and deterministic — they draw a given expression at fixed
// coordinates in the 100×100 pet viewBox. Animation (blink, emotion swaps) is
// driven by the parent skin; these just render the current frame.

import type { PetEyes } from "@cognia/plugin-contract/types/pet/index"
import type { PetMouthShape } from "@/lib/pet/animation/motion-spec"

const LEFT_EYE_X = 38
const RIGHT_EYE_X = 62
const EYE_Y = 50
const INK = "var(--pet-ink, #2a2a33)"

/** The glint that makes an eye read as wet and alive rather than a dot. */
function Catchlight({ cx, cy, r }: { cx: number; cy: number; r: number }) {
  return <circle data-pet-part="catchlight" cx={cx} cy={cy} r={r} fill="#ffffff" />
}

function Eye({ cx, kind }: { cx: number; kind: PetEyes }) {
  switch (kind) {
    case "dot":
    case "wide": {
      const wide = kind === "wide"
      return (
        <g>
          {wide && (
            <ellipse
              cx={cx}
              cy={EYE_Y}
              rx={6.6}
              ry={7.3}
              fill="white"
              stroke={INK}
              strokeWidth={1.2}
            />
          )}
          <ellipse
            data-pet-part="iris"
            cx={cx}
            cy={EYE_Y}
            rx={wide ? 5.1 : 4.8}
            ry={wide ? 6.2 : 5.7}
            fill={INK}
          />
          <path
            d={`M ${cx - 3.6} 51 Q ${cx} 54 ${cx + 3.6} 51 Q ${cx} 58.6 ${cx - 3.6} 51`}
            fill="#8ecfff"
          />
          <path
            d={`M ${cx - 5.6} ${wide ? 46 : 47} Q ${cx} ${wide ? 40 : 42} ${cx + 5.6} ${wide ? 46 : 47}`}
            stroke={INK}
            strokeWidth={1.45}
            strokeLinecap="round"
            fill="none"
          />
          <Catchlight cx={cx - 1.25} cy={EYE_Y - 2} r={1.75} />
          <circle cx={cx + 2.1} cy={EYE_Y + 1} r={0.82} fill="white" />
        </g>
      )
    }
    case "wink":
    case "sleepy":
      return (
        <path
          d={
            kind === "wink"
              ? `M ${cx + 5} 46.5 L ${cx - 4} 50 L ${cx + 5} 52.8`
              : `M ${cx - 5} 50 q 5 5 10 0`
          }
          stroke={INK}
          strokeWidth={2.35}
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )
    case "star":
      return (
        <path
          d={`M ${cx} ${EYE_Y - 6} l 1.6 3.6 l 4 0.4 l -3 2.6 l 1 3.8 l -3.6 -2 l -3.6 2 l 1 -3.8 l -3 -2.6 l 4 -0.4 z`}
          fill={INK}
        />
      )
    case "spiral":
      return (
        <path
          d={`M ${cx} ${EYE_Y} m -5 0 a 5 5 0 1 1 5 5 a 3 3 0 1 1 -3 -3`}
          stroke={INK}
          strokeWidth={1.6}
          fill="none"
        />
      )
  }
}

export function PetEyesGroup({ kind }: { kind: PetEyes }) {
  return (
    <g data-pet-part="eyes" data-eyes={kind}>
      <Eye cx={LEFT_EYE_X} kind={kind === "wink" ? "dot" : kind} />
      <Eye cx={RIGHT_EYE_X} kind={kind} />
    </g>
  )
}

const MOUTH_Y = 66

export function PetMouth({ shape }: { shape: PetMouthShape }) {
  const path = (() => {
    switch (shape) {
      case "neutral":
      case "flat":
        return (
          <line
            x1={44}
            y1={MOUTH_Y}
            x2={56}
            y2={MOUTH_Y}
            stroke={INK}
            strokeWidth={2.4}
            strokeLinecap="round"
          />
        )
      case "smile":
        return (
          <path
            d="M 44 65 Q 47 69 50 65.5 Q 53 69 56 65"
            stroke={INK}
            strokeWidth={1.9}
            fill="none"
            strokeLinecap="round"
          />
        )
      case "grin":
        return (
          <g>
            <path
              d="M43 64 Q50 66 57 64 C56 75 44 75 43 64Z"
              fill="#612e4b"
              stroke={INK}
              strokeWidth={1.25}
              strokeLinejoin="round"
            />
            <path d="M46 69 Q50 66 54 69 Q50 74 46 69" fill="#ff99ad" />
          </g>
        )
      case "frown":
        return (
          <path
            d={`M 43 ${MOUTH_Y + 3} q 7 -6 14 0`}
            stroke={INK}
            strokeWidth={2.4}
            fill="none"
            strokeLinecap="round"
          />
        )
      case "open":
        return <ellipse cx={50} cy={MOUTH_Y + 1} rx={6} ry={7} fill={INK} />
      case "o":
        return <circle cx={50} cy={MOUTH_Y + 1} r={3.6} fill={INK} />
    }
  })()
  return (
    <g data-pet-part="mouth" data-mouth={shape}>
      {path}
    </g>
  )
}
