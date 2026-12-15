---
name: improve-ui
description: >-
  Explicit, read-only Cognia design consistency review (界面一致性审查).
  Verify design drift on one surface and prepare selected design plans.
  Exclude routine implementation, React diagnostics and direct fixes.
---

# Review a Cognia surface

Use only for a requested design review. Keep product source and design
documentation unchanged. Leave implementation requests in the normal workflow.
Report in chat unless a written plan is requested.

## Reconstruct the design decisions

1. Scope one coherent task and route family. Identify host, theme, density,
   locale, data state and viewport. On a broad request, name the chosen
   surface first. Separate app, docs, Storybook and plugin surfaces.
2. Read `DESIGN.md` and relevant local decisions. Trace the actual route,
   composition, variants and shared primitives to `app/globals.css` and
   active overrides in `lib/appearance/`. Check `lib/ui/chrome-budget.ts`
   and the affected band's test for permanent shell controls. Avoid applying
   marketing-page conventions to a workbench.
3. Inspect labels, active and empty states, progressive disclosure, control
   duplication and panel scroll ownership. Respect user themes, intentional
   density, platform-specific layouts and accessible status feedback.
   Use supplied screenshots or inspect the rendered task when in scope.
   Visual judgments about hierarchy, density or usability need visual
   evidence. Label any missing renders.

## Keep only defensible findings

Each finding needs all three:

- **Decision** — an applicable rule or a direct user-visible contradiction
  in the same task. Similar code elsewhere alone is insufficient.
- **Reachability** — proof that the owner and resolved state actually reach
  this surface. Check adjacent variants and intentional exceptions.
- **Correction** — a specific, minimal change using a named existing owner,
  token or variant. Set aside questions requiring new product intent.

Re-open the cited evidence and try to disprove each item. Deduplicate root
causes. Keep behavior bugs, performance investigations and other audit work
separate. Never let a design-only review imply functional verification.

## Deliver the result

Summarize the surface, governing decisions and exceptions. Return at most
three supported findings ranked by confidence, impact, reach and repair cost.
Include location, evidence, proposed change, affected states and confidence.
Identify the first change worth making, or say no supported findings remain.

For explicitly selected changes, use the
[design plan template](references/plan-template.md). Include an actual route,
target hosts, expected visual state, reuse decision, checks and rollback.
Use the requested destination or `docs/plans/YYYY-MM-DD-<topic>.md` for a
requested durable plan. No automatic implementation or publication.
