/**
 * The footer's "working" word, cycling through {@link SPINNER_VERBS} while a turn
 * streams (the Claude Code touch). Mirrors {@link Mascot}: this component owns the
 * only timer — an interval that advances the verb — and is never asserted on its
 * animation. While the turn is being aborted the word is a static "stopping"; the
 * timer runs only during active streaming, so a settling turn costs no ticks.
 */
import React from "react"
import { Text } from "ink"

import { useScreenReader } from "../render/context"
import { useAnimationTick } from "../render/use-animation-tick"
import { useCliTranslations } from "../i18n"
import { spinnerVerb } from "../format/spinner-verbs"
import type { TurnStatus } from "../state/types"

/** Verb rotation interval — slow enough to read each word. */
const VERB_MS = 1800

export function WorkingIndicator({
  turnStatus,
  compacting,
}: {
  turnStatus: TurnStatus
  /** The runtime reports it is compacting context — pin the verb on that. */
  compacting?: boolean
}) {
  const screenReader = useScreenReader()
  const t = useCliTranslations("cliUiCommon")
  const streaming = turnStatus === "streaming"
  // Rotate only while actively streaming; aborting shows a static word and
  // screen-reader mode holds `useAnimationTick` at 0 with zero timers.
  const tick = useAnimationTick(VERB_MS, streaming)

  return (
    <Text>
      {turnStatus === "aborting"
        ? t("stopping")
        : compacting
          ? t("compacting")
          : screenReader
            ? t("working")
            : spinnerVerb(tick)}
    </Text>
  )
}
