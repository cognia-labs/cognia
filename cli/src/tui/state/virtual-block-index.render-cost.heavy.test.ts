/** @jest-environment node */
/**
 * Render cost through real Ink, in a bundled child process: the frame paths
 * that used to grow with history. The index budget in
 * `virtual-block-index.benchmark.test.ts` runs on precomputed heights and
 * cannot see any of them.
 *
 * Every check compares costs measured in the same process, so it holds on a
 * slow machine and fails when the cost starts growing with history again:
 *
 * - appending to a streamed answer costs less than re-rendering the whole
 *   answer (the old path) — the final blocks are neither lexed nor re-rendered;
 * - a width change costs about the same for 2,000 cells as for 100 — only the
 *   window around the reading position is laid out before the frame;
 * - in the fullscreen viewport, an append to the in-flight reply costs about
 *   the same at 2,000 lines as at 100 — only its rows near the viewport are
 *   mounted, so Ink lays out and draws a window, not the reply (B01).
 */
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"

interface RenderCost {
  append: { lines: number; streamed: number; whole: number }[]
  resize: { cells: number; median: number }[]
  inflight: { lines: number; median: number }[]
}

const PROBE = `
  import React from 'react'
  import {render, Box} from 'ink'
  import {Writable, PassThrough} from 'node:stream'
  import {performance} from 'node:perf_hooks'
  import {Markdown} from './cli/src/tui/components/Markdown'
  import {VirtualizedTranscript} from './cli/src/tui/components/VirtualizedTranscript'
  import {TuiInputProvider} from './cli/src/tui/input/input-router'
  import {TranscriptRegion} from './cli/src/tui/components/app/TranscriptRegion'
  import {useScroll} from './cli/src/tui/hooks/useScroll'
  import {useTranscriptCursor} from './cli/src/tui/hooks/useTranscriptCursor'
  import {createInitialState} from './cli/src/tui/state/initial'
  import {DEFAULT_RESOLVED_CONFIG} from './cli/src/config/schema'
  const stdout = Object.assign(new Writable({write(_c, _e, done) { done() }}), {columns: 120, rows: 30, isTTY: true})
  const stdin = Object.assign(new PassThrough(), {isTTY: true, setRawMode() { return this }, ref() { return this }, unref() { return this }})
  const options = {stdout, stdin, interactive: true, exitOnCtrlC: false, incrementalRendering: true, patchConsole: false}
  const median = (samples) => [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)]

  // One character per update, driven by state inside the tree as the live
  // reveal does (a root rerender would re-render every Ink node regardless).
  async function append(lines, streaming) {
    const raw = Array.from({length: lines}, (_, i) => '- Output ' + i + ' **snippet** of text: foo bar.').join('\\n')
    let setTail
    let painted = () => {}
    function Frame() {
      const [tail, set] = React.useState('')
      setTail = set
      React.useEffect(() => { painted() }, [tail])
      return <Box height={25} flexDirection="column" overflow="hidden"><Markdown raw={raw + tail} columns={110} streaming={streaming} /></Box>
    }
    const app = render(<Frame />, options)
    await app.waitUntilRenderFlush()
    const samples = []
    for (let i = 1; i <= 25; i++) {
      const done = new Promise((resolve) => { painted = resolve })
      const started = performance.now()
      setTail('x'.repeat(i))
      await done
      await app.waitUntilRenderFlush()
      samples.push(performance.now() - started)
    }
    app.unmount()
    return median(samples)
  }

  async function resize(count) {
    const cells = Array.from({length: count}, (_, i) => i % 2
      ? {kind: 'assistant', id: 'a' + i, raw: '### Run ' + i + '\\n\\n' + 'Compare **alpha** with beta and inspect the log. 中文示例。 '.repeat(6) + '\\n\\n- result: ok'}
      : {kind: 'user', id: 'u' + i, text: 'Check results from job ' + i})
    let app
    const samples = []
    for (const [index, width] of [110, 110, 78, 110, 78, 110, 78, 110, 78, 110, 78].entries()) {
      let metrics = () => {}
      const done = new Promise((resolve) => { metrics = resolve })
      const started = performance.now()
      const tree = <TuiInputProvider><Box flexDirection="column" height={25} overflow="hidden"><VirtualizedTranscript cells={cells.slice()} top={0} viewportRows={25} width={width} verbose={false} onMetrics={() => metrics()} /></Box></TuiInputProvider>
      if (!app) app = render(tree, options)
      else app.rerender(tree)
      await done
      await app.waitUntilRenderFlush()
      if (index >= 2) samples.push(performance.now() - started)
    }
    app.unmount()
    return median(samples)
  }

  // The live turn in the fullscreen layout: the real region, ScrollView and
  // scroll controller, following the tail of a reply that grows one character
  // per update below a short history. A sample lasts until Ink stops drawing,
  // so the measure → offset frames that follow an append are counted too.
  const base = createInitialState({...DEFAULT_RESOLVED_CONFIG, cwd: '/work'}, 's1', true, [])
  const history = Array.from({length: 40}, (_, i) => i % 2
    ? {kind: 'assistant', id: 'a' + i, raw: 'Answer ' + i + ' with **bold** text and more words to wrap.'}
    : {kind: 'user', id: 'u' + i, text: 'Question ' + i})
  async function inflight(lines) {
    const raw = Array.from({length: lines}, (_, i) => '- Output ' + i + ' **snippet** of text: foo bar.').join('\\n')
    let setTail
    let frames = 0
    function Frame() {
      const [tail, set] = React.useState('')
      setTail = set
      const scroll = useScroll()
      const cursor = useTranscriptCursor(history, false, undefined, scroll.blockIndex)
      const state = {...base, cells: history, inflight: {text: raw + tail, thinking: '', tools: []}}
      return <Box height={30} flexDirection="column"><TranscriptRegion fullscreen state={state} columns={120} scroll={scroll} scrollContentRef={{current: null}} cursor={cursor} mutedColor="gray" identity={{provider: 'anthropic', model: 'm', external: false}} activeModel="m" /></Box>
    }
    const app = render(<Frame />, {...options, onRender: () => { frames++ }})
    const settle = async () => {
      for (let i = 0; i < 12; i++) {
        const before = frames
        await app.waitUntilRenderFlush()
        await new Promise((resolve) => setTimeout(resolve, 0))
        if (i > 0 && frames === before) break
      }
    }
    await settle()
    const samples = []
    for (let i = 1; i <= 25; i++) {
      const started = performance.now()
      setTail('x'.repeat(i))
      await settle()
      samples.push(performance.now() - started)
    }
    app.unmount()
    return median(samples)
  }

  const result = {append: [], resize: [], inflight: []}
  for (const lines of [1000]) {
    // Warm both paths once so neither pays for module and JIT warm-up.
    await append(50, true)
    await append(50, false)
    result.append.push({lines, streamed: await append(lines, true), whole: await append(lines, false)})
  }
  await resize(50)
  for (const cells of [100, 2000]) result.resize.push({cells, median: await resize(cells)})
  await inflight(50)
  for (const lines of [100, 500, 1000, 2000]) result.inflight.push({lines, median: await inflight(lines)})
  console.log('RENDER_COST ' + JSON.stringify(result))
  process.exit(0)
`

