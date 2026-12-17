// All six characters share the rolled palette and expression rig. Joints are
// drawn in depth order so their pivots stay covered when an appendage turns.
import { Joint, Shell, ink, type ArtProps } from "./pet-art"

const edge = {
  stroke: ink,
  strokeWidth: 1.9,
  strokeLinejoin: "round",
  strokeLinecap: "round",
} as const

function Blush() {
  return (
    <g data-pet-part="cheeks" fill="#ff788f" opacity={0.72}>
      <ellipse cx={31} cy={53} rx={4.5} ry={2.3} />
      <ellipse cx={69} cy={53} rx={4.5} ry={2.3} />
    </g>
  )
}

// A bead of dew. The little pool stays on the ground while the tip sways.
export function BlobPet({ p, s, a, face, hat, ids }: ArtProps) {
  return (
    <>
      <g data-pet-part="feature" data-feature="puddle">
        <Shell
          ids={ids}
          fill={p}
          d="M18 73C5 74 3 84 21 84C25 93 45 89 53 89C65 96 82 89 79 85C98 84 96 74 83 73Z"
        />
        <path
          d="M27 84q8 3 15 1M83 80l4-1"
          stroke="white"
          strokeWidth={2.5}
          strokeLinecap="round"
          fill="none"
        />
      </g>
      <Joint part="head" x={50} y={74}>
        <Joint part="crest" x={hat ? 32 : 50} y={hat ? 37 : 28}>
          <g transform={hat ? "translate(-18 9) rotate(-41 50 28)" : undefined}>
            <path d="M50 29Q47 20 41 18M50 29Q49 22 57 17" fill="none" {...edge} />
            <path d="M49 22C38 24 33 21 30 12Q45 9 49 22Z" fill="#8fd875" {...edge} />
            <path d="M51 22Q50 6 69 6Q67 22 51 22Z" fill="#beef7b" {...edge} />
            <path
              d="M53 20L61 13M45 20L39 17"
              stroke="#4f995f"
              strokeWidth={2}
              strokeLinecap="round"
            />
          </g>
        </Joint>
        <Shell
          part="torso"
          ids={ids}
          fill={p}
          d="M50 25C58 28 63 34 72 38C97 50 93 83 67 82C55 88 39 82 34 82C4 85 5 50 27 39Q39 34 50 25Z"
        />
        <path
          d="M16 61C30 86 43 60 63 67Q83 73 87 55Q90 80 66 80Q54 85 35 80Q16 82 16 61"
          fill={a}
          opacity={0.52}
        />
        <path d="M23 70Q32 74 41 70T60 69T80 72Q69 81 52 78Q32 80 23 70" fill={s} />
        <path
          d="M22 52Q25 45 33 43"
          stroke="white"
          strokeWidth={5.5}
          strokeLinecap="round"
          fill="none"
        />
        <circle cx={39} cy={39} r={2.3} fill="white" />
        <path d="M78 50Q79 56 84 57Q79 58 78 64Q77 58 72 57Q77 56 78 50" fill="white" />
        <g transform="translate(0 6)">
          <Blush />
          {face}
        </g>
        <Joint part="fringe" x={77} y={41}>
          <path d="M83 25C76 35 88 39 90 32Q91 28 83 25Z" fill={p} {...edge} />
          <circle cx={84} cy={30} r={1.7} fill="white" />
          <circle cx={79} cy={19} r={2.4} fill={s} stroke={ink} strokeWidth={1.5} />
        </Joint>
        {hat}
      </Joint>
    </>
  )
}

