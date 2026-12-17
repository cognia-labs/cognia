import { Joint, Pair, Shell, ink, type ArtProps } from "./pet-art"

const sides = ["L", "R"] as const
const outline = {
  stroke: ink,
  strokeWidth: 1.8,
  strokeLinejoin: "round",
  strokeLinecap: "round",
} as const
const cream = "#fff8e8"
const coral = "#ff8492"
const amber = "#ffbf51"

function mirror(side: "L" | "R") {
  return side === "R" ? "translate(100 0) scale(-1 1)" : undefined
}

function Blush({ spread = 20, y = 53 }: { spread?: number; y?: number }) {
  return (
    <g data-pet-part="cheeks" fill={coral} opacity={0.76}>
      <ellipse cx={50 - spread} cy={y} rx={4.7} ry={2.8} />
      <ellipse cx={50 + spread} cy={y} rx={4.7} ry={2.8} />
    </g>
  )
}

function Nose() {
  return (
    <path
      data-pet-part="face"
      data-face="snout"
      d="M47 50.5Q50 49 53 50.5Q50 55 47 50.5"
      fill={ink}
    />
  )
}

/** A lucky tabby in white socks, with an enamel bell on a red silk collar. */
export function Cat({ p, s, a, ids, face, hat }: ArtProps) {
  return (
    <>
      <Joint part="tail" x={65} y={80}>
        <g data-pet-part="tail" data-tail="curl">
          <Shell ids={ids} d="M60 75Q82 83 81 68C61 54 94 41 94 66Q95 91 60 86Z" fill={p} />
          <path d="M82 67C68 57 91 49 93 65L88 63 86 68Z M81 74L91 77 88 80 79 77Z" fill={a} />
          <path d="M82 59L85 58" stroke={cream} strokeWidth={2} strokeLinecap="round" />
        </g>
      </Joint>
      <Shell
        ids={ids}
        part="torso"
        d="M33 56Q50 48 67 56C69 70 81 84 65 89Q49 94 33 89C21 84 32 69 33 56Z"
        fill={p}
      />
      <path d="M50 63C35 65 33 89 50 89C67 89 65 65 50 63" fill={s} />
      <g data-pet-part="feet" data-feet="paws">
        <Pair part="foot" x={38} y={84}>
          <path d="M43 84C47 93 39 93 30 92Q24 91 27 86Q32 78 43 84Z" fill={cream} {...outline} />
          <path d="M32 91V89M36 91V89" stroke={ink} strokeLinecap="round" strokeWidth={1.2} />
        </Pair>
      </g>
      <g data-pet-part="arms" data-arms="nubs">
        <Pair part="arm" x={30} y={63}>
          <path d="M30 61Q21 70 25 79C30 86 38 80 36 69Q36 58 30 61Z" fill={p} {...outline} />
          <path d="M25 75Q30 72 35 76C34 83 26 83 25 75" fill={cream} />
          <path d="M26 68L32 69 25 71Z" fill={a} />
        </Pair>
      </g>
      <path d="M31 58Q50 66 69 58L66 66Q50 72 34 66Z" fill="#ec526b" {...outline} />
      <Joint part="trinket" x={50} y={67}>
        <circle cx={50} cy={72} r={5.8} fill={amber} {...outline} />
        <path d="M45 71H55M50 74V77" stroke={ink} strokeWidth={1.6} />
        <circle cx={50} cy={74} r={1.5} fill={ink} />
        <circle cx={48} cy={69} r={1.2} fill={cream} />
      </Joint>
      <Joint part="head" x={50} y={60}>
        <Pair part="ear" x={29} y={35}>
          <path d="M19 44C17 38 15 15 20 14Q26 13 42 30L34 44Z" fill={p} {...outline} />
          <path d="M23 37L22 21Q30 25 34 32Z" fill={coral} />
        </Pair>
        <Shell
          ids={ids}
          part="head"
          fill={p}
          d="M50 25C30 25 19 33 17 46Q14 65 50 64Q86 65 83 46C81 33 70 25 50 25Z"
        />
        <path d="M38 28Q46 44 43 27ZM47 26Q50 49 53 26ZM57 27Q54 44 62 28Z" fill={a} />
        <path d="M28 57Q32 52 40 53Q50 45 60 53Q68 52 72 57Q54 69 28 57" fill={cream} />
        <Blush spread={22} />
        {sides.map((side) => (
          <g key={side} transform={mirror(side)}>
            <path d="M19 43L28 45 18 48ZM19 50L25 50 20 53Z" fill={a} />
            <path d="M23 51L11 49M24 55L14 58" fill="none" {...outline} strokeWidth={1.6} />
            <path d="M32 35L35 33" stroke={cream} strokeWidth={2.4} strokeLinecap="round" />
          </g>
        ))}
        <Nose />
        {face}
        <g transform="translate(0 -3)">{hat}</g>
      </Joint>
    </>
  )
}