function measure(): RenderCost {
  const dir = mkdtempSync(join(process.cwd(), "cli/node_modules/.real-ink-render-cost-"))
  try {
    const outfile = join(dir, "render-cost.mjs")
    execFileSync(process.execPath, ["--input-type=module"], {
      input: `import {bundleInkProbe} from './scripts/build/bundle-tui-fixture.mjs';
        await bundleInkProbe(${JSON.stringify(outfile)}, ${JSON.stringify(PROBE)});`,
      timeout: 60_000,
    })
    const output = execFileSync(process.execPath, [outfile], {
      cwd: join(process.cwd(), "cli"),
      env: { ...process.env, CI: "", NODE_ENV: "production", TERM: "xterm-256color" },
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    const line = output.split("\n").find((entry) => entry.startsWith("RENDER_COST "))
    if (!line) throw new Error(`render-cost probe printed no result:\n${output}`)
    return JSON.parse(line.slice("RENDER_COST ".length)) as RenderCost
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

it("keeps a streamed append cheaper than a whole re-render and resizes and in-flight appends flat", () => {
  const cost = measure()
  // The measurements themselves, for the log of whoever runs the heavy lane.
  process.stdout.write(`render cost (median ms): ${JSON.stringify(cost)}\n`)
  for (const { streamed, whole } of cost.append) {
    // Measured about half; the old path was the whole re-render itself.
    expect(streamed).toBeLessThan(whole * 0.8)
  }
  const [small, large] = cost.resize
  // 100 vs 2,000 cells: the window is the same size, so is the frame. The old
  // path laid out every cell and cost about twenty times more at 2,000.
  expect(large.median).toBeLessThan(small.median * 3 + 4)
  // 100 vs 1,000 and 2,000 in-flight lines: measured 7.6 / 8.4 / 7.9 ms. When
  // every line was mounted it was 6.9 / 25.9 / 53 ms — linear in the reply.
  const [hundred, ...longer] = cost.inflight
  for (const { median } of longer.filter((entry) => entry.lines >= 1_000)) {
    expect(median).toBeLessThan(hundred.median * 2 + 2)
  }
}, 240_000)
