---
name: fixing-accessibility
description: >-
  Check and repair accessibility in Cognia controls, dialogs, menus, forms and
  shortcuts when interaction or feedback changes. Use for 无障碍, 键盘导航,
  焦点管理, accessible names, error announcements or contrast.
---

# Accessible interactions in Cognia

Start with the changed task and its actual caller. For a review, report findings
without editing. For a fix, reproduce the failure first and change the narrowest
owner. Check the local primitive and sibling composition with `shadcn` before
adding keyboard behavior. Prefer native semantics and the existing Radix pattern.

## Follow the task without a pointer

1. **Find the control.** Inspect the computed role and accessible name. Check
   visible labels, icon-only actions, fields and meaningful links in English and
   Chinese. Use `next-intl` for labels, errors and announcements. Hide decorative
   icons, keep meaningful alternatives, avoid redundant ARIA. For page navigation
   check the announced title or heading.
2. **Operate it.** Traverse forward and backward with Tab. Test Enter, Space,
   Escape and the relevant shortcuts. Check focus visibility, logical order,
   hover equivalents and touch access. A composite widget can have one Tab stop
   with arrow-key navigation or an active descendant. Test item reachability
   without adding every item to the Tab order. Avoid positive `tabIndex`.
3. **Open and return.** Check the dialog title, initial focus, containment for a
   modal, dismissal where allowed, and return to the trigger or a logical
   successor if it disappeared. Check nested overlays and unexpected scrolling.
   Preserve nonmodal behavior and avoid installing a second focus trap.
4. **Recover.** Associate field errors and hints, expose invalid/required state
   and explain blocked actions. Preserve entered values. Confirm expanded and
   busy states, progress and completion. Keep critical errors reachable after a
   toast closes. For streaming content, avoid announcing every partial token.
   Reuse `components/ui/loading-region.tsx` for the loading contract where it fits.
5. **Check presentation.** Inspect focus and contrast in light/dark states,
   including user overrides relevant to the change. Preserve a non-color cue.
   For motion, follow ADR-0096 in `docs/content/docs/en/adr/`.

## Verify and report

Use role/name assertions and user actions in the co-located feature test. Keep
tests out of `components/ui/` and `components/ai-elements/`. Exercise real focus
behavior in a browser. Reuse the dialog and axe patterns in
`tests/e2e/storybook/workshop.spec.ts` or the affected product flow.
A passing axe run alone does not establish keyboard or screen-reader behavior.

Record the route, locale, exact key sequence, expected and actual focus/name,
source location, impact and smallest fix. Separate observed behavior from any
untested assistive technology. Re-run the failing sequence after a repair.