// The flower, branch tips and body rock independently in the ceramic pot.
export function Cactus({ p, s, a, face, hat, ids }: ArtProps) {
  return (
    <>
      <Joint part="head" x={50} y={66}>
        <Joint part="armL" x={30} y={60}>
          <Shell ids={ids} fill={p} d="M33 55Q20 57 20 43C20 34 7 34 7 45Q6 66 33 65Z" />
          <path d="M11 38L9 33M17 39L20 34M8 49L4 50" fill="none" {...edge} />
          <path
            d="M13 44Q12 54 19 57"
            fill="none"
            stroke={s}
            strokeWidth={3}
            strokeLinecap="round"
          />
        </Joint>
        <Joint part="armR" x={70} y={59}>
          <Shell ids={ids} fill={p} d="M69 52Q80 53 80 39C81 27 94 30 93 41Q92 65 68 63Z" />
          <path d="M84 32L83 26M91 34L94 29" fill="none" {...edge} />
          <path
            d="M86 38Q86 48 81 53"
            fill="none"
            stroke={s}
            strokeWidth={3}
            strokeLinecap="round"
          />
        </Joint>
        <Shell part="torso" ids={ids} fill={p} d="M25 67C20 38 28 23 50 23C73 23 80 42 75 67Z" />
        <path
          d="M36 65Q30 35 46 25Q36 41 42 65ZM65 65Q70 34 54 25Q64 41 59 65Z"
          fill={a}
          opacity={0.35}
        />
        <path
          d="M30 42Q32 34 38 31M48 31L49 28"
          stroke={s}
          strokeWidth={3.6}
          strokeLinecap="round"
          fill="none"
        />
        <path
          data-pet-part="feature"
          data-feature="spines"
          d="M28 36L23 31M35 28L32 23M74 41L78 37M25 50L21 49"
          fill="none"
          {...edge}
        />
        <path
          d="M49 35l2 2 2-2M39 56l2 2 2-2M57 56l2 2 2-2M70 44l1 1 1-1"
          stroke={a}
          strokeWidth={1.7}
          fill="none"
          strokeLinecap="round"
        />
        <Blush />
        {face}
        <Joint part="crest" x={65} y={30}>
          <g transform={hat ? "translate(14 8) scale(.84)" : undefined}>
            <path
              d="M64 26C50 22 56 12 62 15C65 4 76 9 73 17C84 16 83 28 74 27C77 37 65 39 64 30C57 36 51 26 64 26Z"
              fill="#ff7b91"
              {...edge}
            />
            <circle cx={68} cy={23} r={5} fill="#ffcf51" {...edge} />
            <circle cx={67} cy={21} r={1.6} fill="white" />
          </g>
        </Joint>
        <g transform="translate(-4 -3)">{hat}</g>
      </Joint>
      <Shell ids={ids} fill="#ffae75" d="M23 68H77L71 86Q70 92 50 92T29 86Z" />
      <path d="M28 77Q50 82 72 77L71 82Q50 87 29 82Z" fill="#fff3bc" />
      <path d="M38 78L44 84L50 79L56 84L62 78" {...edge} fill="none" />
      <Shell
        ids={ids}
        fill={a}
        d="M23 62Q50 66 77 62Q82 62 81 68Q82 73 76 73Q50 77 24 73Q18 73 19 68Q18 62 23 62Z"
      />
      <path d="M26 66L37 67" stroke="white" strokeWidth={2.8} strokeLinecap="round" />
    </>
  )
}

