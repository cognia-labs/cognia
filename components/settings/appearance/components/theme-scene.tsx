/**
 * A palette drawn as the app itself: rail, chat list, an answer with a link and
 * a code block, composer. Every colour that decides how a palette feels is in
 * the picture, so the gallery needs no swatches or token names.
 *
 * Decoration next to a visible name, hence `aria-hidden`.
 */
import type { ResolvedThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"
import { cn } from "@/lib/utils"

function Line({
  x,
  y,
  width,
  fill,
  opacity = 1,
}: {
  x: number
  y: number
  width: number
  fill: string
  opacity?: number
}) {
  return <rect x={x} y={y} width={width} height={2.6} rx={1.3} fill={fill} opacity={opacity} />
}

export function ThemeScene({
  colors: c,
  className,
}: {
  colors: ResolvedThemeColors
  className?: string
}) {
  const ink = c.foreground
  return (
    <svg
      viewBox="0 0 176 110"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
      // `size-` in the class is what keeps a Button from shrinking it to an icon.
      className={cn("block aspect-[176/110] size-auto w-full", className)}
    >
      <rect width={176} height={110} fill={c.background} />
      <rect width={58} height={110} fill={c.sidebar} />
      <rect x={58} width={0.7} height={110} fill={c.border} />
      <rect x={13} width={0.7} height={110} fill={c.border} />

      <rect x={3.5} y={5} width={6.5} height={6.5} rx={2} fill={ink} opacity={0.85} />
      <rect x={2.4} y={16} width={8.8} height={8.8} rx={2.4} fill={c.sidebarAccent} />
      <circle cx={6.8} cy={20.4} r={2} fill={ink} opacity={0.8} />
      <circle cx={6.8} cy={31} r={2} fill={c.mutedForeground} opacity={0.7} />
      <circle cx={6.8} cy={41} r={2} fill={c.mutedForeground} opacity={0.7} />

      <Line x={18} y={8} width={20} fill={c.mutedForeground} opacity={0.7} />
      <circle cx={20} cy={18.5} r={1.9} fill="none" stroke={c.warning} strokeWidth={1.1} />
      <Line x={25} y={17.2} width={26} fill={ink} opacity={0.75} />
      <rect x={15.5} y={24} width={40} height={10} rx={2.6} fill={c.sidebarAccent} />
      <circle cx={20} cy={29} r={1.9} fill="none" stroke={c.primary} strokeWidth={1.1} />
      <Line x={25} y={27.7} width={23} fill={ink} opacity={0.9} />
      <Line x={25} y={39} width={19} fill={ink} opacity={0.55} />
      <Line x={25} y={49} width={25} fill={ink} opacity={0.55} />
      <Line x={25} y={59} width={16} fill={ink} opacity={0.55} />

      <rect x={112} y={9} width={54} height={11} rx={4.4} fill={c.muted} />
      <Line x={117} y={13.2} width={41} fill={ink} opacity={0.7} />
      <Line x={68} y={28} width={86} fill={ink} opacity={0.72} />
      <Line x={68} y={34.5} width={60} fill={ink} opacity={0.72} />
      <Line x={130} y={34.5} width={26} fill={c.link} />

      <rect
        x={68}
        y={42}
        width={98}
        height={28}
        rx={3.4}
        fill={c.card}
        stroke={c.border}
        strokeWidth={0.7}
      />
      <Line x={73} y={48} width={13} fill={c.chart1} />
      <Line x={88} y={48} width={30} fill={ink} opacity={0.55} />
      <Line x={77} y={54.5} width={24} fill={c.chart3} />
      <Line x={103} y={54.5} width={17} fill={c.chart2} />
      <Line x={77} y={61} width={38} fill={c.mutedForeground} opacity={0.6} />

      <rect
        x={68}
        y={82}
        width={98}
        height={19}
        rx={5.5}
        fill={c.card}
        stroke={c.input}
        strokeWidth={0.8}
      />
      <Line x={75} y={90.2} width={34} fill={c.mutedForeground} opacity={0.55} />
      <rect x={151.5} y={85.5} width={11.5} height={11.5} rx={3.8} fill={c.primary} />
      <path
        d="M157.25 94v-5.4m-2.1 2.1 2.1-2.1 2.1 2.1"
        fill="none"
        stroke={c.primaryForeground}
        strokeWidth={1.1}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