/** A little mountain messenger with a brush tail and a windblown scarf. */
export function Fox({ p, s, a, ids, face, hat }: ArtProps) {
  return (
    <>
      <Joint part="tail" x={64} y={79}>
        <g data-pet-part="tail" data-tail="bushy">
          <Shell ids={ids} d="M55 81C61 52 82 71 92 40Q110 90 64 87Z" fill={p} />
          <path d="M74 62Q87 57 92 43Q97 59 92 71L89 64 84 68 81 62Z" fill={cream} />
          <path d="M67 83Q82 83 92 71Q85 86 66 86Z" fill={a} />
        </g>
      </Joint>
      <Shell
        ids={ids}
        part="torso"
        fill={p}
        d="M35 59Q50 52 65 59L69 71Q78 84 64 88Q50 92 36 88Q22 84 31 71Z"
      />
      <path d="M37 67L50 72 63 67 60 76 63 75 50 88 37 75 40 76Z" fill={cream} />
      <g data-pet-part="feet" data-feet="paws">
        <Pair part="foot" x={38} y={83}>
          <path d="M34 82C26 83 21 92 31 92L41 92Q46 91 43 84" fill="#534257" {...outline} />
          <path d="M29 88L33 86" stroke="#aa919c" strokeWidth={2} strokeLinecap="round" />
        </Pair>
      </g>
      <g data-pet-part="arms" data-arms="nubs">
        <Pair part="arm" x={31} y={63}>
          <path d="M31 63Q21 76 28 83Q36 86 38 71Q40 59 31 63Z" fill={p} {...outline} />
          <path d="M28 73L31 76 35 75Q33 85 28 82Q25 79 28 73" fill="#534257" />
        </Pair>
      </g>
      <Joint part="fringe" x={32} y={64}>
        <path
          d="M33 65C18 56 17 71 5 65Q9 81 20 76L18 82Q34 79 33 65Z"
          fill="#e44c5a"
          {...outline}
        />
        <path d="M14 69L15 75M18 68L19 73" stroke="#ffda7c" strokeWidth={2} />
      </Joint>
      <path d="M33 57Q50 65 67 57Q78 69 50 70Q22 69 33 57Z" fill="#fa5860" {...outline} />
      <path d="M35 64Q50 70 65 64" fill="none" stroke="#c33553" strokeWidth={2} />
      <Joint part="trinket" x={37} y={66}>
        <path d="M37 62L42 67 37 73 32 67Z" fill={amber} {...outline} />
        <path d="M37 64L38 67 36 68Z" fill={cream} />
      </Joint>
      <Joint part="head" x={50} y={60}>
        <Pair part="ear" x={28} y={37}>
          <path d="M23 44Q11 27 13 8Q32 14 42 34Z" fill={a} {...outline} />
          <path d="M15 10L28 18 21 17 20 23 15 20Z" fill={ink} />
          <path d="M27 41Q18 32 19 20L36 34Z" fill={cream} />
        </Pair>
        <Shell
          ids={ids}
          part="head"
          fill={p}
          d="M50 28Q29 27 22 43L13 46 20 50 14 52Q26 59 39 61Q50 69 61 61Q74 59 86 52L80 50 87 46 78 43Q71 27 50 28Z"
        />
        <path
          d="M18 52Q33 46 45 52Q50 47 55 52Q67 46 82 52Q69 59 60 60Q50 68 40 60Q31 59 18 52Z"
          fill={cream}
        />
        {sides.map((side) => (
          <g key={side} transform={mirror(side)}>
            <path d="M28 42Q28 36 41 36Q37 40 28 42" fill={a} />
            <path d="M29 47L22 46 28 45M33 53L29 57 35 54" fill="#e25556" />
          </g>
        ))}
        <path d="M50 32L54 36 50 41 46 36Z" fill={s} />
        <Blush spread={23} y={51} />
        <Nose />
        {face}
        {hat}
      </Joint>
    </>
  )
}

