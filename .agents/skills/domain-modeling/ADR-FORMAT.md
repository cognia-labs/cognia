# ADR format

ADRs are bilingual pages of the docs site. One decision is two files with the
same slug, `docs/content/docs/en/adr/NNNN-slug.md` and
`docs/content/docs/zh/adr/NNNN-slug.md`.

## Template

```md
---
title: "NNNN — The decision as a short statement"
description: "Two or three sentences: what was decided and what follows from it."
---

# ADR NNNN — The decision as a short statement

**Status:** Accepted
**Date:** YYYY-MM-DD
**Amends:** [ADR-0272](./0272-multi-user-host-and-cloud-desktop-isolation) (what changes there)

## Context

What forces the decision, with the facts and measurements it rests on.

## Decision

1. **The rule in one sentence.** What it means in practice.

## Consequences

- What becomes possible, what it costs, and what is now ruled out.
```

The Chinese page has the same structure and uses `**状态：**`, `**日期：**`,
`## 背景`, `## 决定` and `## 后果`. It is a full translation, not a summary.
Identifiers and paths stay in English. Leave out `Amends` when nothing is
amended. Record a rejected alternative only when someone is likely to suggest it
again.

## Number and register it

1. Take the next free number: list the directory and use the highest plus one.
   Other sessions take numbers too, so check again just before committing.
2. Add the slug to `adr/meta.json` in **both** languages.
3. Reference the ADR in its row of `docs/development/SUBSYSTEMS.md`.
4. Run `pnpm audit:adr-catalog` and `pnpm lint:claude-md`.

## Change an existing ADR

- **Same decision, new facts:** add `## Amendment (YYYY-MM-DD) — <what changed>`
  before the references, in both languages. Keep the original text.
- **Decision replaced:** write a new ADR that names the old one, and set the old
  one's status to superseded with a link.
- **Status:** keep it honest about what is built. Update it when delivery changes.

## What usually qualifies

- The shape of a boundary: who owns a piece of data, which process may do what.
- A contract between subsystems, or a wire or storage format.
- A technology that is expensive to replace.
- A deliberate departure from the obvious approach, so nobody "fixes" it later.
- A constraint the code cannot show, such as a platform limit or a compliance
  rule.
