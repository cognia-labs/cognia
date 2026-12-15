import React from "react"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { render } from "@testing-library/react"

import { hasSpinnerFrame } from "../Spinner"

import { TranscriptRegion } from "./TranscriptRegion"
import { ThemeProvider } from "../../theme/context"
import { RenderPrefsProvider } from "../../render/context"
import { BUILTIN_THEMES } from "../../theme/builtins"
import { terminalLayout } from "../../layout/terminal-layout"
import { resolveRenderConfig } from "../../../config/schema"
import { createInitialState } from "../../state/initial"
import { DEFAULT_RESOLVED_CONFIG } from "../../../config/schema"
import type { ResolvedConfig } from "../../../config/schema"
import type { TuiState } from "../../state/types"
import type { ScrollController } from "../../hooks/useScroll"
import type { TranscriptCursor } from "../../hooks/useTranscriptCursor"
import type { BackendIdentity } from "../../runtime/backend-identity"

const config: ResolvedConfig = { ...DEFAULT_RESOLVED_CONFIG, cwd: "/work" }

function makeState(): TuiState {
  const base = createInitialState(config, "s1", true, [])
  return {
    ...base,
    cells: [{ id: "c1", kind: "user", text: "hello world" }] as TuiState["cells"],
  }
}

it("keeps pending scrollback tasks in the bounded live list rather than inflight cards", () => {
  const state = {
    ...makeState(),
    inflight: { text: "Latest live answer", thinking: "", tools: [] },
    pendingCells: [
      {
        id: "pending-tasks",
        kind: "todo" as const,
        todos: Array.from({ length: 40 }, (_, index) => ({
          content: `Task ${index}`,
          status: "completed" as const,
        })),
      },
    ],
  }
  const { container } = render(
    <TranscriptRegion
      state={state}
      fullscreen={false}
      banner={null}
      identity={{} as BackendIdentity}
      activeModel={undefined}
      scroll={scroll()}
      scrollContentRef={{ current: null }}
      cursor={cursor()}
      mutedColor="gray"
    />
  )
  expect(container.textContent).toContain("+40 more · 40/40 done")
  expect(container.textContent).toContain("Latest live answer")
  expect(container.textContent).not.toContain("☑ Task 39")
})

const scroll = (over: Partial<ScrollController> = {}): ScrollController =>
  ({
    offset: 0,
    atBottom: true,
    hidden: { above: 0, below: 0 },
    measure: jest.fn(),
    reset: jest.fn(),
    toRow: jest.fn(),
    pageUp: jest.fn(),
    pageDown: jest.fn(),
    lineUp: jest.fn(),
    lineDown: jest.fn(),
    setBlockMetrics: jest.fn(),
    ...over,
  }) as unknown as ScrollController

const cursor = (): TranscriptCursor =>
  ({
    measuring: false,
    state: { focusedCellId: null, find: null },
  }) as unknown as TranscriptCursor

/** Built-in identity — what `backendIdentity` returns when no external agent
 * is hosting, which is the default these render cases exercise. */
const builtinIdentity: BackendIdentity = {
  provider: "anthropic",
  model: "claude-x",
  external: false,
}

const wrap = (el: React.ReactElement) =>
  render(
    <ThemeProvider palette={BUILTIN_THEMES.ansi}>
      <RenderPrefsProvider prefs={resolveRenderConfig(undefined)}>{el}</RenderPrefsProvider>
    </ThemeProvider>
  )