export function Mushroom({ p, s, a, face, hat, ids }: ArtProps) {
  return (
    <>
      <g data-pet-part="feet" data-feet="paws">
        <Joint part="footL" x={39} y={81}>
          <Shell ids={ids} fill={a} d="M45 80Q47 94 30 92C20 91 27 80 36 79Z" />
        </Joint>
        <Joint part="footR" x={61} y={81}>
          <Shell ids={ids} fill={a} d="M55 80Q53 94 70 92C80 91 73 80 64 79Z" />
        </Joint>
      </g>
      <Shell
        part="torso"
        ids={ids}
        fill={s}
        d="M36 57Q29 70 30 80C30 89 70 89 70 80Q71 70 64 57Z"
      />
      <Joint part="fringe" x={50} y={62}>
        <Shell
          ids={ids}
          fill={a}
          d="M31 55Q30 68 16 76Q29 85 46 74L50 65L54 74Q71 85 84 76Q70 68 69 55Z"
        />
        <path
          d="M25 76Q35 75 40 69M75 76Q65 75 60 69"
          stroke={s}
          strokeWidth={2.3}
          fill="none"
          strokeLinecap="round"
        />
      </Joint>
      <Joint part="head" x={50} y={60}>
        <Shell ids={ids} fill="#fff1c8" d="M10 37Q13 54 50 54T90 37Q50 21 10 37Z" />
        <path
          d="M15 40L21 47M21 39L29 50M85 40L79 47M79 39L71 50"
          stroke="#dc987d"
          strokeWidth={2}
        />
        <Shell ids={ids} fill={s} d="M29 35C29 40 18 58 36 62Q50 65 64 62C82 58 71 40 71 35Z" />
        <g
          data-pet-part="feature"
          data-feature="cap"
          transform={hat ? "translate(0 8) scale(1 .8)" : undefined}
        >
          <Shell
            ids={ids}
            fill={p}
            d="M 10 38 C6 31 24 9 49 9C76 9 95 31 90 38C86 45 68 37 50 37C32 37 14 45 10 38Z"
          />
          <path
            d="M12 34Q30 27 51 31Q72 34 89 33Q92 42 75 38Q51 34 25 39Q11 42 12 34"
            fill={a}
            opacity={0.58}
          />
          <g fill="#fff9e2">
            <ellipse cx={28} cy={26} rx={8} ry={5.6} transform="rotate(-36 28 26)" />
            <ellipse cx={49} cy={17} rx={6} ry={4} />
            <circle cx={56} cy={28} r={3.5} />
            <ellipse cx={73} cy={26} rx={9} ry={6} transform="rotate(32 73 26)" />
          </g>
          <path d="M22 22L30 17" stroke="white" strokeWidth={2.5} strokeLinecap="round" />
        </g>
        <g transform="translate(5 3.5) scale(.9)">
          <Blush />
          {face}
        </g>
        <g transform="translate(14 3) scale(.72)">{hat}</g>
      </Joint>
      <Joint part="trinket" x={50} y={64}>
        <path d="M50 65Q58 56 66 61Q62 69 50 65Z" fill="#9bd862" {...edge} />
        <path d="M44 66Q50 60 56 66Q56 72 50 75Q44 72 44 66Z" fill="#ffc54c" {...edge} />
        <path d="M45 67Q50 65 55 67" {...edge} fill="none" />
      </Joint>
    </>
  )
}

const sides = ["L", "R"] as const
function mirror(side: "L" | "R") {
  return side === "L" ? undefined : "translate(100 0) scale(-1 1)"
}

