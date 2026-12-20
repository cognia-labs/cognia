import React from "react"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { render } from "@testing-library/react"
import { Text } from "ink"

import { TuiViewportFrame } from "./TuiViewportFrame"

describe("TuiViewportFrame", () => {
  it("leaves scrollback transcript, overlays and composer uncapped", () => {
    const { container } = render(
      <TuiViewportFrame
        columns={80}
        rows={12}
        fullscreen={false}
        overlayOpen
        transcript={<Text>tasks</Text>}
        overlays={<Text>approval</Text>}
        bottom={<Text>composer</Text>}
      />
    )
    expect(container.textContent).toBe("tasksapprovalcomposer")
    expect(container.firstElementChild).not.toHaveAttribute("data-overflow", "hidden")
  })
  it("clips a fullscreen overlay above the fixed bottom region", () => {
    const { container } = render(
      <TuiViewportFrame
        columns={40}
        rows={12}
        fullscreen
        overlayOpen
        transcript={<Text>transcript</Text>}
        overlays={<Text>overlay</Text>}
        bottom={<Text>bottom</Text>}
      />
    )

    expect(container.textContent).not.toContain("transcript")
    expect(container.textContent).toContain("overlay")
    expect(container.textContent).toContain("bottom")
    expect(container.querySelector('[data-testid="fullscreen-overlay-region"]')).toHaveAttribute(
      "data-flex-grow",
      "1"
    )
  })

  it("keeps transcript and overlays in scrollback mode", () => {
    const { container } = render(
      <TuiViewportFrame
        columns={80}
        rows={24}
        fullscreen={false}
        overlayOpen
        transcript={<Text>transcript</Text>}
        overlays={<Text>overlay</Text>}
        bottom={<Text>bottom</Text>}
      />
    )
    expect(container.textContent).toBe("transcriptoverlaybottom")
  })
})

/**
 * Run `script` against the real Ink renderer and Yoga layout, with the
 * production frame and settings panel bundled the way the CLI ships them. In
 * scope: `React`, `renderToString`, `Box`, `Text`, `assert`, `text(value)`,
 * `frame(overrides)` (a fullscreen TuiViewportFrame over a FOOTER row) and
 * `settings(options)` (a docked settings panel, laid out and checked).
 */
