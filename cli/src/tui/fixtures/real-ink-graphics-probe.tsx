/**
 * Real-Ink probe verifying that inline terminal graphics (Kitty APC, iTerm2
 * OSC-1337, and tmux DCS passthrough) survive real `ink@8` rendering in BOTH:
 *   1. `<Static>` scrollback (`CellView` + `GraphicsTokenRegistry` + `FrameBuffer`)
 *   2. Fullscreen virtualized viewport (`VirtualizedTranscript` + `GraphicsOverlayController`)
 */
import { PassThrough, Writable } from "node:stream"
import React from "react"
import { Box, Static, render } from "ink"

import { RENDER_DEFAULTS } from "../../config/schema"
import { BUILTIN_THEMES } from "../theme/builtins"
import { ThemeProvider } from "../theme/context"
import { RenderPrefsProvider } from "../render/context"
import { createFrameBuffer } from "../selection/frame-buffer"
import { createGraphicsTokenRegistry, GraphicsSinkProvider } from "../render/graphics-sink"
import { CellView } from "../components/CellView"
import { VirtualizedTranscript } from "../components/VirtualizedTranscript"
import type { GraphicsProtocol } from "../format/terminal-graphics"
import type { ToolCell } from "../state/types"

// Minimal valid 120×60 PNG header (signature + IHDR) so readImageDimensions &
// isPngBuffer both succeed.
const PNG_BYTES = Buffer.alloc(33)
Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(PNG_BYTES, 0)
PNG_BYTES.writeUInt32BE(13, 8)
PNG_BYTES.write("IHDR", 12, "ascii")
PNG_BYTES.writeUInt32BE(120, 16)
PNG_BYTES.writeUInt32BE(60, 20)
const PNG_B64 = PNG_BYTES.toString("base64")

const IMAGE_CELL: ToolCell = {
  id: "tool-shot-1",
  kind: "tool",
  callKey: "screenshot:1",
  toolName: "screenshot",
  input: {},
  status: "done",
  collapsed: false,
  result: {
    content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } },
      { type: "text", text: "captured" },
    ],
  },
}

function makeStreams() {
  const chunks: string[] = []
  const base = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString("utf8"))
      cb()
    },
  }) as unknown as NodeJS.WriteStream
  base.columns = 80
  base.rows = 24
  base.isTTY = true
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream
  stdin.isTTY = true
  stdin.setRawMode = () => stdin
  stdin.ref = () => stdin
  stdin.unref = () => stdin
  return { base, stdin, chunks }
}

async function runStaticCase(
  protocol: GraphicsProtocol,
  env: Record<string, string | undefined>,
  screenReader = false
) {
  const { base, stdin, chunks } = makeStreams()
  const tokens = createGraphicsTokenRegistry()
  const frames = createFrameBuffer(base, {
    rewriteOutput: tokens.rewrite,
    sanitizeCapture: tokens.stripSentinels,
  })
  const instance = render(
    <ThemeProvider palette={BUILTIN_THEMES.cognia}>
      <RenderPrefsProvider prefs={RENDER_DEFAULTS} screenReader={screenReader}>
        <GraphicsSinkProvider frames={frames} tokenRegistry={tokens} protocol={protocol} env={env}>
          <Static items={[IMAGE_CELL]}>
            {(cell) => <CellView key={cell.id} cell={cell} columns={80} />}
          </Static>
        </GraphicsSinkProvider>
      </RenderPrefsProvider>
    </ThemeProvider>,
    {
      stdin,
      stdout: frames.stdout,
      interactive: true,
      exitOnCtrlC: false,
      incrementalRendering: false,
      isScreenReaderEnabled: screenReader,
    }
  )
  await instance.waitUntilRenderFlush()
  const wire = chunks.join("")
  const plain = frames.plain().join("\n")
  instance.unmount()
  return { wire, plain }
}