// A pocket radio with a glass display, a heartbeat meter and oven-mitt hands.
export function Robot({ p, s, a, face, hat, ids }: ArtProps) {
  return (
    <>
      <g data-pet-part="feet" data-feet="paws">
        {sides.map((side) => (
          <Joint key={side} part={`foot${side}`} x={side === "L" ? 38 : 62} y={79}>
            <g transform={mirror(side)}>
              <path d="M34 78H44V86H34Z" {...edge} fill="#646782" />
              <Shell ids={ids} fill={s} d="M28 91L29 87Q31 82 43 83L45 92H29Z" />
              <path d="M29 90H44" stroke={a} strokeWidth={2.5} />
            </g>
          </Joint>
        ))}
      </g>
      <Shell
        part="torso"
        ids={ids}
        fill={p}
        d="M36 55H64Q73 59 67 78Q66 82 62 82H38Q34 82 33 78Q27 59 36 55Z"
      />
      <rect x={38} y={65} width={24} height={13} rx={4} fill={ink} />
      <path
        d="M41 72H46L49 68L52 75L55 71H59"
        stroke="#6fffd5"
        strokeWidth={2}
        strokeLinejoin="round"
        fill="none"
      />
      <Joint part="head" x={50} y={58}>
        <Joint part="crest" x={68} y={28}>
          <path d="M68 28L74 14" stroke={ink} strokeWidth={3.5} />
          <circle cx={75} cy={13} r={5.3} fill="#ff637e" {...edge} />
          <circle cx={73} cy={11} r={1.6} fill="white" />
        </Joint>
        {sides.map((side) => (
          <g key={side} transform={mirror(side)}>
            <rect x={7} y={33} width={15} height={21} rx={6} fill={a} {...edge} />
            <path d="M11 40V47" stroke="#ffdd70" strokeWidth={3} strokeLinecap="round" />
          </g>
        ))}
        <Shell
          ids={ids}
          fill={s}
          d="M32 22Q50 20 68 22Q84 23 84 38V46Q84 62 69 63Q50 65 31 63Q16 62 16 46V38Q16 23 32 22Z"
        />
        <rect x={21} y={28} width={58} height={30.5} rx={12} fill={ink} />
        <rect x={24} y={31} width={52} height={24.5} rx={9} fill="#9ceafd" />
        <path d="M26 40Q26 33 33 33H44L34 44H26ZM46 33H51L43 42H38Z" fill="white" opacity={0.62} />
        <g transform="translate(4 0) scale(.92)">{face}</g>
        <path d="M61 25H67M55 25H56" {...edge} />
        <g transform="translate(5 -2) scale(.9)">{hat}</g>
      </Joint>
      <g data-pet-part="arms" data-arms="nubs">
        {sides.map((side) => (
          <Joint key={side} part={`arm${side}`} x={side === "L" ? 33 : 67} y={66}>
            <g transform={mirror(side)}>
              <path
                d="M32 63Q20 64 18 74L26 78Q28 71 34 70Q38 64 32 63Z"
                fill="#646782"
                {...edge}
              />
              <path d="M25 66L30 72M22 69L27 74" {...edge} fill="none" />
              <circle cx={32} cy={67} r={3.5} fill="#ffbc60" {...edge} />
              <Shell ids={ids} fill={p} d="M17 70Q23 69 28 76L25 82C22 89 8 83 13 76Z" />
              <path d="M15 73Q23 74 25 80" stroke={a} strokeWidth={2.5} fill="none" />
            </g>
          </Joint>
        ))}
      </g>
    </>
  )
}

// A star-gathering wisp. The cloak flows away from the floating hood.
export function Ghost({ p, s, a, face, hat, ids }: ArtProps) {
  return (
    <>
      <Joint part="tail" x={53} y={67}>
        <Shell
          part="torso"
          ids={ids}
          fill={p}
          d="M27 52Q28 75 14 81Q20 87 34 82C35 91 48 98 57 82Q66 94 74 80Q83 84 90 74Q76 75 72 52Z"
        />
        <path d="M35 65Q47 82 37 84Q45 93 54 80Q56 84 62 85Q53 76 63 66Z" fill={s} />
        <path d="M68 71L70 75L74 77L70 79L68 83L66 79L62 77L66 75Z" fill="#ffdb78" />
      </Joint>
      <Joint part="head" x={50} y={58}>
        <Shell
          ids={ids}
          fill={s}
          d="M50 20C61 20 70 28 75 36Q84 53 71 62Q62 67 50 64Q38 67 29 62Q16 53 25 36Q32 21 50 20Z"
        />
        <path d="M26 42Q37 28 49 38Q65 26 75 41C71 14 31 13 26 42Z" fill={p} />
        {hat ? (
          <g transform="translate(0 -5)">{hat}</g>
        ) : (
          <Joint part="crest" x={50} y={27}>
            <path d="M33 28C47 13 55 5 69 9C60 15 67 17 68 28Q49 21 33 28Z" fill={a} {...edge} />
            <path d="M33 27Q47 21 68 27L68 30Q52 26 33 30Z" fill="#ffce60" {...edge} />
            <path d="M68 9L77 18" fill="none" {...edge} />
            <path d="M78 12L81 18L87 21L81 24L78 30L75 24L69 21L75 18Z" {...edge} fill="#ffdc76" />
          </Joint>
        )}
        <Blush />
        {face}
      </Joint>
      <g data-pet-part="arms" data-arms="nubs">
        {sides.map((side) => (
          <Joint key={side} part={`arm${side}`} x={side === "L" ? 31 : 69} y={59}>
            <g transform={mirror(side)}>
              <Shell ids={ids} fill={s} d="M31 56C24 54 15 63 13 73Q27 77 33 62Q35 58 31 56Z" />
              <path
                d="M18 68Q20 63 25 61"
                stroke="#fff"
                strokeWidth={2}
                fill="none"
                strokeLinecap="round"
              />
            </g>
          </Joint>
        ))}
      </g>
      <path d="M30 58Q44 65 50 63Q58 65 70 58L72 65Q59 76 50 67Q39 76 28 65Z" fill={a} {...edge} />
      <Joint part="trinket" x={50} y={66}>
        <path d="M51 63A7 7 0 1 0 57 72Q47 73 51 63Z" fill="#ffcf62" {...edge} />
      </Joint>
    </>
  )
}

