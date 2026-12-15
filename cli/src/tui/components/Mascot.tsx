/**
 * The terminal mascot — a small creature that lives just above the footer and
 * reacts to the agent's state (idle / thinking / working / stopping). All the
 * art + mood logic is the pure {@link ../mascot/mascot} module; this component
 * owns only the animation ticker (an interval that advances the frame), which is
 * never asserted — mirroring how the footer treats its spinner.
 *
 * The ticker runs ONLY while the mood is animated (thinking/working); idle and
 * stopping are static, so a resting session costs zero re-renders.
 */
import React from "react"
import { Box, Text } from "ink"

import { MASCOT_MOOD_TOKEN, mascotView, type MascotMood } from "../mascot/mascot"
import { useAnimationTick } from "../render/use-animation-tick"
import { useTheme } from "../theme/context"
import type { MascotStyle } from "../../config/schema"

/** Frame interval — slow enough to be calm, fast enough to feel alive. */
const TICK_MS = 420

function MascotImpl({
  mood,
  style,
  enabled,
}: {
  mood: MascotMood
  style: MascotStyle
  enabled: boolean
}) {
  const theme = useTheme()
  // Animate only while the mood is animated (and shown): a resting session
  // runs no timer and costs zero re-renders. Shared via `animationClock`.
  const animated = mascotView(style, mood, 0).animated
  const tick = useAnimationTick(TICK_MS, enabled && animated)

  if (!enabled) return null

  const view = mascotView(style, mood, tick)
  const dots = animated ? ".".repeat(tick % 4) : ""
  return (
    <Box flexShrink={0}>
      <Text color={theme[MASCOT_MOOD_TOKEN[mood]]}>
        {view.creature}
        {view.word ? `  ${view.word}${dots}` : ""}
      </Text>
    </Box>
  )
}

// Memoized: all props are primitives, so this skips re-render on every streaming
// delta and re-renders only when mood/style/enabled actually change.
export const Mascot = React.memo(MascotImpl)
