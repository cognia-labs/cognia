---
name: fixing-motion-performance
description: >-
  Review or fix Cognia UI motion when changing animations, scroll-linked
  effects, panel transitions or diagnosed animation jank (动画掉帧、动效性能).
  Use for CSS, motion/react and frame callbacks, not general React performance.
---

# Motion performance in Cognia

Identify the gesture, surface, rendering host and expected end state. Reproduce
the interaction before editing. A request for review is read-only. For an
unexplained slowdown, isolate the bottleneck before choosing an animation fix.

## Preserve the interaction

- Check `lib/ui/motion.ts` and its source `packages/plugin-ui/src/motion-tokens.ts`.
  Reuse the transition, spring, speed scale and reduced-motion behavior already
  used by the surface. Avoid a new animation library or a blanket duration cap.
- Follow [ADR-0096](../../../docs/content/docs/en/adr/0096-loading-state-motion-and-accessibility.md)
  and `app/globals.css`. Test normal settings, the app override and OS preference
  where relevant. Suppress decoration, preserve status signals such as spinner
  and skeleton, and replace vestibular movement with opacity. Check the user's
  OS preference opt-out. Keep the accessible loading announcement.
- Exercise interruption, rapid reversal, unmount, hidden tabs and off-screen
  content. Check final focus, hit areas, scroll position and stale callbacks.

## Inspect costly work

1. Trace a transition or scroll under representative load. Identify layout,
   paint, compositing and React commit costs separately. Look for interleaved
   DOM reads/writes and repeated synchronous measurements. Batch reads before
   writes and measure once when geometry is stable.
2. Prefer transform and opacity when they preserve layout and input semantics.
   For an actual pane resize, check sibling reflow and scroll ownership before
   replacing size changes. Keep unavoidable layout or paint work local.
3. Avoid per-scroll React updates for decoration. Consider visibility observers
   or native timelines when supported by the target WebView. Bound frame loops,
   cancel on teardown and pause decorative work outside the visible surface.
4. Check large filters, masks, shadows and inherited animated variables. Limit
   continuous paint, promote layers only as needed and release `will-change`.
   Verify actual composition and layer count in a trace.

Report the interaction, source, mechanism, evidence and tradeoff. For an
optimization use `optimize-cognia-performance` to compare equivalent captures
on the same host, build mode and workload. Name the metric and before/after
values. Label static concerns as hypotheses and report any untested hosts.
