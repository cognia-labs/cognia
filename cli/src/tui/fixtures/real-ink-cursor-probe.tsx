import { PassThrough, Writable } from "node:stream"
import React from "react"
import { Box, Text, render } from "ink"

import { DEFAULT_RESOLVED_CONFIG, RENDER_DEFAULTS } from "../../config/schema"
import { TerminalScreen } from "../pty/terminal-screen"
import { RenderPrefsProvider } from "../render/context"
import { ThemeProvider } from "../theme/context"
import { BUILTIN_THEMES } from "../theme/builtins"
import { TuiInputProvider } from "../input/input-router"
import { createInitialState } from "../state/initial"
import { Input } from "../components/Input"
import { TuiViewportFrame } from "../components/app/TuiViewportFrame"
import { ScrollView } from "../components/ScrollView"
import { useScroll } from "../hooks/useScroll"
import { useTerminalSize } from "../hooks/useTerminalSize"

let output = ""
const stdout = new Writable({
  write(chunk, _encoding, callback) {
    output += chunk.toString()
    callback()
  },
}) as NodeJS.WriteStream
stdout.columns = 80
stdout.rows = 24
stdout.isTTY = true
const stdin = new PassThrough() as unknown as NodeJS.ReadStream
stdin.isTTY = true
stdin.setRawMode = () => stdin
stdin.ref = () => stdin
stdin.unref = () => stdin

const config = { ...DEFAULT_RESOLVED_CONFIG, cwd: "/work" }
const state = createInitialState(config, "cursor-probe")

const native = process.env.COGNIA_TUI_CURSOR === "native"
const draft = {
  ...state.input,
  buffer: { lines: ["skip", "0123456789abcd中文x"], cursorRow: 1, cursorCol: 16 },
}
const editor = (input = state.input, disabled = false) => (
  <Input
    input={input}
    dispatch={() => {}}
    onSubmit={() => {}}
    disabled={disabled}
    cwd="/work"
    width={native ? 20 : 80}
    composerRows={2}
    localSuggestEnabled={false}
  />
)
const tree = (child: React.ReactNode, top = 2, screenReader = false) => (
  <TuiInputProvider>
    <ThemeProvider palette={BUILTIN_THEMES.cognia}>
      <RenderPrefsProvider prefs={RENDER_DEFAULTS} screenReader={screenReader}>
        {native ? (
          <Box marginLeft={3} marginTop={top}>
            {child}
          </Box>
        ) : (
          child
        )}
      </RenderPrefsProvider>
    </ThemeProvider>
  </TuiInputProvider>
)
function Fullscreen({ children }: { children: React.ReactNode }) {
  const size = useTerminalSize()
  const scroll = useScroll()
  return (
    <TuiInputProvider>
      <ThemeProvider palette={BUILTIN_THEMES.cognia}>
        <TuiViewportFrame
          fullscreen
          {...size}
          overlayOpen={false}
          overlays={null}
          transcript={
            <ScrollView
              offset={scroll.offset}
              pinned={scroll.following}
              onMeasure={scroll.measure}
              remeasureRef={scroll.remeasureRef}
            >
              <Text>{Array.from({ length: 30 }, (_, i) => `item-${i}`).join("\n")}</Text>
            </ScrollView>
          }
          bottom={children}
        />
      </ThemeProvider>
    </TuiInputProvider>
  )
}
const instance = render(tree(editor()), {
  stdin,
  stdout,
  interactive: true,
  exitOnCtrlC: false,
  incrementalRendering: false,
})

await instance.waitUntilRenderFlush()
const frame = output
const screen = new TerminalScreen({ columns: stdout.columns, rows: stdout.rows })
const capture = async (next?: React.ReactElement) => {
  if (next) instance.rerender(next)
  await instance.waitUntilRenderFlush()
  // Match the output newline translation applied by a PTY.
  screen.write(output.replaceAll("\n", "\r\n"))
  output = ""
  const items = screen.lines().filter((line) => line.startsWith("item-"))
  return {
    cursor: screen.cursorVisible ? screen.cursor : null,
    line: screen.lines()[screen.cursor.row],
    visualCaret: screen.text().includes("█"),
    bounds: [items[0], items.at(-1)],
  }
}
const positions = []
if (native) {
  const wrapped = editor(draft)
  positions.push(await capture())
  positions.push(await capture(tree(wrapped)))
  positions.push(await capture(tree(wrapped, 4)))
  positions.push(await capture(tree(editor(draft, true))))
  positions.push(await capture(tree(wrapped, 2, true)))
  positions.push(await capture(<Fullscreen>{wrapped}</Fullscreen>))
  const moved = editor({ ...draft, buffer: { ...draft.buffer, cursorCol: 15 } })
  positions.push(await capture(<Fullscreen>{moved}</Fullscreen>))
  stdout.rows = 30
  screen.resize(stdout.columns, stdout.rows)
  stdout.emit("resize")
  positions.push(await capture())
}
instance.unmount()

process.stdout.write(
  JSON.stringify({
    positions,
    hasVisualCaret: frame.includes("█"),
    showsNativeCursor: frame.includes("\u001b[?25h"),
    // A caret drawn with SGR 7 is a caret nobody can see: reverse video paints
    // the FULL BLOCK in the background colour over the whole cell. The probe
    // reports the escapes around the glyph so the test can pin the difference
    // between "the caret is emitted" and "the caret is visible".
    invertedCaret: frame.includes("\u001b[7m█"),
    caretContext: frame.slice(Math.max(0, frame.indexOf("█") - 24), frame.indexOf("█")),
  })
)
