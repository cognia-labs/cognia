import fs from "node:fs"
import React from "react"
import { render, useWindowSize } from "ink"

import { TuiInputProvider } from "../input/input-router"
import {
  recordRenderDuration,
  snapshotRenderDiagnostics,
  startTerminalDiagnostics,
} from "../runtime/render-diagnostics"
import { appendHistory, loadHistory } from "../input/history-store"
import { applyMouseMode, enterAltScreen, exitAltScreen, resetMouse } from "../screen"
import { DEFAULT_RESOLVED_CONFIG, type ResolvedConfig } from "../../config/schema"
import type { CreateSession } from "../hooks/useAgentSession"
import { emptyScenarioRecord, scenarioCreateSession, type ConversationScenario } from "./scenario"
import { INK_MAX_FPS } from "../state/stream-batcher"

/** The scenario file the driver wrote, when this run is a scripted conversation. */
const SCENARIO_ENV = "COGNIA_PTY_SCENARIO"
/** Where the record of what the agent was told is written on exit. */
const RECORD_ENV = "COGNIA_PTY_RECORD"
/** Where the `/doctor` render diagnostics snapshot is written on exit. */
const DIAGNOSTICS_ENV = "COGNIA_PTY_DIAGNOSTICS"

const interactive = Boolean(
  process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== "dumb"
)

if (!interactive) {
  process.stdout.write("LAYOUT scrollback\nEVENT text-delta:hello\n")
  process.exit(0)
}

// Keep the non-TTY fallback dependency-light, but mount the real production App
// for every interactive PTY scenario, over the external-agent host the CLI
// entry installs (cli/src/cli/entry.ts).
const { installCliExternalAgentHost } = await import("../../runtime/external/host-branch")
installCliExternalAgentHost()
const { App } = await import("../components/App")

interface FixtureScenario extends ConversationScenario {
  /** Config overrides applied on top of the fixture's defaults. */
  config?: Partial<ResolvedConfig>
}

const scenarioPath = process.env[SCENARIO_ENV]
const scenario: FixtureScenario = scenarioPath
  ? (JSON.parse(fs.readFileSync(scenarioPath, "utf8")) as FixtureScenario)
  : {}

const config: ResolvedConfig = {
  ...DEFAULT_RESOLVED_CONFIG,
  cwd: process.cwd(),
  layout: "fullscreen",
  mascot: { ...DEFAULT_RESOLVED_CONFIG.mascot, enabled: false },
  ...(scenario.config ?? {}),
}

// The turn-end signal below reads the app's busy state off the terminal title.
// A scenario that switched the title off would leave every driver waiting for a
// turn end that can never be announced, so refuse it up front instead.
if (scenarioPath && config.terminalTitle === false) {
  process.stderr.write("tui-app-fixture: a scenario cannot disable terminalTitle\n")
  process.exit(2)
}

/**
 * Announce a lifecycle moment to the driver without putting it on screen.
 *
 * A plain line printed into a full-screen frame lands wherever the cursor
 * happens to be, corrupting the row it hits and wrapping the marker itself
 * across two rows. An OSC sequence rides the same channel, is dropped by any
 * terminal that does not know it, and is dropped by the screen reconstructor,
 * so the driver can read it while the screen stays exactly what the user sees.
 */
const marker = (text: string) => {
  if (scenarioPath) process.stdout.write(`\u001b]777;cognia;${text}\u0007`)
  // Without a scenario this is the legacy matrix fixture, whose harness reads
  // these markers as plain lines out of the byte stream.
  else process.stdout.write(`${text}\n`)
}

/** Where history and approvals live. The driver gives every run its own. */
const home = process.env.COGNIA_HOME ?? "/tmp/cognia-tui-fixture"

const record = emptyScenarioRecord()
const scripted = scenarioCreateSession(scenario, record)