/** One floppy ear, long hind paws and a cross-body carrot purse. */
export function Rabbit({ p, s, a, ids, face, hat }: ArtProps) {
  return (
    <>
      <Joint part="tail" x={65} y={80}>
        <path
          data-pet-part="tail"
          data-tail="puff"
          d="M66 74Q70 66 76 71Q86 70 85 79Q88 86 79 87Q73 91 66 85Z"
          fill={cream}
          {...outline}
        />
        <path d="M75 84Q82 85 83 78" fill="none" stroke={s} strokeWidth={3} />
      </Joint>
      <Shell
        ids={ids}
        part="torso"
        fill={p}
        d="M34 59Q50 54 66 59Q65 67 72 79Q74 92 50 89Q26 92 28 79Q35 67 34 59Z"
      />
      <path d="M50 62Q68 71 62 86Q52 90 38 86Q32 71 50 62" fill={s} />
      <path d="M34 59L63 84" stroke={ink} strokeWidth={5} />
      <path d="M34 59L63 84" stroke={amber} strokeWidth={2.4} />
      <g data-pet-part="feet" data-feet="paws">
        <Pair part="foot" x={37} y={84}>
          <path d="M41 90C28 98 15 83 24 77C31 73 45 81 41 90Z" fill={cream} {...outline} />
          <path
            d="M30 85Q35 80 38 88Q34 92 30 85M26 83A1.6 1.6 0 1 1 26 82M30 80A1.4 1.4 0 1 1 30 79"
            fill={coral}
          />
        </Pair>
      </g>
      <Joint part="trinket" x={61} y={76}>
        <path d="M64 77Q59 67 66 71Q69 64 71 72Q78 73 66 78" fill="#74c981" {...outline} />
        <path d="M66 76Q71 83 53 88Q52 70 66 76Z" fill="#ff9845" {...outline} />
        <path d="M58 77L61 80M60 85L58 83" stroke="#c75c3b" strokeWidth={1.6} />
      </Joint>
      <g data-pet-part="arms" data-arms="nubs">
        <Pair part="arm" x={31} y={63}>
          <path d="M28 61C24 68 30 80 38 75Q43 70 34 64Q30 58 28 61Z" fill={s} {...outline} />
          <path d="M31 69L33 71" stroke={cream} strokeWidth={2.4} strokeLinecap="round" />
        </Pair>
      </g>
      <Joint part="head" x={50} y={60}>
        <Joint part="earL" x={36} y={32}>
          <path d="M30 34C27 15 11 40 8 25Q7 11 24 11Q39 10 45 33Z" fill={p} {...outline} />
          <path d="M27 20Q36 20 40 31L32 32Z" fill={coral} />
          <path
            d="M12 21Q16 13 26 15"
            stroke={s}
            fill="none"
            strokeWidth={3.5}
            strokeLinecap="round"
          />
          <path d="M18 29Q27 26 26 20" fill="none" {...outline} />
        </Joint>
        <Joint part="earR" x={62} y={32}>
          <path d="M54 31Q56 4 74 4C88 6 71 33 66 36Z" fill={p} {...outline} />
          <path d="M59 29Q64 8 73 10Q75 17 64 32Z" fill={coral} />
        </Joint>
        <Shell
          ids={ids}
          part="head"
          fill={p}
          d="M50 26C30 26 25 35 23 41C8 57 27 66 50 64C73 66 92 57 77 41C75 35 70 26 50 26Z"
        />
        <path d="M47 27Q50 35 44 40Q53 39 55 27" fill={s} />
        <path d="M24 55Q35 48 45 52Q50 50 55 52Q65 48 76 55Q68 65 50 63Q32 65 24 55" fill={cream} />
        <Blush spread={22} />
        <path d="M47 51Q50 49 53 51Q50 55 47 51Z" fill="#bc5368" />
        {face}
        <Joint part="crest" x={72} y={33}>
          <path d="M72 33C68 24 60 27 65 35L72 34C78 43 82 37 79 30Z" fill={a} {...outline} />
          <circle cx={72} cy={33} r={3.2} fill={amber} {...outline} />
        </Joint>
        <g transform="translate(0 -2)">{hat}</g>
      </Joint>
    </>
  )
}

