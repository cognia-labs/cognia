---
name: viewports
description: >-
  Check Cognia responsive layouts in a browser after pane, breakpoint, navigation,
  dialog or text-sizing changes. Use for 响应式布局, 窄屏, 横屏, 缩放, 裁切 and
  horizontal overflow. Skip routine string edits without a layout concern.
---

# Measure Cognia layouts

Use an isolated page with disposable data. Record the route, open panel,
content state and active layout. Use `cognia-e2e` to choose a real app route or
a relevant Storybook iframe. For resizable workspaces vary the pane width too.
For a review keep the source untouched.

## Pick a scoped pass

- **Layout change** — render at 375, 768 and 1440 CSS px plus the affected
  breakpoint and 1px below it. Include a collapsed/expanded sidebar when it
  changes the available width. Verify the primary action at each size.
- **Full responsive audit** — also cover 320, 1024 and 2560, each relevant
  breakpoint edge and 812 × 375 landscape. Check touch equivalents for
  hover-only actions and open overlays at short heights. Include English,
  Chinese, light and dark where the change affects them.
- **Reflow and text** — test actual browser zoom up to 400% and text size up to
  200% when available. Label a 320 × 256 viewport as a reflow simulation for
  a 1280 × 1024 window. Device scale alone does not test browser zoom.
  Record any root-font override as a simulation. Restore settings afterwards.

## Measure the rendered page

1. Wait for the target and fonts to settle. Evaluate the contents of
   [overflow.js](overflow.js) in the target document. For example, from the
   repository root with `session` set to an existing isolated agent-browser
   session name, run the following command.
   ```sh
   rtk proxy agent-browser --session "$session" eval --stdin < .agents/skills/viewports/overflow.js
   ```
   Compare `viewport`, `pageOverflow`, `breakpoints.edges` and `findings`.
   A positive `pageOverflow` with empty `findings` still needs investigation.
   Inspect the document and shell scroll owners and compare before and after
   restoration. Report unattributed overflow if the cause remains unknown.
   Inspect reported gaps against the actual component. Unreadable sheets,
   container queries and JS-driven breakpoints require a separate check.
2. Inspect the failing element before attributing a cause. A terminal, diff,
   table or canvas can own horizontal scrolling. Check page overflow separately
   and verify that truncated text and actions remain accessible. Examine small
   targets, sticky bars, overlays and safe areas in context. Avoid hiding
   overflow globally to silence the probe.
3. For text variation evaluate [stretch.js](stretch.js) once in the disposable
   page. It immediately lengthens text. Call `window.__stretch.run(mode)` for
   `short`, `unbreakable`, `scripts` or `spacing`. Re-run the overflow probe
   after each case and inspect screenshots for clipped glyphs. This is layout
   simulation. Use `stress` for data-dependent behavior via real props.
4. Optionally call `window.__viewports.highlight()` for a numbered screenshot.
   Before leaving, call `window.__viewports?.clear()` and
   `window.__stretch?.restore()`, remove any `window.__viewportsOptions`,
   then reload or close the disposable page. Never submit altered text.

Report measured sizes, locale/theme, expected scroll owner, actual clipping or
lost action, screenshot and source when known. Separate confirmed defects from
heuristic flags, skipped cases and untested native hosts.