function runRealYoga(script: string): string {
  const dir = mkdtempSync(join(process.cwd(), "cli/node_modules/.overlay-dock-"))
  const outfile = join(dir, "frame.mjs")
  try {
    return execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import {bundleInkProbe} from './scripts/build/bundle-tui-fixture.mjs'; import {renderToString,Box,Text} from 'ink';
      import React from 'react'; import assert from 'node:assert/strict';
      // The CLI's own esbuild options (loaders included: a component that pulls
      // in a CSS module bundles as it ships), not a bare build (D05).
      await bundleInkProbe(${JSON.stringify(outfile)}, "export {TuiViewportFrame} from './cli/src/tui/components/app/TuiViewportFrame'; export {SettingsOverlay} from './cli/src/tui/components/overlays/SettingsOverlay'; export {ScrollView} from './cli/src/tui/components/ScrollView'; export {PermissionOverlay, DEFAULT_PERMISSION_CHOICES} from './cli/src/tui/components/overlays/PermissionOverlay';");
      const {TuiViewportFrame,SettingsOverlay,ScrollView,PermissionOverlay,DEFAULT_PERMISSION_CHOICES}=await import(${JSON.stringify(outfile)});
      const text=value=>React.createElement(Text,null,value);
      const frame=over=>React.createElement(TuiViewportFrame,{columns:40,rows:12,fullscreen:true,overlayOpen:true,transcript:text('TRANSCRIPT'),overlays:text('PANEL'),bottom:text('FOOTER'),...over});
      // Settings docked above the footer. The panel reserves TWO rows for the
      // focused row's description once it is 12+ rows tall (SettingsOverlay
      // \`descriptionRows\`), so its list window does not change between a row
      // with a one-line description and one with a two-line description. A
      // one-line description leaves the second reserved row unused: the panel is
      // then one row shorter than its region and, docked at the bottom, starts
      // one row down. Below 12 rows only one description row is reserved.
      const SHORT='Selected setting description';
      const TWO_LINE='A description long enough to wrap onto exactly two lines of the settings panel at this width, no more.';
      const settings=({columns,rows,count,index,description,modified=false})=>{
        const sections=[{id:'advanced',title:'Advanced',rows:Array.from({length:count},(_,i)=>({id:String(i),label:'Setting '+i,value:'value',description,control:{type:'readonly'},...(modified&&i===index?{modified:true}:{})}))}];
        const panel=React.createElement(SettingsOverlay,{sections,section:0,index,width:columns,viewportRows:rows-1,onMoveRow:()=>{},onSwitchSection:()=>{},onAdjust:()=>{},onToggle:()=>{},onActivate:()=>{},onClose:()=>{}});
        const output=renderToString(frame({columns,rows,overlays:panel}),{columns}).split('\\n');
        const shown=output.join('\\n');
        // Whatever the description, the panel stays inside its region: the
        // bottom border sits on the row above the footer and nothing is clipped.
        assert.equal(output.length,rows,shown);
        assert.ok(output[rows-2].startsWith('╰'),shown);
        assert.equal(output[rows-1].trim(),'FOOTER',shown);
        assert.equal(output.filter(row=>row.includes('Settings')).length,1,shown);
        const top=output.findIndex(row=>row.startsWith('╭'));
        assert.ok(top>=0,shown);
        for(const row of output.slice(0,top)) assert.equal(row.trim(),'',shown);
        for(const row of output) assert.ok(row.length<=columns,shown);
        const focused=output.filter(row=>row.includes('❯'));
        assert.equal(focused.length,1,shown);
        assert.ok(focused[0].includes('❯ Setting '+index+' '),shown);
        const listed=output.flatMap(row=>{const m=/^│ [❯ ] Setting (\\d+) /u.exec(row);return m?[Number(m[1])]:[]});
        const indicators=output.filter(row=>/^│ +[↑↓] \\d+ more/u.test(row)).length;
        return {output,shown,top,focused:focused[0],listed,indicators};
      };

      ${script}
    `,
      ],
      { encoding: "utf8", timeout: 30000 }
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

it("docks compact fullscreen panels directly above the footer in real Yoga", () => {
  const output = runRealYoga(`
      const compact=renderToString(frame({}),{columns:40}).split('\\n');
      assert.equal(compact.length,12,compact.join('\\n'));
      assert.equal(compact[10].trim(),'PANEL'); assert.equal(compact[11].trim(),'FOOTER');
      const tall=renderToString(frame({overlays:React.createElement(Box,{flexDirection:'column'},...Array.from({length:11},(_,i)=>text('ROW'+i)))}),{columns:40}).split('\\n');
      assert.equal(tall.length,12);assert.equal(tall[0].trim(),'ROW0');assert.equal(tall[10].trim(),'ROW10');assert.equal(tall[11].trim(),'FOOTER');
      const inline=renderToString(frame({overlayTakesScreen:false,transcript:React.createElement(Box,{flexGrow:1},text('TRANSCRIPT')),overlays:text('APPROVAL')}),{columns:40}).split('\\n');
      assert.ok(inline[0].includes('TRANSCRIPT'));assert.equal(inline[10].trim(),'APPROVAL');assert.equal(inline[11].trim(),'FOOTER');
      const native=renderToString(frame({fullscreen:false}),{columns:40});
      assert.equal(native,'TRANSCRIPT\\nPANEL\\nFOOTER');
      // A long list on a short panel: one description row, the panel fills its region.
      const small=settings({columns:40,rows:12,count:60,index:0,description:SHORT});
      assert.equal(small.top,0,small.shown);
      assert.deepEqual(small.listed,[0,1,2,3],small.shown);

      // A long list on a tall panel with a one-line description: the unused
      // reserved row is the blank row above the panel.
      const short=settings({columns:80,rows:24,count:60,index:30,description:SHORT,modified:true});
      assert.equal(short.top,1,short.shown);
      // The selected, modified row: marker, label, the modified dot, then the value.
      assert.match(short.focused,/^│ ❯ Setting 30 •value +│$/u,short.shown);
      // List and indicators fill the budget: 23 rows less border, title, tabs,
      // footer and the two reserved description rows.
      assert.equal(short.listed.length+short.indicators,23-7,short.shown);
      assert.deepEqual(short.listed,Array.from({length:14},(_,i)=>23+i),short.shown);

      // The same list with a two-line description: the reserved rows are both
      // used, the panel fills its region, and the window has not moved.
      const long=settings({columns:80,rows:24,count:60,index:30,description:TWO_LINE});
      assert.equal(long.top,0,long.shown);
      assert.deepEqual(long.listed,short.listed,long.shown);
      assert.match(long.focused,/^│ ❯ Setting 30  value +│$/u,long.shown);

      // A list shorter than the panel: no indicators, the panel only as tall as it needs.
      const few=settings({columns:80,rows:24,count:3,index:0,description:SHORT});
      assert.deepEqual(few.listed,[0,1,2],few.shown);
      assert.equal(few.indicators,0,few.shown);
      assert.equal(few.top,24-2-(3+5),few.shown);

      // Resizing the same panel state keeps every invariant at every size and
      // keeps the selection on screen; the top row follows the reserved-row rule.
      for(const [columns,rows,expectedTop] of [[100,30,1],[60,16,1],[36,13,1],[40,12,0]]) {
        const resized=settings({columns,rows,count:60,index:30,description:SHORT,modified:true});
        assert.equal(resized.top,expectedTop,resized.shown);
        assert.ok(resized.listed.includes(30),resized.shown);
        assert.equal(resized.listed.length+resized.indicators,rows-1-(rows-1>=12?7:6),resized.shown);
      }
      console.log('4 real Yoga layouts passed; settings layouts passed');
  `)
  expect(output).toContain("4 real Yoga layouts passed; settings layouts passed")
})

it("keeps a settings panel inside its region when the focused description wraps past two rows", () => {
  // Two rows are reserved for the description; a real description (~100
  // characters) on a 40-column panel wraps to three. The panel must still fit:
  // its top border and title stay on screen rather than being clipped off the
  // top of the docking region.
  const output = runRealYoga(`
      const description='Add a Co-authored-by trailer naming Cognia to commits it creates, so the history shows who wrote them.';
      for(const [columns,rows] of [[40,24],[80,24]]) {
        const laidOut=settings({columns,rows,count:60,index:30,description:columns===40?description:description+' '+description});
        assert.ok(laidOut.top>=0,laidOut.shown);
        assert.ok(laidOut.output[laidOut.top+1].includes('Settings'),laidOut.shown);
        assert.ok(laidOut.listed.includes(30),laidOut.shown);
      }
      console.log('long descriptions fit');
  `)
  expect(output).toContain("long descriptions fit")
})

it("keeps inline approvals beside the transcript rather than using the fullscreen docking region", () => {
  const { container } = render(
    <TuiViewportFrame
      columns={80}
      rows={24}
      fullscreen
      overlayOpen
      overlayTakesScreen={false}
      transcript={<Text>transcript</Text>}
      overlays={<Text>approval</Text>}
      bottom={<Text>footer</Text>}
    />
  )
  expect(container.textContent).toBe("transcriptapprovalfooter")
  expect(container.querySelector('[data-testid="fullscreen-overlay-region"]')).toBeNull()
})

it("preserves every PermissionOverlay row (including Deny and hints) when a long ScrollView overflows above it", () => {
  const output = runRealYoga(`
      const longLines = Array.from({length: 300}, (_, i) =>
        React.createElement(Text, {key: i}, 'transcript line ' + i)
      );
      const rendered = renderToString(
        React.createElement(TuiViewportFrame, {
          columns: 100,
          rows: 48,
          fullscreen: true,
          overlayOpen: true,
          overlayTakesScreen: false,
          transcript: React.createElement(
            ScrollView,
            {offset: 0, pinned: true, onMeasure: () => {}},
            longLines
          ),
          overlays: React.createElement(PermissionOverlay, {
            req: {
              requestId: 'r1',
              toolName: 'bash',
              input: {command: 'npm test'},
              description: 'Run tests',
            },
            choices: DEFAULT_PERMISSION_CHOICES,
            index: 0,
            onMove: () => {},
            onResolve: () => {},
            maxRows: 15,
            columns: 100,
          }),
          bottom: React.createElement(
            Box,
            {flexDirection: 'column', flexShrink: 0},
            text('Waiting for approval'),
            text('FOOTER')
          ),
        }),
        {columns: 100}
      );
      assert.ok(rendered.includes('Allow once'), rendered);
      assert.ok(rendered.includes('Allow always'), rendered);
      assert.ok(rendered.includes('Deny'), rendered);
      assert.ok(rendered.includes('npm test'), rendered);
      assert.ok(rendered.includes('v full details'), rendered);
      assert.ok(rendered.includes('FOOTER'), rendered);
      console.log('docked permission unclipped over 300-row scrollview');
  `)
  expect(output).toContain("docked permission unclipped over 300-row scrollview")
})
