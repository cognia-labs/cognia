/**
 * Shared transcript presentation primitives reused across `Transcript`,
 * `VirtualizedTranscript`, and `Inflight`:
 * - {@link ContextGroupView}: a folded burst of completed context-gathering tools.
 * - {@link FocusedCellFrame}: the single left accent bar marking the active find/backtrack cell.
 */
import React from "react"
import { Box, Text, type DOMElement } from "ink"

import { contextGroupLines } from "../format/context-group"
import type { ToolCell } from "../state/types"
import { useTheme } from "../theme/context"

/** A compact completed run with readable actions and bounded target previews. */
export function ContextGroupView({ tools, columns }: { tools: ToolCell[]; columns: number }) {
  const theme = useTheme()
  return (
    <Box flexDirection="column">
      {contextGroupLines(tools, columns).map((line, index) => (
        <Text key={index} color={index === 0 ? theme.statusDone : theme.text}>
          {line}
        </Text>
      ))}
    </Box>
  )
}

/** Wraps a transcript cell in the single left accent border when `focused` is true. */
export function FocusedCellFrame({
  focused,
  boxRef,
  testId,
  flexShrink,
  children,
}: {
  focused: boolean
  boxRef?: React.Ref<DOMElement>
  testId?: string
  flexShrink?: number
  children: React.ReactNode
}) {
  const theme = useTheme()
  if (!focused) return <>{children}</>
  return (
    <Box
      ref={boxRef}
      data-testid={testId}
      borderStyle="single"
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderColor={theme.accent}
      paddingLeft={1}
      {...(flexShrink !== undefined ? { flexShrink } : {})}
    >
      {children}
    </Box>
  )
}