/**
 * Turn lifecycle markers.
 *
 * A driver that only reads the screen cannot tell "my Enter was accepted" from
 * "my Enter arrived in the same read as the next keystroke and became text",
 * nor "the reply is on screen" from "the app is ready for the next message".
 * Without a signal for each, a test has to guess how long a step takes, which
 * is the class of guess this harness exists to remove. Per turn `n`, in order:
 *
 *  - `TURN-START n`     the scripted backend received the turn.
 *  - `TURN-RETURNED n`  the backend's `send` settled (resolved or threw). The
 *                       app is NOT done: it still finishes the workspace
 *                       capture and commits the turn, and until then a message
 *                       typed in is a steer for this turn, not a new turn.
 *  - `TURN-COMMITTED n` the app committed the turn and went idle: the composer
 *                       takes a new message. Read off the terminal title, which
 *                       the app rewrites from its busy state only after React
 *                       committed a render with that state (see `titleOut`).
 *  - `TURN-END n`       that idle frame has been flushed to the terminal and
 *                       every continuation queued behind the commit has run, so
 *                       the screen is stable and the next message starts a turn.
 *
 * `waitForTurnEnd` waits for `TURN-END`, which is what every "the turn is over,
 * now do the next thing" in a test means.
 */
// Counted across the whole run, not per session. A recoverable failure makes
// the app rebuild its agent session, and a per-session counter restarted at one
// there, so a driver waiting for "turn 2" waited forever on a run that had
// already taken its second turn.
let turnsTaken = 0

interface TurnProgress {
  returned: boolean
  /** The app reported itself busy at some point since this turn started. */
  sawBusy: boolean
  committed: boolean
}
const turns = new Map<number, TurnProgress>()
/** The busy state the app last wrote into the terminal title. */
let appBusy = false
/** A session close in flight. A turn the app ends by dropping its session is
 * not over until the drop has finished: the app counts the send in flight
 * until then, and treats a message typed meanwhile as a steer. */
let closing: Promise<unknown> | null = null
/** The mounted app, once `render` has returned (no turn can start before). */
const app: { mounted?: ReturnType<typeof render> } = {}

const announceEnd = async (index: number) => {
  marker(`TURN-COMMITTED ${index}`)
  for (;;) {
    // Yields a macrotask (so the promise chain behind the commit runs), flushes
    // Ink's throttled frame, and waits for stdout to take it.
    await app.mounted?.waitUntilRenderFlush()
    if (!closing) break
    await closing.catch(() => undefined)
  }
  marker(`TURN-END ${index}`)
}

const settleTurns = () => {
  if (appBusy) return
  for (const [index, turn] of turns) {
    if (turn.committed || !turn.returned || !turn.sawBusy) continue
    turn.committed = true
    void announceEnd(index)
  }
}

/** `computeTitle` (terminal-title.ts) leads with these while a turn runs or
 * waits on the user; any other title is the idle one. */
const BUSY_TITLE = /^\S+ \[(?:working|needs input)\]/u
const TITLE_SEQUENCE = /\u001b\]0;([^\u0007]*)\u0007/gu

/**
 * Where the app writes its terminal title. Production writes it to Ink's
 * stdout; this writes the same bytes there and reads the busy state back out.
 */
const titleOut = {
  isTTY: true,
  write(data: string) {
    const written = process.stdout.write(data)
    for (const [, title] of data.matchAll(TITLE_SEQUENCE)) {
      appBusy = BUSY_TITLE.test(title)
      if (appBusy) for (const turn of turns.values()) if (!turn.committed) turn.sawBusy = true
      settleTurns()
    }
    return written
  },
}

const createSession: CreateSession = (params) => {
  marker("SESSION-CREATE")
  if (params.config.agentMode) marker(`SESSION-MODE ${params.config.agentMode}`)
  const session = scripted(params)
  return {
    ...session,
    async send(prompt, options) {
      turnsTaken += 1
      const index = turnsTaken
      // Sends are chained, so a new turn starting means every earlier one was
      // committed even if no idle frame came between them.
      for (const [earlier, turn] of turns) {
        if (turn.committed) continue
        turn.returned = true
        turn.sawBusy = true
        turn.committed = true
        void announceEnd(earlier)
      }
      turns.set(index, { returned: false, sawBusy: appBusy, committed: false })
      marker(`TURN-START ${index}`)
      try {
        return await session.send(prompt, options)
      } finally {
        marker(`TURN-RETURNED ${index}`)
        turns.get(index)!.returned = true
        settleTurns()
      }
    },
    close() {
      const closed = session.close()
      const tracked: Promise<unknown> = closed.finally(() => {
        if (closing === tracked) closing = null
      })
      closing = tracked
      return closed
    },
  }
}