/** Round ears tucked low behind a long snout, citrus fruit and a folded spa robe. */
export function Capybara({ p, s, a, ids, face, hat }: ArtProps) {
  return (
    <>
      <Shell
        ids={ids}
        part="torso"
        fill={p}
        d="M30 53Q15 57 10 74Q7 88 23 89L67 90Q91 86 78 60Q76 56 65 53Z"
      />
      <path d="M30 60L70 60L67 88H36Q26 79 30 60Z" fill={s} />
      <path d="M28 63L39 61L63 83H52Z" fill={a} />
      <path d="M73 62L62 62L38 83H50Z" fill={a} />
      <path d="M29 79Q51 83 70 79L70 86Q50 89 29 86Z" fill="#41607c" {...outline} />
      <g data-pet-part="feet" data-feet="paws">
        <Pair part="foot" x={34} y={85}>
          <path
            d="M39 85Q35 83 29 85C21 87 22 93 30 92H39Q43 91 39 85Z"
            fill="#81585c"
            {...outline}
          />
          <path d="M29 91L30 89M34 91L35 89" stroke={ink} strokeLinecap="round" strokeWidth={1.5} />
        </Pair>
      </g>
      <g data-pet-part="arms" data-arms="nubs">
        <Pair part="arm" x={31} y={64}>
          <path d="M20 64Q17 78 33 81Q43 79 35 71L35 62Q26 58 20 64Z" fill={p} {...outline} />
          <path d="M25 78Q26 71 32 69Q47 78 34 81Z" fill="#81585c" {...outline} />
          <path d="M34 75L37 77" stroke={ink} strokeWidth={1.5} strokeLinecap="round" />
        </Pair>
      </g>
      <Joint part="head" x={50} y={60}>
        <Pair part="ear" x={28} y={35}>
          <path d="M21 39C8 30 23 16 33 32Z" fill="#81585c" {...outline} />
          <path d="M22 34Q19 27 27 31Z" fill="#f4c6ab" />
        </Pair>
        <Shell
          ids={ids}
          part="head"
          fill={p}
          d="M50 24C27 24 21 29 18 47Q12 66 39 66L64 66Q87 66 82 47C80 29 73 24 50 24Z"
        />
        <path
          d="M32 37L36 36M64 36L68 37"
          stroke="#83585b"
          strokeWidth={2.6}
          strokeLinecap="round"
        />
        <path
          data-pet-part="face"
          data-face="snout"
          d="M50 46C37 46 32 63 45 64L55 64C68 63 63 46 50 46"
          fill="#d69472"
        />
        <path d="M45 49Q50 47 55 49Q56 53 50 54Q44 53 45 49" fill="#76494c" />
        <path d="M47 50L48 51M53 50L52 51" stroke={ink} strokeWidth={1.6} strokeLinecap="round" />
        {sides.map((side) => (
          <path
            key={side}
            transform={mirror(side)}
            d="M28 52L23 51M29 55L24 56"
            stroke="#97575d"
            strokeWidth={1.4}
            strokeLinecap="round"
          />
        ))}
        <g transform="translate(-10 0) scale(1.2 1)">{face}</g>
        {hat ? (
          <g transform="translate(0 -4)">{hat}</g>
        ) : (
          <Joint part="crest" x={50} y={25}>
            <g data-pet-part="orange">
              <path d="M50 8C36 4 33 27 50 25C67 27 64 4 50 8Z" fill="#ff9f36" {...outline} />
              <path d="M50 9Q55 0 65 5Q62 12 50 9Z" fill="#77cc70" {...outline} />
              <path d="M42 15L45 12" stroke={cream} strokeWidth={2.6} strokeLinecap="round" />
              <circle cx={55} cy={19} r={1.3} fill="#e36c30" />
            </g>
          </Joint>
        )}
      </Joint>
    </>
  )
}