describe("TranscriptRegion", () => {
  it("does not repeat the welcome banner when resuming a scrollback conversation", () => {
    const { container } = wrap(
      <TranscriptRegion
        state={makeState()}
        fullscreen={false}
        banner={<>BANNER</>}
        identity={builtinIdentity}
        activeModel="claude-x"
        scroll={scroll()}
        scrollContentRef={{ current: null }}
        cursor={cursor()}
        mutedColor="gray"
      />
    )
    const text = container.textContent ?? ""
    expect(text).not.toContain("BANNER")
    expect(text).toContain("hello world")
  })

  it("hides the fullscreen welcome after the first user message and hides the scroll hint at bottom", () => {
    const { container } = wrap(
      <TranscriptRegion
        state={makeState()}
        fullscreen
        banner={<>BANNER</>}
        identity={builtinIdentity}
        activeModel="claude-x"
        scroll={scroll({ atBottom: true, hidden: { above: 20, below: 0 } })}
        scrollContentRef={{ current: null }}
        cursor={cursor()}
        mutedColor="gray"
      />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("hello world")
    // The fullscreen banner does NOT re-use the scrollback `banner` node.
    expect(text).not.toContain("BANNER")
    expect(text).not.toContain("Cognia Agent")
    expect(text).not.toContain("more line")
    // Overflow keeps one empty hint row even at the tail. Showing the hint
    // after PageUp must not shrink the viewport and change the page size.
    expect(container.lastElementChild?.textContent).toBe("")
  })

  it.each([true, false])(
    "preserves the transcript row in tiny terminals atBottom=%s",
    (atBottom) => {
      const { container } = wrap(
        <TranscriptRegion
          state={makeState()}
          fullscreen
          banner={<>BANNER</>}
          identity={builtinIdentity}
          activeModel="claude-x"
          layout={terminalLayout(20, 8)}
          scroll={scroll({ atBottom, hidden: { above: 20, below: atBottom ? 0 : 5 } })}
          scrollContentRef={{ current: null }}
          cursor={cursor()}
          mutedColor="gray"
        />
      )
      expect(container.lastElementChild?.textContent).toContain("hello world")
      expect(container.textContent).not.toContain("more line")
    }
  )

  it("shows the scrolled-up hint when not pinned to the bottom", () => {
    const { container } = wrap(
      <TranscriptRegion
        state={makeState()}
        fullscreen
        banner={<>BANNER</>}
        identity={builtinIdentity}
        activeModel="claude-x"
        scroll={scroll({ atBottom: false, hidden: { above: 2, below: 5 } })}
        scrollContentRef={{ current: null }}
        cursor={cursor()}
        mutedColor="gray"
      />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("5 more lines below")
    expect(text).toContain("End to jump to latest")
  })

  describe("external backend", () => {
    /** State whose config hosts Codex, with no context window ever reported. */
    const externalState = (): TuiState => {
      const base = makeState()
      return {
        ...base,
        cells: [],
        config: { ...base.config, agentBackend: "codex" },
        usage: { inputTokens: 1000, outputTokens: 500 },
      } as TuiState
    }

    const externalIdentity: BackendIdentity = {
      provider: "codex (codex-app-server)",
      external: true,
    }

    it("pins the external backend as the identity, not the built-in provider", () => {
      const { container } = wrap(
        <TranscriptRegion
          state={externalState()}
          fullscreen
          banner={<>BANNER</>}
          identity={externalIdentity}
          activeModel="claude-x"
          scroll={scroll({ atBottom: true })}
          scrollContentRef={{ current: null }}
          cursor={cursor()}
          mutedColor="gray"
        />
      )
      const text = container.textContent ?? ""
      expect(text).toContain("codex (codex-app-server)")
      // The built-in provider's model must never appear while Codex answers —
      // it is not what runs, and the fixed header stays on screen all session.
      expect(text).not.toContain("claude-x")
    })

    it("omits the context gauge when the external agent's window is unknown", () => {
      const { container } = wrap(
        <TranscriptRegion
          state={externalState()}
          fullscreen
          banner={<>BANNER</>}
          identity={externalIdentity}
          activeModel="claude-x"
          scroll={scroll({ atBottom: true })}
          scrollContentRef={{ current: null }}
          cursor={cursor()}
          mutedColor="gray"
        />
      )
      // A percentage here could only have come from the built-in catalog window.
      expect(container.textContent ?? "").not.toContain("% ctx")
    })
  })
})

it.each([false, true])(
  "derives approval waiting from the overlay in fullscreen=%s",
  (fullscreen) => {
    const state = makeState()
    state.inflight.tools = [
      {
        id: "t",
        kind: "tool",
        callKey: "t",
        toolName: "bash",
        input: { command: "touch approved.txt" },
        status: "running",
        collapsed: true,
      },
    ]
    state.overlay = {
      kind: "permission",
      req: { toolName: "bash" } as never,
      choices: [],
      index: 0,
    }
    const { container } = wrap(
      <TranscriptRegion
        state={state}
        fullscreen={fullscreen}
        banner={null}
        identity={builtinIdentity}
        activeModel="claude-x"
        scroll={scroll()}
        scrollContentRef={{ current: null }}
        cursor={cursor()}
        mutedColor="gray"
      />
    )
    expect(container.textContent).toContain("Waiting for approval")
    expect(hasSpinnerFrame(container.textContent ?? "")).toBe(false)
  }
)

describe("permission waiting across transcript layouts", () => {
  function waitingState(): TuiState {
    const state = makeState()
    state.turnStatus = "streaming"
    state.inflight.tools = [
      {
        id: "write",
        kind: "tool",
        callKey: "write",
        toolName: "bash",
        input: { command: "touch approved.txt" },
        status: "running",
        collapsed: true,
      },
    ]
    state.overlay = {
      kind: "permission",
      req: { toolName: "bash" } as never,
      choices: [],
      index: 0,
    }
    return state
  }

  it.each([32, 48, 140])(
    "keeps approval waiting readable at %i columns with the appropriate banner budget",
    (columns) => {
      const state = waitingState()
      const { container } = wrap(
        <TranscriptRegion
          state={state}
          fullscreen
          banner={null}
          identity={builtinIdentity}
          activeModel="claude-x"
          columns={columns}
          layout={terminalLayout(columns, 24)}
          scroll={scroll()}
          scrollContentRef={{ current: null }}
          cursor={cursor()}
          mutedColor="gray"
        />
      )
      expect(container.textContent).toContain("Waiting for approval")
      expect(container.textContent).toContain("Bash")
      expect(hasSpinnerFrame(container.textContent ?? "")).toBe(false)
      expect(container.textContent).not.toContain("Cognia Agent")
      expect(container.textContent).not.toContain("✻ Cognia ·")
    }
  )

  it("hides duplicated attached identity while preserving an approval below the viewport", () => {
    const state = waitingState()
    state.config = { ...state.config, agentBackend: "codex" }
    state.modelMeta = { modelId: "remote-model", contextWindow: 100_000, runtime: true }
    state.usage = { contextTokens: 25_000 }
    const { container } = wrap(
      <TranscriptRegion
        state={state}
        fullscreen
        banner={null}
        identity={{ provider: "codex (attached)", model: "remote-model", external: true }}
        activeModel="claude-x"
        columns={140}
        scroll={scroll({ atBottom: false, hidden: { above: 0, below: 1 }, newRowsBelow: 2 })}
        scrollContentRef={{ current: null }}
        cursor={cursor()}
        mutedColor="gray"
      />
    )
    expect(container.textContent).not.toContain("codex (attached)")
    expect(container.textContent).not.toContain("remote-model")
    expect(container.textContent).not.toContain("25% ctx")
    expect(container.textContent).not.toContain("claude-x")
    expect(container.textContent).toContain("1 more line below · 2 new")
    expect(container.textContent).toContain("Waiting for approval")
    expect(hasSpinnerFrame(container.textContent ?? "")).toBe(false)
  })

  it.each(["measuring", "fullscreen-backtrack", "scrollback-backtrack"] as const)(
    "keeps the earlier prompt visible during %s without presenting the pending command as executing",
    (mode) => {
      const state = waitingState()
      const activeCursor = cursor()
      if (mode === "measuring") {
        activeCursor.measuring = true
        activeCursor.state.focusedCellId = "c1"
      } else {
        state.backtrack = { index: 0 }
      }
      state.config = {
        ...state.config,
        render: { ...state.config.render, terminalResizeReplayMaxRows: 20 },
      }
      const { container } = wrap(
        <TranscriptRegion
          state={state}
          fullscreen={mode !== "scrollback-backtrack"}
          banner={null}
          identity={builtinIdentity}
          activeModel="claude-x"
          scroll={scroll()}
          scrollContentRef={{ current: null }}
          cursor={activeCursor}
          mutedColor="gray"
        />
      )
      expect(container.textContent).toContain("hello world")
      expect(container.textContent).toContain("Waiting for approval")
      expect(container.textContent).toContain("touch approved.txt")
      expect(hasSpinnerFrame(container.textContent ?? "")).toBe(false)
    }
  )
})

describe("welcome banner lifecycle", () => {
  const region = (state: TuiState, fullscreen: boolean) => (
    <TranscriptRegion
      state={state}
      fullscreen={fullscreen}
      banner={<>WELCOME</>}
      identity={builtinIdentity}
      activeModel="claude-x"
      scroll={scroll()}
      scrollContentRef={{ current: null }}
      cursor={cursor()}
      mutedColor="gray"
    />
  )

  it("shows welcome before user input and hides it immediately after the first send", () => {
    const empty = { ...makeState(), cells: [] }
    const { container, rerender } = render(region(empty, true))
    expect(container.textContent).toContain("Cognia Agent")
    rerender(region(makeState(), true))
    expect(container.textContent).not.toContain("Cognia Agent")
    expect(container.textContent).toContain("hello world")
  })

  it("keeps the existing Static header slot until replay, so the first user cell is not skipped", () => {
    const empty = { ...makeState(), cells: [] }
    const { container, rerender } = render(region(empty, false))
    expect(container.textContent).toContain("WELCOME")
    rerender(region(makeState(), false))
    // The native terminal has already printed this header. Keeping its slot
    // preserves Ink Static's append index; it is not a pinned live banner.
    expect(container.textContent).toContain("WELCOME")
    expect(container.textContent).toContain("hello world")
    rerender(region({ ...makeState(), renderEpoch: 1 }, false))
    expect(container.textContent).not.toContain("WELCOME")
    expect(container.textContent).toContain("hello world")
  })

  it("shows welcome again for a new empty session", () => {
    const { container, rerender } = render(region(makeState(), false))
    expect(container.textContent).not.toContain("WELCOME")
    rerender(region({ ...makeState(), sessionId: "s2", cells: [] }, false))
    expect(container.textContent).toContain("WELCOME")
  })
})

// Both real Ink checks use the same bundle, with isolated render processes.
let probeDir: string | undefined
afterAll(() => {
  if (probeDir) rmSync(probeDir, { recursive: true, force: true })
})

function runRegionProbe(script: string, env: NodeJS.ProcessEnv = process.env) {
  if (!probeDir) {
    probeDir = mkdtempSync(join(process.cwd(), "cli/node_modules/.transcript-region-"))
    const exports = `
      export {TranscriptRegion} from './cli/src/tui/components/app/TranscriptRegion';
      export {Transcript} from './cli/src/tui/components/Transcript';
      export {useTranscriptCursor} from './cli/src/tui/hooks/useTranscriptCursor';
      export {VirtualizedTranscript} from './cli/src/tui/components/VirtualizedTranscript';
      export {buildVirtualBlockIndex} from './cli/src/tui/state/virtual-block-index';
      export {createInitialState} from './cli/src/tui/state/initial';
      export {DEFAULT_RESOLVED_CONFIG} from './cli/src/config/schema';
      export {useScroll} from './cli/src/tui/hooks/useScroll';
      export {TerminalScreen} from './cli/src/tui/pty/terminal-screen';
    `
    execFileSync(process.execPath, ["--input-type=module"], {
      input: `import {bundleInkProbe} from './scripts/build/bundle-tui-fixture.mjs';
        await bundleInkProbe(${JSON.stringify(join(probeDir, "region.mjs"))}, ${JSON.stringify(exports)});`,
      timeout: 30000,
    })
  }
  return execFileSync(process.execPath, ["--input-type=module"], {
    input: `
      import React from 'react';
      import {render,renderToString} from 'ink';
      import {PassThrough} from 'node:stream';
      import assert from 'node:assert/strict';
      const {TranscriptRegion,Transcript,VirtualizedTranscript,buildVirtualBlockIndex,useTranscriptCursor,createInitialState,DEFAULT_RESOLVED_CONFIG,useScroll,TerminalScreen}
        =await import(${JSON.stringify(join(probeDir, "region.mjs"))});
      ${script}
    `,
    encoding: "utf8",
    timeout: 20000,
    env,
  })
}

// One transcript with three hits, walked at two widths: the scroll target find
// derives from the virtualized block model must land on the rows the renderer
// actually prints.
const REAL_ROWS_CELLS = `
  const cells=[
    {id:'first',kind:'user',text:'question'},
    {id:'answer',kind:'assistant',raw:[
      'match match', '# Heading', '~~~ts', 'const x = 1', '~~~',
      '> '+ '宽文本 **bold** '.repeat(14)+'MATCH',
      'x'.repeat(125)+'MATCH'
    ].join('\\n')},
  ];
  const state={...createInitialState({...DEFAULT_RESOLVED_CONFIG,cwd:'/work'},'s1',true,[]),cells};
  const stdout=Object.assign(new PassThrough(),{columns:48,rows:80,isTTY:false});
  const stdin=Object.assign(new PassThrough(),{isTTY:true,setRawMode(){},ref(){},unref(){}});
`
const REAL_ROWS_WALK = (expectedRows: string) => `
  const app=render(React.createElement(View,{columns:48}),{stdout,stdin,stderr:new PassThrough(),patchConsole:false,exitOnCtrlC:false});
  const flush=async()=>{for(let i=0;i<3;i++){await app.waitUntilRenderFlush();await new Promise(resolve=>setImmediate(resolve))}};
  try {
    await flush();cursor.open();cursor.setQuery('match');await flush();
    assert.equal(cursor.matchCount,3);
    for(const columns of [48,29]) {
      stdout.columns=columns;stdout.emit('resize');app.rerender(React.createElement(View,{columns}));await flush();
      for(let step=0;step<3;step++) {
        const rows=${expectedRows}.split('\\n');
        // Where each visible match starts: on its row, or at the end of a row
        // whose next row (behind its gutter) carries the rest of the word.
        const expected=rows.flatMap((line,index)=>{
          if(/match/i.test(line)) return [index];
          const next=(rows[index+1]??'').replace(/^[\\s│]+/,'').toLowerCase();
          const lower=line.toLowerCase();
          return [1,2,3,4].some(n=>lower.endsWith('match'.slice(0,n))&&next.startsWith('match'.slice(n)))?[index]:[];
        });
        assert.equal(expected.length,3,rows.join('\\n'));
        const row=expected[cursor.matchIndex];
        assert.equal(cursor.targetRow,row,'width '+columns+', hit '+cursor.matchIndex+' at '+cursor.targetRow+' expected '+row+'\\n'+rows.join('\\n'));
        if(step<2){cursor.next();await flush()}
      }
    }
  } finally { app.unmount();await app.waitUntilExit();app.cleanup() }
  console.log('physical rows passed');
`

it("tracks the same rows from the virtualized block model without measuring cells", () => {
  const output = runRegionProbe(`${REAL_ROWS_CELLS}
      let cursor;
      function View({columns}){
        const [layout,setLayout]=React.useState(null);
        const setBlockMetrics=React.useCallback(blocks=>setLayout(buildVirtualBlockIndex(blocks)),[]);
        const scroll={offset:0,hidden:{above:0,below:0},viewportRows:200,measure:()=>{},setBlockMetrics};
        cursor=useTranscriptCursor(cells,false,undefined,layout);
        return React.createElement(TranscriptRegion,{fullscreen:true,state,columns,scroll,
          scrollContentRef:{current:null},mutedColor:'gray',cursor});
      }
      ${REAL_ROWS_WALK(
        "renderToString(React.createElement(VirtualizedTranscript,{cells,width:columns,top:0,viewportRows:200,verbose:false,addressable:true,focusedCellId:'answer',revealCellId:'answer'}),{columns})"
      )}`)
  expect(output).toContain("physical rows passed")
}, 35000)

it("does not skip or duplicate user cells when the real Ink Static welcome ends", () => {
  const output = runRegionProbe(`
      const stdout=new PassThrough(); stdout.columns=80; stdout.rows=24; stdout.isTTY=false;
      const stdin=new PassThrough(); stdin.isTTY=false; const stderr=new PassThrough();
      let captured=''; stdout.on('data',chunk=>captured+=chunk.toString());
      const base=createInitialState({...DEFAULT_RESOLVED_CONFIG,cwd:'/work'},'s1',true,[]);
      const props={fullscreen:false,banner:React.createElement('ink-text',null,'WELCOME_FIRST'),identity:{provider:'anthropic',model:'test',external:false},activeModel:'test',scroll:{offset:0,atBottom:true,hidden:{above:0,below:0},measure:()=>{}},scrollContentRef:{current:null},cursor:{measuring:false,state:{focusedCellId:null}},mutedColor:'gray'};
      const view=state=>React.createElement(TranscriptRegion,{...props,state});
      const app=render(view(base),{stdout,stdin,stderr,exitOnCtrlC:false,patchConsole:false});
      const pause=()=>new Promise(resolve=>setTimeout(resolve,50)); await pause();
      const first={id:'first',kind:'user',text:'FIRST_USER'};
      app.rerender(view({...base,cells:[first]})); await pause();
      const second={id:'second',kind:'user',text:'SECOND_USER'};
      app.rerender(view({...base,cells:[first,second]})); await pause();
      assert.equal(captured.split('WELCOME_FIRST').length-1,1,captured);
      assert.equal(captured.split('FIRST_USER').length-1,1,captured);
      assert.equal(captured.split('SECOND_USER').length-1,1,captured);
      captured=''; app.rerender(view({...base,cells:[first,second],renderEpoch:1})); await pause();
      assert.ok(!captured.includes('WELCOME_FIRST'),captured);
      assert.ok(captured.includes('FIRST_USER') && captured.includes('SECOND_USER'),captured);
      app.unmount(); stdout.end(); stdin.end(); stderr.end(); console.log('Static lifecycle passed');
    `)
  expect(output).toContain("Static lifecycle passed")
}, 35000)

it("updates welcome identity before the first user while retaining the last header slot afterwards", () => {
  const empty = { ...makeState(), cells: [] }
  const view = (state: TuiState, name: string) => (
    <TranscriptRegion
      state={state}
      fullscreen={false}
      banner={<>{name}</>}
      identity={builtinIdentity}
      activeModel="claude-x"
      scroll={scroll()}
      scrollContentRef={{ current: null }}
      cursor={cursor()}
      mutedColor="gray"
    />
  )
  const { container, rerender } = render(view(empty, "router-old"))
  expect(container.textContent).toContain("router-old")
  rerender(view(empty, "router-new"))
  expect(container.textContent).toContain("router-new")
  expect(container.textContent).not.toContain("router-old")
  rerender(view(makeState(), "not-a-new-welcome"))
  expect(container.textContent).toContain("router-new")
  expect(container.textContent).toContain("hello world")
  expect(container.textContent).not.toContain("not-a-new-welcome")
})

describe("content revision for the scroll controller (T29)", () => {
  const tool = {
    id: "tool",
    kind: "tool" as const,
    callKey: "tool",
    toolName: "Bash",
    input: { command: "ls" },
    status: "done" as const,
    collapsed: true,
    result: "one\ntwo\nthree",
  }
  const user = { id: "user", kind: "user" as const, text: "hello world" }
  const view = (state: TuiState, setBlockMetrics: jest.Mock, columns = 80) => (
    <ThemeProvider palette={BUILTIN_THEMES.ansi}>
      <RenderPrefsProvider prefs={resolveRenderConfig(undefined)}>
        <TranscriptRegion
          state={state}
          fullscreen
          banner={null}
          identity={builtinIdentity}
          activeModel="claude-x"
          columns={columns}
          scroll={scroll({ setBlockMetrics })}
          scrollContentRef={{ current: null }}
          cursor={cursor()}
          mutedColor="gray"
        />
      </RenderPrefsProvider>
    </ThemeProvider>
  )

  it("changes only when the transcript says something new", () => {
    const setBlockMetrics = jest.fn()
    const lastRevision = () => setBlockMetrics.mock.calls.at(-1)?.[1]
    const base: TuiState = { ...makeState(), cells: [user, tool] as TuiState["cells"] }
    const { rerender } = render(view(base, setBlockMetrics))
    const initial = lastRevision()
    expect(typeof initial).toBe("number")

    // Expand, verbose and a resize redraw the same content.
    const expanded = { ...base, cells: [user, { ...tool, collapsed: false }] as TuiState["cells"] }
    rerender(view(expanded, setBlockMetrics))
    rerender(view({ ...expanded, verbose: true }, setBlockMetrics))
    rerender(view({ ...expanded, verbose: true }, setBlockMetrics, 40))
    expect(setBlockMetrics.mock.calls.length).toBeGreaterThan(1)
    expect(new Set(setBlockMetrics.mock.calls.map((call) => call[1]))).toEqual(new Set([initial]))

    // A new cell and a cell whose text grew are new content.
    const reply = { id: "reply", kind: "assistant" as const, raw: "first" }
    const appended = { ...expanded, cells: [...expanded.cells, reply] as TuiState["cells"] }
    rerender(view(appended, setBlockMetrics))
    expect(lastRevision()).toBe(initial + 1)
    rerender(
      view(
        { ...appended, cells: [...expanded.cells, { ...reply, raw: "first\nsecond" }] },
        setBlockMetrics
      )
    )
    expect(lastRevision()).toBe(initial + 2)
  })
})

// The audit scenario on the real pipeline: real Ink layout, real ScrollView,
// virtualized transcript and Inflight, driven by the real scroll controller.
const REAL_SCROLL_SETUP = `
  const {Writable}=await import('node:stream');
  const {Box}=await import('ink');
  let output='';
  const stdout=new Writable({write(chunk,_encoding,done){output+=chunk.toString();done()}});
  Object.assign(stdout,{columns:60,rows:14,isTTY:true});
  const stdin=Object.assign(new PassThrough(),{isTTY:true,setRawMode(){return this},ref(){return this},unref(){return this}});
  const base=createInitialState({...DEFAULT_RESOLVED_CONFIG,cwd:'/work'},'s1',true,[]);
  const paragraphs=(prefix,count,filler='')=>Array.from({length:count},(_,i)=>prefix+String(i).padStart(3,'0')+filler).join('\\n\\n');
  const ctl={root:{current:null}};
  function View({state,columns}){
    const scroll=useScroll(); ctl.scroll=scroll;
    const cursor=useTranscriptCursor(state.cells,false,undefined,scroll.blockIndex);
    return React.createElement(Box,{ref:ctl.root,height:stdout.rows,flexDirection:'column'},
      React.createElement(TranscriptRegion,{fullscreen:true,state,columns,scroll,scrollContentRef:{current:null},
        mutedColor:'gray',cursor,identity:{provider:'anthropic',model:'m',external:false},activeModel:'m'}));
  }
  const view=(state,columns=stdout.columns)=>React.createElement(View,{state,columns});
  const settle=async()=>{for(let i=0;i<6;i++){await app.waitUntilRenderFlush();await new Promise(r=>setTimeout(r,10))}};
  const screen=()=>{const s=new TerminalScreen({columns:stdout.columns,rows:stdout.rows});s.write(output.replaceAll('\\n','\\r\\n'));return s.lines()};
  const firstMarker=()=>screen().map(line=>line.match(/[CL]\\d{3}/)?.[0]).find(Boolean);
  // Streamed-reply markers (R0000…) on screen, top to bottom.
  const replyMarkers=()=>screen().flatMap(line=>line.match(/R\\d{4}/g)??[]);
  // Text nodes Ink lays out and draws: what a frame costs.
  const mountedTexts=(node=ctl.root.current)=>node.nodeName==='ink-text'?1:(node.childNodes??[]).reduce((n,child)=>n+mountedTexts(child),0);
  const items=(from,to,every=0)=>Array.from({length:to-from},(_,k)=>{const i=from+k;const item='- R'+String(i).padStart(4,'0')+' item';return every&&i%every===every-1?item+'\\n\\nR'+String(i).padStart(4,'0')+' para\\n## Heading '+i+'\\n':item}).join('\\n');
  let app;
`

it("keeps the line being read when in-flight lines commit (T28, real Ink)", () => {
  const output = runRegionProbe(`${REAL_SCROLL_SETUP}
    const cells=[{id:'q',kind:'user',text:'question'},{id:'a',kind:'assistant',raw:paragraphs('C',110)}];
    const live=paragraphs('L',50);
    const streaming={...base,cells,inflight:{text:live,thinking:'',tools:[]}};
    const committed={...base,cells:[...cells,{id:'reply',kind:'assistant',raw:live}],inflight:{text:'',thinking:'',tools:[]}};
    app=render(view(streaming),{stdout,stdin,stderr:new PassThrough(),interactive:true,patchConsole:false,exitOnCtrlC:false,incrementalRendering:false});
    try {
      await settle();
      ctl.scroll.toBottom(); await settle();
      ctl.scroll.pageUp(); await settle();
      const before=firstMarker();
      assert.match(before??'',/^L/,screen().join('\\n'));
      app.rerender(view(committed)); await settle();
      assert.equal(firstMarker(),before,screen().join('\\n'));
      assert.equal(ctl.scroll.newRowsBelow,0);
      assert.equal(ctl.scroll.atBottom,false);
    } finally { app.unmount();await app.waitUntilExit();app.cleanup() }
    console.log('reading position kept');
  `)
  expect(output).toContain("reading position kept")
}, 35000)

it("counts no new rows when only the terminal width changes (T29, real Ink)", () => {
  const output = runRegionProbe(`${REAL_SCROLL_SETUP}
    const filler=' '+'wrapping words '.repeat(5);
    const state={...base,cells:[{id:'q',kind:'user',text:'question'},{id:'a',kind:'assistant',raw:paragraphs('C',60,filler)}]};
    app=render(view(state),{stdout,stdin,stderr:new PassThrough(),interactive:true,patchConsole:false,exitOnCtrlC:false,incrementalRendering:false});
    try {
      await settle();
      ctl.scroll.pageUp(); ctl.scroll.pageUp(); await settle();
      const rows=ctl.scroll.blockIndex.totalRows;
      for(let round=0;round<3;round++) {
        for(const columns of [36,60]) {
          stdout.columns=columns; stdout.emit('resize'); app.rerender(view(state,columns)); await settle();
        }
      }
      stdout.columns=36; stdout.emit('resize'); app.rerender(view(state,36)); await settle();
      assert.ok(ctl.scroll.blockIndex.totalRows>rows,'narrowing must reflow the transcript');
      assert.equal(ctl.scroll.atBottom,false);
      assert.equal(ctl.scroll.newRowsBelow,0);
    } finally { app.unmount();await app.waitUntilExit();app.cleanup() }
    console.log('resize counted nothing');
  `)
  expect(output).toContain("resize counted nothing")
}, 35000)

// B01: the in-flight reply is virtualized with the history, on the real
// pipeline — real Ink layout, ScrollView, the live slot and useScroll.
const REAL_INK_OPTIONS =
  "{stdout,stdin,stderr:new PassThrough(),interactive:true,patchConsole:false,exitOnCtrlC:false,incrementalRendering:false}"

it("mounts only the visible rows of a long in-flight reply and follows its tail (B01, real Ink)", () => {
  const output = runRegionProbe(`${REAL_SCROLL_SETUP}
    const cells=[{id:'q',kind:'user',text:'question'}];
    const streaming=text=>({...base,cells,inflight:{text,thinking:'',tools:[]}});
    app=render(view(streaming(items(0,2000))),${REAL_INK_OPTIONS});
    try {
      await settle();
      assert.equal(replyMarkers().at(-1),'R1999',screen().join('\\n'));
      // A viewport of about a dozen rows and two viewports of overscan on each
      // side: a window, not the two thousand rows behind it.
      const mounted=mountedTexts();
      assert.ok(mounted<200,'mounted text nodes: '+mounted);
      app.rerender(view(streaming(items(0,2005)))); await settle();
      assert.equal(replyMarkers().at(-1),'R2004',screen().join('\\n'));
      assert.equal(ctl.scroll.atBottom,true);
      assert.equal(ctl.scroll.newRowsBelow,0);
    } finally { app.unmount();await app.waitUntilExit();app.cleanup() }
    console.log('live window followed the tail');
  `)
  expect(output).toContain("live window followed the tail")
}, 35000)

it("draws streamed rows in the commit that adds them while following the tail (real Ink)", () => {
  const output = runRegionProbe(`${REAL_SCROLL_SETUP}
    const cells=[{id:'q',kind:'user',text:'question'}];
    const streaming=text=>({...base,cells,inflight:{text,thinking:'',tools:[]}});
    // View sets ctl.scroll on every render it makes, its own state updates too.
    let renders=0, current;
    Object.defineProperty(ctl,'scroll',{get(){return current},set(value){renders++;current=value}});
    const counted=(state)=>view(state);
    // Ink frames: a commit made only to re-measure costs a whole frame too.
    let frames=0;
    app=render(counted(streaming(items(0,300))),{...${REAL_INK_OPTIONS},onRender(){frames++}});
    try {
      await settle();
      assert.equal(replyMarkers().at(-1),'R0299',screen().join('\\n'));
      // Small deltas, many in a row: each frame shows its own tail, and none
      // waits for a measurement to move the view (one render per delta, not
      // two), until the uncommitted growth nears a viewport.
      let end=300, commits=0;
      for (let step=0;step<12;step++) {
        end+=2;
        const before=renders, framesBefore=frames;
        app.rerender(counted(streaming(items(0,end))));
        await app.waitUntilRenderFlush();
        assert.equal(replyMarkers().at(-1),'R'+String(end-1).padStart(4,'0'),'step '+step+'\\n'+screen().join('\\n'));
        await settle();
        const extra=renders-before-1;
        assert.ok(extra===0||extra===1,'step '+step+' renders '+(renders-before));
        // One frame per delta, two when the size catches up.
        assert.equal(frames-framesBefore,1+extra,'step '+step+' frames '+(frames-framesBefore));
        commits+=extra;
        assert.equal(replyMarkers().at(-1),'R'+String(end-1).padStart(4,'0'),'step '+step+'\\n'+screen().join('\\n'));
        assert.equal(ctl.scroll.atBottom,true);
      }
      // 24 rows over a viewport of about a dozen: the size caught up twice at
      // most, where it used to catch up after every delta.
      assert.ok(commits>=1&&commits<=2,'measurement commits '+commits);
      // A jump of a viewport or more commits with the frame, and still shows
      // the tail.
      app.rerender(counted(streaming(items(0,end+40)))); await settle();
      assert.equal(replyMarkers().at(-1),'R'+String(end+39).padStart(4,'0'),screen().join('\\n'));
      // Leaving the tail starts from the newest geometry: one page up shows
      // rows just above the tail, not a stale offset's.
      ctl.scroll.pageUp(); await settle();
      const shown=replyMarkers().map(m=>Number(m.slice(1)));
      assert.ok(shown.length>0&&shown.at(-1)<end+39&&shown.at(-1)>end+39-30,screen().join('\\n'));
      assert.equal(ctl.scroll.atBottom,false);
    } finally { app.unmount();await app.waitUntilExit();app.cleanup() }
    console.log('pinned tail drawn in one commit');
  `)
  expect(output).toContain("pinned tail drawn in one commit")
}, 35000)

it("windows a reply streaming into a queued cell below settled ones (real Ink)", () => {
  const output = runRegionProbe(`${REAL_SCROLL_SETUP}
    const cells=[{id:'q',kind:'user',text:'question'}];
    const settledNote={id:'note',kind:'assistant',raw:Array.from({length:40},(_,i)=>'S'+String(i).padStart(3,'0')).join('\\n\\n')};
    const todo={id:'todo',kind:'todo',todos:Array.from({length:8},(_,i)=>({content:'Task '+i,status:'completed'}))};
    const queued=text=>({...base,cells,inflight:{text:'',thinking:'',tools:[]},pendingCells:[settledNote,todo,{id:'late',kind:'assistant',raw:text}]});
    app=render(view(queued(items(0,600))),${REAL_INK_OPTIONS});
    try {
      await settle();
      assert.equal(replyMarkers().at(-1),'R0599',screen().join('\\n'));
      // Page up through the reply: every screen shows consecutive rows, so
      // the window starts where the settled cells above it end.
      for (let page=0;page<3;page++) {
        ctl.scroll.pageUp(); await settle();
        const shown=replyMarkers().map(m=>Number(m.slice(1)));
        assert.ok(shown.length>3,'page '+page+'\\n'+screen().join('\\n'));
        shown.forEach((n,i)=>i===0||assert.equal(n,shown[i-1]+1,'page '+page+'\\n'+screen().join('\\n')));
      }
      ctl.scroll.toBottom(); await settle();
      app.rerender(view(queued(items(0,603)))); await settle();
      assert.equal(replyMarkers().at(-1),'R0602',screen().join('\\n'));
    } finally { app.unmount();await app.waitUntilExit();app.cleanup() }
    console.log('queued reply windowed');
  `)
  expect(output).toContain("queued reply windowed")
}, 35000)

it("keeps a scrolled-up reader put while the reply streams and counts its new rows (B01, real Ink)", () => {
  const output = runRegionProbe(`${REAL_SCROLL_SETUP}
    const cells=[{id:'q',kind:'user',text:'question'}];
    const streaming=text=>({...base,cells,inflight:{text,thinking:'',tools:[]}});
    app=render(view(streaming(items(0,300))),${REAL_INK_OPTIONS});
    try {
      await settle();
      ctl.scroll.pageUp(); await settle();
      ctl.scroll.pageUp(); await settle();
      const before=replyMarkers();
      assert.ok(before.length>0&&before.at(-1)!=='R0299',screen().join('\\n'));
      // Seven one-row items stream in below the reader.
      app.rerender(view(streaming(items(0,307)))); await settle();
      assert.deepEqual(replyMarkers(),before,screen().join('\\n'));
      assert.equal(ctl.scroll.atBottom,false);
      assert.equal(ctl.scroll.newRowsBelow,7);
      assert.ok(screen().some(line=>line.includes('· 7 new')),screen().join('\\n'));
      // End resumes following the tail.
      ctl.scroll.toBottom(); await settle();
      assert.equal(replyMarkers().at(-1),'R0306',screen().join('\\n'));
      assert.equal(ctl.scroll.newRowsBelow,0);
    } finally { app.unmount();await app.waitUntilExit();app.cleanup() }
    console.log('reader kept, new rows counted');
  `)
  expect(output).toContain("reader kept, new rows counted")
}, 35000)

it("commits the reply without moving the view (B01, real Ink)", () => {
  const output = runRegionProbe(`${REAL_SCROLL_SETUP}
    const cells=[{id:'q',kind:'user',text:'question'}];
    // Headings straight after a paragraph: the Markdown card gave them a row
    // of air the committed block never had, so a commit used to pull the view.
    const reply=items(0,120,6)+'\\n'+items(120,124);
    const streaming={...base,cells,inflight:{text:reply,thinking:'',tools:[]}};
    const committed={...base,cells:[...cells,{id:'reply',kind:'assistant',raw:reply}],inflight:{text:'',thinking:'',tools:[]}};
    for (const scrolled of [false,true]) {
      output='';
      app=render(view(streaming),${REAL_INK_OPTIONS});
      try {
        await settle();
        if (scrolled) { ctl.scroll.pageUp(); await settle(); ctl.scroll.pageUp(); await settle() }
        const before=screen();
        assert.ok(replyMarkers().length>0,before.join('\\n'));
        app.rerender(view(committed)); await settle();
        assert.deepEqual(screen(),before,'scrolled='+scrolled+'\\n'+before.join('\\n')+'\\n---\\n'+screen().join('\\n'));
        assert.equal(ctl.scroll.atBottom,!scrolled);
        assert.equal(ctl.scroll.newRowsBelow,0);
      } finally { app.unmount();await app.waitUntilExit();app.cleanup() }
    }
    console.log('commit moved nothing');
  `)
  expect(output).toContain("commit moved nothing")
}, 35000)