function GeometryProbe(): null {
  const { columns, rows } = useWindowSize()
  const first = React.useRef(true)
  React.useEffect(() => {
    marker(`${first.current ? "READY" : "RESIZE"} ${columns}x${rows}`)
    first.current = false
  }, [columns, rows])
  return null
}

const fullscreen = !config.screenReader
if (fullscreen) {
  enterAltScreen()
  applyMouseMode("scroll")
}
// Instrumented the way `renderTui` instruments the shipped CLI, so the phase
// timings a test reads back are the ones `/doctor` reports to a user.
const terminalDiagnostics = startTerminalDiagnostics(process.stdout)
const instance = render(
  <TuiInputProvider>
    <App
      config={config}
      sessionId="pty-fixture"
      createSession={createSession}
      trusted
      altScreenPreEntered={fullscreen}
      layoutCapability={{ stdoutIsTTY: true, stdinIsTTY: true, term: process.env.TERM }}
      home={home}
      titleOut={titleOut}
      // Real command history, against the driver's isolated home. A no-op here
      // meant nothing crossed a restart, so the whole class of "what survives
      // quitting" was untestable through the terminal.
      initialHistory={loadHistory(home)}
      persistHistory={(entry) => {
        try {
          appendHistory(home, entry)
        } catch {
          // A read-only home is the driver's problem to report, not a reason
          // to fail the turn.
        }
      }}
      persistDb={() => {}}
      resolveMeta={async (_provider, model) => ({
        modelId: model ?? "fixture-model",
        contextWindow: 200_000,
      })}
    />
    <GeometryProbe />
  </TuiInputProvider>,
  {
    exitOnCtrlC: false,
    stdout: terminalDiagnostics.stdout,
    // The PTY is interactive even on GitHub Actions. Ink otherwise buffers
    // every frame until unmount when CI is set, leaving the driver blind.
    interactive: true,
    incrementalRendering: false,
    maxFps: INK_MAX_FPS,
    onRender: ({ renderTime }) => recordRenderDuration(renderTime),
    isScreenReaderEnabled: config.screenReader ?? false,
  }
)
app.mounted = instance

let cleaning = false
const cleanup = () => {
  if (cleaning) return
  cleaning = true
  instance.unmount()
  resetMouse()
  exitAltScreen()
  // What the scripted agent was told. The screen cannot show a decision that
  // was sent back over the wire, and a test that only reads the screen cannot
  // tell "the user pressed Deny" from "the prompt closed".
  const recordPath = process.env[RECORD_ENV]
  if (recordPath) {
    try {
      fs.writeFileSync(recordPath, JSON.stringify(record))
    } catch {
      // The driver reports a missing record as a failure of its own.
    }
  }
  // Read before the sampler stops, so `longTasks.monitored` says what the
  // session ran with.
  const diagnosticsPath = process.env[DIAGNOSTICS_ENV]
  if (diagnosticsPath) {
    try {
      fs.writeFileSync(diagnosticsPath, JSON.stringify(snapshotRenderDiagnostics()))
    } catch {
      // A test that reads the snapshot fails on its absence.
    }
  }
  terminalDiagnostics.stop()
  marker("CLEANUP")
  process.exit(0)
}

// Match production: SIGINT is owned by Ink / the interactive shell runner.
void instance.waitUntilExit().then(cleanup, cleanup)
process.on("SIGTERM", cleanup)
// No fallback auto-exit. A fixture that quit on a timer turned "the app hung"
// into "the test passed and the process happened to be gone", and every driver
// already bounds its own run.