/** A seed-hoarding hamster. The cheeks spread past the shoulders when seated. */
export function Chonk({ p, s, a, ids, face, hat }: ArtProps) {
  return (
    <>
      <Joint part="tail" x={78} y={81}>
        <circle
          data-pet-part="tail"
          data-tail="puff"
          cx={85}
          cy={77}
          r={9}
          fill={cream}
          {...outline}
        />
      </Joint>
      <Shell
        ids={ids}
        part="torso"
        fill={p}
        d="M26 47C9 54 3 78 22 86Q50 95 78 86C97 78 91 54 74 47Z"
      />
      <path d="M24 77Q25 61 50 58Q75 61 76 77Q71 88 50 88Q29 88 24 77" fill={s} />
      <g data-pet-part="feet" data-feet="paws">
        <Pair part="foot" x={30} y={85}>
          <path d="M22 85C17 92 36 95 37 89C38 82 24 80 22 85Z" fill="#ffbbad" {...outline} />
          <path d="M26 90L27 88M30 91L31 89" stroke={ink} strokeWidth={1.2} strokeLinecap="round" />
        </Pair>
      </g>
      <Joint part="trinket" x={50} y={69}>
        <path d="M50 64C41 67 32 84 50 86C68 84 59 67 50 64Z" fill="#624956" {...outline} />
        <path d="M50 66Q40 77 48 84Q45 74 50 66M51 66Q60 78 52 84Q55 75 51 66" fill={cream} />
      </Joint>
      <g data-pet-part="arms" data-arms="nubs">
        <Pair part="arm" x={26} y={64}>
          <path d="M23 69C24 81 43 84 44 76Q45 69 32 67Q24 60 23 69Z" fill={p} {...outline} />
          <path d="M36 72Q43 69 43 76Q43 81 36 79Z" fill="#ffbbad" />
        </Pair>
      </g>
      <Joint part="head" x={50} y={60}>
        <Pair part="ear" x={27} y={34}>
          <circle cx={24} cy={27} r={12} fill={a} {...outline} />
          <circle cx={24} cy={27} r={7.5} fill="#ffbbad" />
        </Pair>
        <Shell
          ids={ids}
          part="head"
          fill={p}
          d="M50 22Q25 21 19 41C-3 53 19 79 42 64Q50 61 58 64C81 79 103 53 81 41Q75 21 50 22Z"
        />
        <path
          d="M45 23Q50 27 55 23Q50 41 61 49Q72 42 85 50Q94 61 72 67Q65 68 57 63Q50 60 43 63Q35 68 28 67Q6 61 15 50Q28 42 39 49Q50 41 45 23"
          fill={cream}
        />
        <path d="M32 27L36 37Q37 31 41 24ZM68 27L64 37Q63 31 59 24Z" fill={a} />
        <Blush spread={27} y={55} />
        <path
          d="M20 55L22 53M24 55L26 53M74 55L76 53M78 55L80 53"
          stroke={cream}
          strokeWidth={1.4}
          strokeLinecap="round"
        />
        <path d="M47 51Q50 49 53 51Q50 55 47 51" fill="#bc5368" />
        {face}
        <g transform="translate(0 -6)">{hat}</g>
      </Joint>
    </>
  )
}