// Offset the head to leave room for the spiral and the cherry on top.
export function Snail({ p, s, a, face, hat, ids }: ArtProps) {
  return (
    <>
      <Joint part="tail" x={33} y={80}>
        <Shell ids={ids} fill={p} d="M39 73Q17 76 7 66Q6 81 24 85L38 86Z" />
      </Joint>
      <Joint part="fringe" x={35} y={71}>
        <g data-pet-part="feature" data-feature="spiral-shell">
          <Shell ids={ids} fill={a} d="M34 80C3 80 -3 24 34 23C69 21 68 68 52 79Z" />
          <path
            d="M47 72C22 84 1 50 21 34C38 20 60 43 48 59C38 73 17 61 24 47C28 40 40 42 38 50Q37 55 32 53"
            fill="none"
            stroke="#fff1cd"
            strokeWidth={6}
            strokeLinecap="round"
          />
          <path
            d="M13 37Q20 20 37 22Q51 23 56 37Q46 43 41 33Q34 46 28 34Q23 39 13 37Z"
            fill={s}
            {...edge}
          />
          <Joint part="trinket" x={29} y={26}>
            <path d="M30 20Q42 19 42 9Q34 9 30 20Z" fill="#aee07f" {...edge} />
            <circle cx={28} cy={21} r={7} fill="#ff6277" {...edge} />
            <path d="M28 15Q27 11 32 7" fill="none" {...edge} />
            <circle cx={26} cy={19} r={2} fill="white" />
          </Joint>
        </g>
      </Joint>
      <Shell
        part="torso"
        ids={ids}
        fill={p}
        d="M56 58C57 77 11 66 15 81Q16 92 55 91Q90 91 88 82L81 57Z"
      />
      <path d="M19 81Q29 84 41 82Q53 80 63 83Q76 86 86 80Q89 90 55 89Q22 89 19 81Z" fill={s} />
      <path
        d="M28 77L32 78M40 76L44 77M52 75L56 76"
        stroke={a}
        strokeWidth={3}
        strokeLinecap="round"
      />
      <Joint part="head" x={68} y={64}>
        <Joint part="earL" x={56} y={40}>
          <path d="M56 41Q56 30 51 24" stroke={ink} strokeWidth={3.6} fill="none" />
          <circle cx={50} cy={23} r={5} fill={p} {...edge} />
          <circle cx={49} cy={21} r={1.5} fill="white" />
        </Joint>
        <Joint part="earR" x={80} y={40}>
          <path d="M80 41Q80 30 87 24" stroke={ink} strokeWidth={3.6} fill="none" />
          <circle cx={88} cy={23} r={5} fill={p} {...edge} />
          <circle cx={87} cy={21} r={1.5} fill="white" />
        </Joint>
        <Shell ids={ids} fill={p} d="M43 55C43 24 94 24 94 55C94 81 43 81 43 55Z" />
        <path
          d="M51 45Q54 41 59 40"
          stroke={s}
          strokeWidth={3.5}
          strokeLinecap="round"
          fill="none"
        />
        <g transform="translate(24 12) scale(.89)">
          <Blush />
          {face}
        </g>
        <g transform="translate(23 7) scale(.9)">{hat}</g>
      </Joint>
    </>
  )
}