async function runFullscreenCase(
  protocol: GraphicsProtocol,
  env: Record<string, string | undefined>,
  screenReader = false
) {
  const { base, stdin, chunks } = makeStreams()
  const tokens = createGraphicsTokenRegistry()
  const frames = createFrameBuffer(base, {
    rewriteOutput: tokens.rewrite,
    sanitizeCapture: tokens.stripSentinels,
  })
  const view = (clickActive: boolean) => (
    <ThemeProvider palette={BUILTIN_THEMES.cognia}>
      <RenderPrefsProvider prefs={RENDER_DEFAULTS} screenReader={screenReader}>
        <GraphicsSinkProvider frames={frames} tokenRegistry={tokens} protocol={protocol} env={env}>
          <Box flexDirection="column" height={20} width={80}>
            <VirtualizedTranscript
              cells={[IMAGE_CELL]}
              width={80}
              top={0}
              viewportRows={20}
              verbose
              clickActive={clickActive}
            />
          </Box>
        </GraphicsSinkProvider>
      </RenderPrefsProvider>
    </ThemeProvider>
  )
  const instance = render(view(true), {
    stdin,
    stdout: frames.stdout,
    interactive: true,
    exitOnCtrlC: false,
    incrementalRendering: false,
    isScreenReaderEnabled: screenReader,
  })
  await instance.waitUntilRenderFlush()
  const afterDraw = chunks.join("")
  const plainAfterDraw = frames.plain().join("\n")

  // Opening a modal overlay (`clickActive=false`) must delete Kitty placements.
  chunks.length = 0
  instance.rerender(view(false))
  await instance.waitUntilRenderFlush()
  const afterOverlay = chunks.join("")
  instance.unmount()
  return { afterDraw, afterOverlay, plainAfterDraw }
}

const staticKitty = await runStaticCase("kitty", {})
const staticIterm2 = await runStaticCase("iterm2", {})
const staticTmux = await runStaticCase("kitty", { TMUX: "/tmp/tmux-1000/default,1,0" })
const staticScreenReader = await runStaticCase("kitty", {}, true)
const fullscreenKitty = await runFullscreenCase("kitty", {})
const fullscreenIterm2 = await runFullscreenCase("iterm2", {})
const fullscreenScreenReader = await runFullscreenCase("kitty", {}, true)

process.stdout.write(
  JSON.stringify({
    staticKitty: {
      hasApc: staticKitty.wire.includes("\x1b_Ga=T,f=100,q=2,"),
      hasPayload: staticKitty.wire.includes(PNG_B64),
      hasDims: staticKitty.wire.includes("120×60"),
      sentinelLeaked:
        staticKitty.wire.includes("cognia-gfx:") || staticKitty.plain.includes("cognia-gfx:"),
      plainHasRawEsc: staticKitty.plain.includes("\x1b_G"),
    },
    staticIterm2: {
      hasOsc1337: staticIterm2.wire.includes("\x1b]1337;File="),
      hasBounds: staticIterm2.wire.includes("preserveAspectRatio=1:"),
      hasPayload: staticIterm2.wire.includes(PNG_B64),
      sentinelLeaked: staticIterm2.wire.includes("cognia-gfx:"),
    },
    staticTmux: {
      hasDcs: staticTmux.wire.includes("\x1bPtmux;\x1b\x1b_G"),
    },
    staticScreenReader: {
      hasApc: staticScreenReader.wire.includes("\x1b_G"),
      hasPlaceholder: staticScreenReader.wire.includes("🖼 image"),
    },
    fullscreenKitty: {
      hasPositionedApc: /\x1b7\x1b\[\d+;\d+H\x1b_Ga=T,f=100,q=2,i=\d+,C=1,c=\d+,r=\d+,m=0;/.test(
        fullscreenKitty.afterDraw
      ),
      hasPayload: fullscreenKitty.afterDraw.includes(PNG_B64),
      hasDims: fullscreenKitty.plainAfterDraw.includes("120×60"),
      plainHasRawEsc: fullscreenKitty.plainAfterDraw.includes("\x1b_G"),
      deletedOnOverlay: /\x1b_Ga=d,d=i,i=\d+,q=2\x1b\\/.test(fullscreenKitty.afterOverlay),
    },
    fullscreenIterm2: {
      hasPositionedOsc1337: /\x1b7\x1b\[\d+;\d+H\x1b\]1337;File=.*preserveAspectRatio=1:/.test(
        fullscreenIterm2.afterDraw
      ),
      hasPayload: fullscreenIterm2.afterDraw.includes(PNG_B64),
    },
    fullscreenScreenReader: {
      hasApc: fullscreenScreenReader.afterDraw.includes("\x1b_G"),
    },
  })
)