/** A young sky dragon with a faceted crest, paired sails and a spade tail. */
export function Dragon({ p, s, a, ids, face, hat }: ArtProps) {
  return (
    <>
      <Joint part="tail" x={65} y={81}>
        <g data-pet-part="tail" data-tail="point">
          <path d="M61 75Q78 92 88 67Q88 96 59 87Z" fill={p} {...outline} />
          <path d="M79 70L90 57 96 74 88 71Z" fill={a} {...outline} />
          <path d="M86 68L90 62 91 69Z" fill={s} />
        </g>
      </Joint>
      <g data-pet-part="arms" data-arms="wings">
        <Pair part="wing" x={34} y={66}>
          <path d="M37 66Q22 49 6 45Q12 54 4 65Q15 61 18 74Q28 69 36 78Z" fill={a} {...outline} />
          <path d="M32 67L12 52Q20 61 18 70Q21 66 32 67" fill={s} />
          <path d="M12 53L7 62Q13 60 16 65Z" fill={p} />
        </Pair>
      </g>
      <Shell
        ids={ids}
        part="torso"
        fill={p}
        d="M36 55L64 55Q64 68 74 80Q74 91 50 91Q26 91 26 80Q36 68 36 55Z"
      />
      <path d="M50 58Q68 81 61 88Q50 92 39 88Q32 81 50 58" fill="#ffe1a3" />
      <path
        d="M43 71Q50 74 57 71M40 77Q50 81 60 77M40 84Q50 88 60 84"
        fill="none"
        stroke="#db945f"
        strokeWidth={1.6}
        strokeLinecap="round"
      />
      <g data-pet-part="feet" data-feet="paws">
        <Pair part="foot" x={35} y={84}>
          <path d="M24 90Q23 80 35 80Q42 81 42 90Q32 94 24 90Z" fill={p} {...outline} />
          <path
            d="M24 91L26 86 30 92 33 87 37 92Z"
            fill={cream}
            stroke={ink}
            strokeWidth={1.3}
            strokeLinejoin="round"
          />
        </Pair>
      </g>
      <Pair part="arm" x={31} y={63}>
        <path d="M28 62Q20 71 27 78Q36 83 38 66Q37 57 28 62Z" fill={p} {...outline} />
        <path d="M26 75L27 79 30 76 32 80 34 75" fill={cream} {...outline} strokeWidth={1.2} />
      </Pair>
      <Joint part="head" x={50} y={60}>
        <Pair part="ear" x={29} y={35}>
          <path d="M19 49L11 41 16 39 8 28Q23 27 32 39Z" fill={a} {...outline} />
          <path d="M23 42L14 33 24 36Z" fill={s} />
          <path d="M26 34Q15 22 24 8Q28 22 40 29Z" fill="#ffd579" {...outline} />
          <path d="M23 26L30 23M26 30L34 27" stroke="#cf7d4c" strokeWidth={1.5} />
        </Pair>
        <Shell
          ids={ids}
          part="head"
          fill={p}
          d="M50 24Q24 23 19 43Q15 61 34 60Q50 71 66 60Q85 61 81 43Q76 23 50 24Z"
        />
        <path d="M24 47L30 49 24 51 28 54 22 53ZM76 47L70 49 76 51 72 54 78 53Z" fill={a} />
        <path
          data-pet-part="face"
          data-face="snout"
          d="M50 48C39 48 39 53 36 55Q36 64 50 64Q64 64 64 55C61 53 61 48 50 48"
          fill={s}
        />
        <path d="M36 55Q36 64 50 64Q64 64 64 55" fill="none" {...outline} strokeWidth={1.3} />
        <path d="M45 51L46 52M55 51L54 52" stroke={ink} strokeWidth={2} strokeLinecap="round" />
        <path d="M40 57L43 61 44 57M60 57L57 61 56 57" fill={cream} stroke={ink} strokeWidth={1} />
        <Joint part="crest" x={50} y={32}>
          <path d="M50 23L57 31 50 40 43 31Z" fill={a} {...outline} />
          <path d="M50 26V36L45 31Z" fill="#96f4ee" />
          <path d="M50 26L55 31H50Z" fill={cream} />
        </Joint>
        {face}
        <g transform="translate(0 -4)">{hat}</g>
      </Joint>
    </>
  )
}
