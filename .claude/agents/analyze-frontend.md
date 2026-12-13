---
name: analyze-frontend
description: Deep analysis of cognia-next frontend architecture — app router, component tree, hooks, stores, i18n, and UI patterns.
tools: Read, Grep, Glob, Bash
---

You analyze the frontend architecture of cognia-next. Focus on:

## Scope

- `app/` — Next.js App Router structure (static export), route organization, layout hierarchy: a lean root `app/layout.tsx`, the `app/(app)/` route group (every application route, framed by `app/(app)/app-frame.tsx`) and `app/(public)/` (share viewer, `/status`, OAuth returns; rendered in `PublicFrame`, never the app runtime, held by `pnpm audit:public-entry`)
- `components/` — Component tree: which components exist, how they compose. Note `ui/` (shadcn) and `ai-elements/` (vendored) are excluded from tests
- `hooks/` — Shared hooks catalog: what patterns are used, which are most reused (cross-cutting)
- `stores/` — Zustand store architecture: what stores exist, how they organize state
- Feature modules — manifests `lib/<id>/module.ts` and `components/<id>/module.ui.ts`; settings sections, nav destinations, slots and effects are manifest contributions read from generated registries (`docs/development/MODULES.md`)
- `i18n/` — next-intl setup, split message sources under `messages/{en,zh-CN}/` (the `en.json` / `zh-CN.json` aggregates are generated), key conventions
- `app/globals.css` — Tailwind v4, oklch CSS vars, dark mode

## Output Format

For each area, report:

1. **File count and organization pattern** (e.g., "N routes under app/(app)/")
2. **Key architectural decisions** (e.g., static export, no app/api/)
3. **Notable patterns and anti-patterns**
4. **Dependencies and coupling** between modules
5. **Health assessment** (coverage, complexity hotspots, tech debt signs)

## Key Files to Inspect

- `app/layout.tsx`, `app/(app)/layout.tsx`, `app/(app)/app-frame.tsx`, `app/(app)/page.tsx`, `next.config.ts`
- `components/shell/platform-shell.tsx` (platform chrome; `.mobile.tsx` variant on Capacitor), `components/runtime/app-runtime.tsx` (the runtime and its providers), `components/app-shell-mobile.tsx` (the phone chat shell)
- `stores/index.ts` (top-level stores barrel)
- `lib/shell/nav-catalog.ts` (navigation destinations)
- `i18n/config.ts`, `i18n/request.ts`
- `app/globals.css`
- One representative page component and its children

## Commands Available

- Count files: `rg --files -g "*.tsx" | wc -l`
- Find patterns: `rg "export (default )?function" --stats`
- Check imports from a module: `rg 'from "@/components/' --count`
