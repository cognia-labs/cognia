import { Joint, Pair, Shell, ink, type ArtProps } from "./pet-art"

const line = {
  stroke: ink,
  strokeWidth: 1.9,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const
const orange = "#ffac48"
const ivory = "#fff9e9"
const coral = "#ff6b79"

function Blush({ x = 30 }: { x?: number }) {
  return (
    <g data-pet-part="cheeks" fill={coral} opacity=".62">
      <ellipse cx={x} cy="53" rx="4.4" ry="2.4" />
      <ellipse cx={100 - x} cy="53" rx="4.4" ry="2.4" />
    </g>
  )
}

function Paddles() {
  return (
    <g data-pet-part="feet" data-feet="webbed">
      <Pair part="foot" x={38} y={82}>
        <path d="M42 81 Q44 92 38 92 L27 92 Q21 91 27 87 Q25 84 34 83Z" fill={orange} {...line} />
        <path
          d="M31 88 L34 86"
          fill="none"
          stroke="#ffe49d"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </Pair>
    </g>
  )
}

export function Duck({ p, s, a, face, hat, ids }: ArtProps) {
  return (
    <>
      <Joint part="tail" x={71} y={72}>
        <g data-pet-part="tail" data-tail="fan">
          <Shell ids={ids} fill={p} d="M65 68 Q80 67 91 55 Q96 65 88 71 L93 70 Q89 84 66 81Z" />
          <path d="M75 73 Q82 71 86 65 Q85 73 75 76" fill={a} />
        </g>
      </Joint>
      <Paddles />
      <Shell
        part="torso"
        ids={ids}
        fill={p}
        d="M25 70 Q26 52 45 51 Q70 49 79 69 C87 93 22 94 25 70Z"
      />
      <path data-pet-part="belly" fill={s} d="M34 82 C34 68 57 65 65 82 Q51 90 34 82" />
      <g data-pet-part="arms" data-arms="wings">
        <Pair part="wing" x={29} y={63}>
          <Shell ids={ids} fill={p} d="M34 59 Q36 75 18 80 L19 76 Q9 79 12 70 Q16 57 34 59Z" />
          <path
            d="M16 71 Q20 64 26 64"
            stroke={ivory}
            strokeWidth="2.5"
            strokeLinecap="round"
            fill="none"
          />
        </Pair>
      </g>
      {/* Sailor collar and knotted neckerchief. */}
      <path d="M28 58 L32 69 L49 75 L69 68 L72 57Z" fill="#40539c" {...line} />
      <path d="M32 64 L49 71 L68 64" {...line} stroke="white" strokeWidth="1.6" fill="none" />
      <Joint part="trinket" x={50} y={70}>
        <path d="M50 70 Q39 69 41 80 L50 76 L59 80 Q61 70 50 70Z" fill={coral} {...line} />
        <circle cx="50" cy="71" r="3.6" fill="#ffcd57" {...line} />
      </Joint>
      <Joint part="head" x={50} y={60}>
        {!hat && (
          <Joint part="crest" x={49} y={27}>
            <path d="M43 26 Q29 10 47 16 Q57 2 57 15 Q68 13 55 26Z" fill={p} {...line} />
          </Joint>
        )}
        <Shell ids={ids} fill={p} d="M21 43 C24 14 76 14 79 43 C95 75 5 75 21 43Z" />
        <path
          d="M27 38 Q30 32 37 30"
          fill="none"
          stroke="white"
          strokeWidth="3.5"
          strokeLinecap="round"
          opacity=".8"
        />
        <Blush />
        <path
          data-pet-part="face"
          data-face="beak"
          d="M40 54 C40 51 46 53 50 50 C54 53 60 51 60 54 Q59 60 50 60 Q41 60 40 54Z"
          fill={orange}
          {...line}
          strokeWidth="1.45"
        />
        {face}
        <g transform="translate(0 -6)">{hat}</g>
      </Joint>
    </>
  )
}

export function Owl({ p, s, a, face, hat, ids }: ArtProps) {
  return (
    <>
      <Shell part="torso" ids={ids} fill={p} d="M22 55 Q49 37 78 55 C77 101 23 101 22 55Z" />
      <path data-pet-part="belly" d="M32 65 Q50 52 68 65 Q64 88 50 87 Q36 86 32 65" fill={s} />
      <path
        d="M37 71 l4 3 4 -3 M55 71 l4 3 4 -3 M46 78 l4 3 4 -3"
        fill="none"
        {...line}
        stroke={a}
        strokeWidth="3"
      />
      <g data-pet-part="arms" data-arms="wings">
        <Pair part="wing" x={27} y={57}>
          <Shell
            ids={ids}
            fill={a}
            d="M31 54 Q36 74 22 84 L21 79 L15 82 L15 75 L10 76 Q8 53 31 54Z"
          />
          <path d="M15 67 Q19 58 27 60 L23 70 L20 66Z" fill={p} />
        </Pair>
      </g>
      <g data-pet-part="feet" data-feet="paws">
        <Pair part="foot" x={39} y={85}>
          <path
            d="M31 89 Q31 83 38 83 Q46 82 45 90 Q44 94 40 91 Q36 94 35 91 Q31 93 31 89Z"
            {...line}
            fill={orange}
          />
        </Pair>
      </g>
      <Joint part="head" x={50} y={58}>
        <g data-pet-part="ears" data-ears="tuft">
          <Pair part="ear" x={28} y={35}>
            <path d="M23 43 Q12 29 13 12 Q21 20 38 23 L42 33Z" fill={a} {...line} />
            <path d="M27 35 L20 22 L33 28Z" fill={s} />
          </Pair>
        </g>
        <Shell
          ids={ids}
          fill={p}
          d="M50 20 C73 20 87 31 86 51 L88 56 L82 56 L84 60 Q69 72 50 66 Q31 72 16 60 L18 56 L12 56 L14 51 C13 31 27 20 50 20Z"
        />
        <path
          d="M50 37 C32 20 11 42 23 56 Q29 64 41 61 L50 65 L59 61 Q71 64 77 56 C89 42 68 20 50 37Z"
          fill={ivory}
          stroke={a}
          strokeWidth="2"
        />
        <path d="M44 27 Q50 29 56 27 L50 33Z" fill={a} />
        <path
          data-pet-part="face"
          data-face="beak"
          d="M43 54 Q50 47 57 54 L50 62Z"
          fill={orange}
          {...line}
          strokeWidth="1.4"
        />
        {face}
        <Joint part="trinket" x={72} y={29}>
          <path
            d="M73 20 A8 8 0 1 0 80 31 Q68 33 73 20Z"
            fill="#ffd559"
            {...line}
            strokeWidth="1.4"
          />
        </Joint>
        <g transform="translate(0 -7)">{hat}</g>
      </Joint>
    </>
  )
}

export function Penguin({ p, s, a, face, hat, ids }: ArtProps) {
  return (
    <>
      <Paddles />
      <g data-pet-part="arms" data-arms="wings">
        <Pair part="wing" x={30} y={61}>
          <Shell ids={ids} fill={a} d="M33 56 C20 54 7 82 16 82 Q29 79 33 56Z" />
          <path d="M16 77 Q19 67 24 65 Q21 75 16 77" fill={s} />
        </Pair>
      </g>
      <Shell
        part="torso"
        ids={ids}
        fill={a}
        d="M31 46 Q50 37 69 46 C74 61 91 88 50 88 C9 88 26 61 31 46Z"
      />
      <path data-pet-part="belly" fill={ivory} d="M32 81 C30 55 70 55 68 81 Q50 91 32 81" />
      <Joint part="head" x={50} y={59}>
        <Shell ids={ids} fill={a} d="M23 49 C22 5 78 5 77 49 Q79 65 50 64 Q21 65 23 49Z" />
        <path d="M50 39 C39 20 23 41 28 54 C33 67 67 67 72 54 C77 41 61 20 50 39Z" fill={ivory} />
        <path
          d="M37 28 Q41 24 46 24"
          stroke={p}
          strokeWidth="3"
          strokeLinecap="round"
          fill="none"
        />
        <Blush x={32} />
        <path
          data-pet-part="face"
          data-face="beak"
          d="M42 55 Q50 47 58 55 Q49 64 42 55Z"
          fill={orange}
          {...line}
          strokeWidth="1.4"
        />
        {face}
        <path d="M20 42 C17 5 83 5 80 42" {...line} fill="none" strokeWidth="4" />
        <path d="M20 42 C17 5 83 5 80 42" fill="none" stroke={s} strokeWidth="1.6" />
        <Pair part="ear" x={24} y={43}>
          <rect x="14" y="33" width="13" height="22" rx="6" fill={p} {...line} />
          <rect x="15" y="38" width="6" height="11" rx="3" fill={s} />
        </Pair>
        <g transform="translate(0 -12)">{hat}</g>
      </Joint>
      <Joint part="fringe" x={64} y={64}>
        <path d="M57 65 L66 85 L70 82 L74 83 L77 79 L68 61Z" {...line} fill={coral} />
        <path d="M64 76 L72 72" stroke={ivory} strokeWidth="3" />
      </Joint>
      <path
        d="M27 55 Q48 65 73 55 Q81 63 72 66 Q50 74 28 66 Q19 63 27 55Z"
        fill={coral}
        {...line}
      />
      <path d="M35 59 L34 67 M41 61 L40 69" stroke={ivory} strokeWidth="2.5" />
      <circle cx="65" cy="63" r="5" fill="#ffe16e" {...line} />
      <path d="M65 60 L65 66 M62 63 H68" stroke="white" strokeWidth="2" />
    </>
  )
}

export function Turtle({ p, s, a, face, hat, ids }: ArtProps) {
  return (
    <>
      <Joint part="tail" x={80} y={73}>
        <path
          data-pet-part="tail"
          data-tail="point"
          {...line}
          fill={p}
          d="M76 78 Q90 81 95 67 L77 70Z"
        />
      </Joint>
      <g data-pet-part="feet" data-feet="paws">
        <Joint part="footL" x={35} y={78}>
          <Shell ids={ids} fill={p} d="M28 75 Q17 82 22 89 Q28 96 42 86 L44 76Z" />
          <path d="M25 88 L28 86 M29 90 L32 88" stroke={s} strokeWidth="2" />
        </Joint>
        <Joint part="footR" x={68} y={78}>
          <Shell ids={ids} fill={p} d="M58 84 Q70 96 78 89 Q84 84 75 74 L59 72Z" />
          <path d="M75 88 L72 86 M71 90 L68 88" stroke={s} strokeWidth="2" />
        </Joint>
      </g>
      {/* Quarter view exposes the honeycomb pattern behind the shoulder. */}
      <g data-pet-part="feature" data-feature="shell">
        <Shell ids={ids} fill="#297b78" d="M29 64 C28 19 88 18 89 63 Q84 80 54 81Z" />
        <path
          d="M53 35 L69 43 L83 43 M69 43 L66 58 L78 67 L88 61 M66 58 L58 62"
          fill="none"
          stroke="#9ce3b0"
          strokeWidth="2.5"
          strokeLinejoin="round"
        />
        <path d="M73 47 Q83 44 84 57 L78 61 L70 55Z" fill="#51b099" />
        <path d="M64 34 Q72 36 74 40" stroke="#c1f9cf" strokeWidth="3" strokeLinecap="round" />
        <path d="M57 69 Q80 69 87 60 Q96 64 87 71 Q76 80 55 77Z" fill="#ffde8c" {...line} />
      </g>
      <Shell
        ids={ids}
        part="torso"
        fill={p}
        d="M21 66 Q31 48 57 56 Q80 69 69 81 C56 94 12 86 21 66Z"
      />
      <path
        data-pet-part="belly"
        d="M26 74 Q35 58 54 65 Q64 69 60 82 Q39 90 26 74Z"
        fill="#ffedbd"
      />
      <path
        data-pet-part="feature"
        data-feature="plastron"
        d="M35 72 Q44 78 54 73 M37 79 Q44 83 53 79"
        fill="none"
        stroke="#d79c59"
        strokeWidth="1.6"
      />
      <g data-pet-part="arms" data-arms="nubs">
        <Joint part="armL" x={24} y={64}>
          <Shell ids={ids} fill={p} d="M28 64 C26 79 11 86 9 78 C6 70 20 60 28 64Z" />
          <circle cx="18" cy="72" r="3" fill={a} />
        </Joint>
        <Joint part="armR" x={59} y={65}>
          <Shell ids={ids} fill={p} d="M54 64 Q64 61 72 78 Q74 86 65 84 Q52 81 54 64Z" />
          <circle cx="62" cy="72" r="3" fill={a} />
          <circle cx="66" cy="77" r="1.9" fill={a} />
        </Joint>
      </g>
      <Joint part="head" x={42} y={62}>
        <g transform="translate(-10 3)">
          {!hat && (
            <Joint part="crest" x={50} y={30}>
              <path
                d="M50 30 C48 19 57 10 67 11 Q67 26 50 27 Q33 26 34 15 Q46 13 50 30Z"
                fill="#89d26c"
                {...line}
              />
              <path d="M50 30 L60 18 M50 30 L41 20" fill="none" stroke="#407867" strokeWidth="2" />
            </Joint>
          )}
          <Shell ids={ids} fill={p} d="M20 49 C21 16 79 16 80 49 Q82 65 50 64 Q19 65 20 49Z" />
          <path
            data-pet-part="face"
            data-face="snout"
            fill={s}
            d="M24 53 Q50 44 76 53 C73 66 28 66 24 53"
          />
          <path d="M47 51v.2 M53 51v.2" {...line} strokeWidth="2.5" />
          <path d="M45 32 L50 29 L55 32 L53 37 H47Z" fill={a} />
          <circle cx="40" cy="36" r="2.4" fill={a} />
          <circle cx="60" cy="36" r="2.4" fill={a} />
          {face}
          <g transform="translate(0 -4)">{hat}</g>
        </g>
      </Joint>
    </>
  )
}

export function Axolotl({ p, s, a, face, hat, ids }: ArtProps) {
  return (
    <>
      <Joint part="tail" x={65} y={78}>
        <g data-pet-part="tail" data-tail="fan">
          <Shell ids={ids} fill="#ff92ad" d="M58 75 C76 84 91 43 95 65 Q98 90 61 86Z" />
          <path fill={p} stroke={ink} strokeWidth="1.5" d="M60 77 Q81 78 91 65 Q85 85 62 84" />
        </g>
      </Joint>
      <g data-pet-part="feet" data-feet="paws">
        <Pair part="foot" x={37} y={81}>
          <path
            {...line}
            d="M33 77 Q24 78 23 89 Q24 93 28 90 Q30 95 33 91 Q37 94 41 83Z"
            fill={p}
          />
          <ellipse cx="31" cy="85" rx="3.5" ry="2.5" fill="#ffb0b8" />
        </Pair>
      </g>
      <Shell part="torso" ids={ids} fill={p} d="M31 67 Q50 40 69 67 Q77 91 50 89 Q23 91 31 67Z" />
      <path data-pet-part="belly" d="M38 84 C33 59 67 59 62 84 Q50 90 38 84" fill={s} />
      <Joint part="trinket" x={50} y={68}>
        <path d="M36 63 Q50 76 64 63" fill="none" {...line} stroke={a} strokeWidth="3.4" />
        <path
          d="M50 79 C34 69 46 63 50 69 C54 63 66 69 50 79Z"
          fill={coral}
          {...line}
          strokeWidth="1.5"
        />
        <circle cx="46" cy="70" r="1.6" fill="white" />
      </Joint>
      <Joint part="head" x={50} y={60}>
        <g data-pet-part="ears" data-ears="gills">
          <Pair part="ear" x={26} y={46}>
            <path
              d="M32 41 C35 26 22 10 15 16 Q9 22 19 34 C-2 21 1 45 16 45 C-4 48 8 65 22 53 L31 50Z"
              fill="#ff7497"
              {...line}
            />
            <path
              d="M28 43 Q23 28 18 23 M25 45 L11 36 M25 46 L12 53"
              stroke="#ffd3d7"
              fill="none"
              strokeWidth="3"
              strokeLinecap="round"
            />
          </Pair>
        </g>
        <Shell ids={ids} fill={p} d="M17 48 Q19 26 50 26 Q81 26 83 48 C87 74 13 74 17 48Z" />
        <path
          d="M24 42 Q26 36 35 34"
          fill="none"
          stroke="white"
          strokeWidth="3.3"
          strokeLinecap="round"
          opacity=".8"
        />
        <circle cx="50" cy="34" r="2.7" fill={s} />
        <circle cx="57" cy="35" r="1.6" fill={s} />
        <Blush x={28} />
        {face}
        <g transform="translate(0 -2)">{hat}</g>
      </Joint>
      <g data-pet-part="arms" data-arms="nubs">
        <Pair part="arm" x={35} y={65}>
          <Shell
            ids={ids}
            fill={p}
            d="M38 68 Q37 75 27 79 Q23 80 23 77 Q17 77 20 72 Q16 69 24 66 Q39 60 38 68Z"
          />
          <circle cx="26" cy="72" r="2.4" fill="#ff99a9" />
        </Pair>
      </g>
    </>
  )
}

export function Octopus({ p, s, a, face, hat, ids }: ArtProps) {
  return (
    <>
      {/* The back six tentacles tuck under the mantle. Both front curls stay
        above it so a raised arm remains visible during a wave. */}
      <g data-pet-part="tentacles">
        <Pair part="wing" x={30} y={66}>
          <Shell ids={ids} fill={a} d="M37 65 Q32 84 15 85 Q7 81 14 77 Q24 76 23 66Z" />
        </Pair>
        <Pair part="foot" x={40} y={69}>
          <Shell ids={ids} fill={p} d="M47 68 C50 82 34 100 23 89 C18 80 31 80 32 69Z" />
          <path
            d="M26 86 Q29 92 37 85"
            stroke={s}
            strokeWidth="3"
            fill="none"
            strokeLinecap="round"
          />
        </Pair>
        <Joint part="fringe" x={47} y={67}>
          <Shell ids={ids} fill={p} d="M42 63 Q46 73 39 83 C32 94 51 98 52 77 L53 65Z" />
        </Joint>
        <Joint part="trinket" x={56} y={67}>
          <Shell ids={ids} fill={p} d="M50 65 Q49 94 61 91 Q69 89 63 82 Q58 75 61 67Z" />
        </Joint>
      </g>
      <Joint part="head" x={50} y={61}>
        <Shell
          part="torso"
          ids={ids}
          fill={p}
          d="M16 55 C16 33 28 19 50 19 C72 19 84 33 84 55 C84 85 16 85 16 55Z"
        />
        <path data-pet-part="belly" d="M28 65 C30 48 70 48 72 65 Q52 81 28 65" fill={s} />
        <path
          d="M28 35 Q32 29 40 27"
          stroke="white"
          strokeWidth="4"
          fill="none"
          strokeLinecap="round"
          opacity=".8"
        />
        <circle cx="24" cy="41" r="2.3" fill={s} />
        <circle cx="50" cy="56" r="7.5" fill="#ff94a1" {...line} strokeWidth="1.4" />
        <Blush x={27} />
        {face}
        <Joint part="crest" x={71} y={30}>
          <path
            d="M72 14 Q74 13 76 23 Q94 20 81 31 Q89 45 73 36 Q60 46 65 32 Q49 25 67 24Z"
            fill="#ffbf4d"
            {...line}
          />
          <circle cx="73" cy="29" r="3.4" fill="#fff0a3" />
          <circle cx="69" cy="26" r="1.5" fill="white" />
        </Joint>
        <g transform="translate(0 -9)">{hat}</g>
      </Joint>
      <g data-pet-part="tentacles">
        {" "}
        <Pair part="arm" x={27} y={64}>
          <Shell
            ids={ids}
            fill={p}
            d="M31 66 C22 86 1 75 4 63 C5 53 17 53 15 63 Q16 69 23 61 C29 57 34 60 31 66Z"
          />
          <path
            d="M8 66 Q11 76 25 71"
            stroke={s}
            fill="none"
            strokeWidth="4"
            strokeLinecap="round"
          />
          <circle cx="12" cy="69" r="1.6" fill={a} />
          <circle cx="18" cy="72" r="1.6" fill={a} />
        </Pair>
      </g>
    </>
  )
}
