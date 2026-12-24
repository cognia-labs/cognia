/**
 * The islands' artwork: one island and four buildings, drawn once and reused.
 * It is decoration. Which building stands where follows from the stage's place
 * in the run, and everything it could be mistaken for (state, owner, progress)
 * is written beside it.
 */

export const ISLAND_BUILDINGS = [
  "atlas-lighthouse",
  "atlas-workshop",
  "atlas-observatory",
  "atlas-harbour",
] as const

/** A lighthouse where the work starts, a harbour where it ends, and what is built between. */
export function buildingFor(index: number, count: number): (typeof ISLAND_BUILDINGS)[number] {
  if (index === 0) return "atlas-lighthouse"
  if (index === count - 1) return "atlas-harbour"
  return index % 2 === 1 ? "atlas-workshop" : "atlas-observatory"
}

/** Mounted once by the map; the islands refer to it by id. */
export function IslandArtwork() {
  return (
    <svg width="0" height="0" aria-hidden="true" className="absolute">
      <defs>
        <g id="atlas-tree">
          <path d="M-1 1v-12h3V1" fill="var(--atlas-beam)" />
          <path d="M0 -31 -9 -7 -5 -8 -10 -4 0 -2 10 -5 6 -8 9 -8Z" fill="var(--atlas-pine)" />
          <path d="M0 -31 -8 -12 -4 -13 -9 -6 0 -4Z" fill="var(--atlas-leaf)" />
        </g>
        <g id="atlas-rock">
          <path d="M0 0 -2 -5 4 -10 12 -8 16 -2 9 2Z" fill="var(--atlas-stone)" />
          <path d="M-2 -5 4 -10 11 -8 5 -5 3 0Z" fill="var(--atlas-side)" />
        </g>
        <g id="atlas-island">
          <path
            id="atlas-land"
            d="M-69 -2Q-71 -13 -51 -16Q-48 -24 -31 -22Q-20 -29 0 -24Q19 -30 31 -21Q54 -22 58 -12Q77 -9 68 2Q72 11 48 13Q38 22 18 18Q5 26 -14 20Q-29 24 -44 15Q-62 15 -60 8Q-72 5 -69 -2Z"
            fill="var(--atlas-coast)"
            opacity=".6"
            transform="translate(0 11) scale(1.1 1.16)"
          />
          <use
            href="#atlas-land"
            transform="translate(0 2) scale(.98 .99)"
            stroke="var(--atlas-surf)"
            strokeWidth="3"
          />
          <path
            d="M-68 -4v12l9 6 3 4 15 2 12 6 17 1 10 4 19 -4 22 -1 12 -7 12 -3 5 -8V-4Z"
            fill="var(--atlas-stone)"
          />
          <path
            d="M-57 4v12l13 4V7m9 5v12l10 3V10M4 12v18l11 -3V9m22 -4v20l10 -5V7"
            fill="var(--atlas-side)"
          />
          <path
            d="M-69 -2Q-70 -12 -51 -16Q-48 -24 -31 -22Q-20 -30 0 -24Q19 -30 31 -21Q54 -22 58 -12Q77 -9 68 2Q72 11 48 13Q38 22 18 18Q5 26 -14 20Q-29 24 -44 15Q-62 15 -60 8Q-72 5 -69 -2Z"
            fill="var(--atlas-sand)"
          />
          <ellipse cy="-4" rx="61" ry="21" fill="var(--atlas-land)" />
          <path
            d="M-52 -7Q-36 -23 -10 -17T40 -18L58 -5Q20 -20 1 -3T-52 -7"
            fill="var(--atlas-hill)"
          />
          <path d="M-6 -5Q-12 6 7 9T22 17" stroke="var(--atlas-wall)" fill="none" strokeWidth="5" />
          <use href="#atlas-tree" x="-40" y="-5" />
          <use href="#atlas-tree" transform="translate(-51 1) scale(.71)" />
          <use href="#atlas-tree" transform="translate(39 -3) scale(1.15)" />
          <use href="#atlas-tree" transform="translate(51 -1) scale(.72)" />
          <use href="#atlas-rock" transform="translate(33 13) scale(.77)" />
          <use href="#atlas-rock" transform="translate(-53 12) scale(.55)" />
          <path
            d="M-35 11l-2 -4m3 4 1 -5m1 5 3 -3M26 7l-1 -4m3 3 2 -4"
            stroke="var(--atlas-leaf)"
            strokeWidth="2"
          />
        </g>
        <g id="atlas-lighthouse">
          <path d="M-16 2 -10 -46H10L16 2Q2 9 -16 2" fill="var(--atlas-wall)" />
          <path
            d="M-14 -11Q0 -6 14 -11L13 -22Q0 -17 -13 -22ZM-12 -31Q0 -26 12 -31L11 -40Q0 -36 -11 -40"
            fill="var(--atlas-tile)"
          />
          <path d="M3 -46H10L16 2L5 5Z" fill="var(--atlas-beam)" opacity=".18" />
          <path d="M-4 5V-2a4 4 0 018 0V5" fill="var(--atlas-beam)" />
          <rect x="-11" y="-60" width="22" height="15" rx="2" fill="var(--atlas-beam)" />
          <path d="M-8 -57h6v9h-6Zm9 0h7v9H1Z" fill="var(--atlas-sun)" />
          <path d="M-16 -45h32v4h-32Z" fill="var(--atlas-beam)" />
          <path d="M-15 -60 0 -70 15 -60Z" fill="var(--atlas-darktile)" />
          <path d="M-15 -60 0 -70 5 -60Z" fill="var(--atlas-tile)" />
          <path d="M0 -68v-6" stroke="var(--atlas-beam)" strokeWidth="2" />
        </g>
        <g id="atlas-workshop">
          <path d="M-34 -24 -9 -41 32 -31 32 -4 8 6 -34 -3Z" fill="var(--atlas-wall)" />
          <path d="M8 6V-20L21 -34 32 -26V-4Z" fill="var(--atlas-side)" />
          <path d="M-39 -22 -20 -45 20 -37 8 -12Z" fill="var(--atlas-tile)" />
          <path
            d="M-22 -44 21 -38 37 -22 32 -20 21 -32 8 -12 4 -14 17 -35 -22 -42Z"
            fill="var(--atlas-darktile)"
          />
          <path d="M-17 -37V-55L-9 -53V-35Z" fill="var(--atlas-side)" />
          <path d="M-9 -35V-53L-4 -55V-38Z" fill="var(--atlas-stone)" />
          <path d="M-19 -53V-57L-11 -59 -2 -57V-53L-10 -51Z" fill="var(--atlas-beam)" />
          <path
            d="M-28 -17l10 2v9l-10 -2Zm17 4 9 2v10l-9 -2ZM16 2v-14l9 -3v13"
            fill="var(--atlas-roof)"
          />
          <path d="M-23 -16V-7M-6 -12V-2" stroke="var(--atlas-wall)" strokeWidth="1.5" />
          <circle cx="-17" cy="-66" r="6" fill="var(--atlas-surf)" opacity=".95" />
          <circle cx="-29" cy="-72" r="4" fill="var(--atlas-surf)" />
        </g>
        <g id="atlas-observatory">
          <rect x="-26" y="-24" width="52" height="23" fill="var(--atlas-wall)" />
          <ellipse rx="26" ry="7" cy="-2" fill="var(--atlas-wall)" />
          <path d="M4 -22H26V-2Q26 4 4 5Z" fill="var(--atlas-side)" />
          <path d="M-27 -24a27 27 0 0154 0Q0 -13 -27 -24" fill="var(--atlas-glaze)" />
          <path d="M-5 -50Q17 -40 8 -19L24 -23Q29 -46 -5 -50" fill="var(--atlas-roof)" />
          <path d="M-28 -25q28 10 56 0v5q-28 11 -56 0Z" fill="var(--atlas-beam)" />
          <g transform="translate(16 -39) rotate(-34)">
            <rect x="-5" y="-6" width="31" height="12" rx="2" fill="var(--atlas-beam)" />
            <rect x="3" y="-6" width="14" height="12" fill="var(--atlas-wall)" />
            <rect x="22" y="-9" width="6" height="18" rx="1" fill="var(--atlas-sun)" />
          </g>
          <path
            d="M-18 -14v7M-10 -12v7M-2 -11v7M15 -12V1"
            stroke="var(--atlas-roof)"
            strokeWidth="4"
          />
        </g>
        <g id="atlas-harbour">
          <path d="M-22 -19 5 -29 28 -22V-4L2 6 -22 0" fill="var(--atlas-wall)" />
          <path d="M2 6V-17L28 -22V-4Z" fill="var(--atlas-side)" />
          <path d="M-31 -17 -7 -38 5 -12Z" fill="var(--atlas-roof)" />
          <path d="M-7 -38 18 -46 35 -23 5 -12Z" fill="var(--atlas-glaze)" />
          <path d="M-16 -1V-12L-7 -10V4ZM8 -10l13 -5v8L8 -3Z" fill="var(--atlas-beam)" />
          <path d="M5 -40V-71" stroke="var(--atlas-beam)" strokeWidth="2.6" />
          <path
            d="M6 -70Q16 -76 22 -70T36 -68L29 -62 36 -55Q24 -51 19 -56T6 -55"
            fill="var(--atlas-tile)"
          />
          <path d="M10 -65l4 3 5 -5" stroke="var(--atlas-wall)" fill="none" strokeWidth="2.5" />
        </g>
      </defs>
    </svg>
  )
}
