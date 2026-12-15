import { PassThrough, Writable } from "node:stream"
import React, { useEffect, useState } from "react"
import { Box, Text, render } from "ink"

import { TerminalScreen } from "../pty/terminal-screen"
import { ScrollView } from "../components/ScrollView"
import { useScroll } from "../hooks/useScroll"

// A pane that renders once while its content grows through the child's own
// state, as Inflight's paced reveal does during a streamed reply.
let output = ""
const stdout = new Writable({
  write(chunk, _encoding, callback) {
    output += chunk.toString()
    callback()
  },
}) as NodeJS.WriteStream
stdout.columns = 80
stdout.rows = 12
stdout.isTTY = true
const stdin = new PassThrough() as unknown as NodeJS.ReadStream
stdin.isTTY = true
stdin.setRawMode = () => stdin
stdin.ref = () => stdin
stdin.unref = () => stdin

const control = { grow: (_lines: number) => {} }
function Growing() {
  const [lines, setLines] = useState(1)
  useEffect(() => {
    control.grow = setLines
  }, [])
  return <Text>{Array.from({ length: lines }, (_, i) => `line-${i}`).join("\n")}</Text>
}
function Pane() {
  const scroll = useScroll()
  return (
    <Box height={stdout.rows} flexDirection="column">
      <ScrollView
        offset={scroll.offset}
        pinned={scroll.following}
        onMeasure={scroll.measure}
        remeasureRef={scroll.remeasureRef}
      >
        <Growing />
      </ScrollView>
    </Box>
  )
}

const instance = render(<Pane />, {
  stdin,
  stdout,
  interactive: true,
  exitOnCtrlC: false,
  incrementalRendering: false,
})
const settle = async () => {
  for (let i = 0; i < 10; i++) {
    await instance.waitUntilRenderFlush()
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
await settle()
control.grow(100)
await settle()
const screen = new TerminalScreen({ columns: stdout.columns, rows: stdout.rows })
screen.write(output.replaceAll("\n", "\r\n"))
const visible = screen.lines().filter((line) => line.startsWith("line-"))
instance.unmount()
process.stdout.write(JSON.stringify({ first: visible[0] ?? null, last: visible.at(-1) ?? null }))
