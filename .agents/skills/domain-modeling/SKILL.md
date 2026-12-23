---
name: domain-modeling
description: Build and sharpen Cognia's domain model. Use when discussing codebase terminology, writing or editing a CONTEXT.md, or recording or editing an ADR.
---

# Domain modeling

Sharpen the model while you design: challenge terms, invent edge cases, and write
the glossary and the decisions down as they settle. Only reading a `CONTEXT.md`
for vocabulary does not need this skill.

## Where things live

| What | Where |
| --- | --- |
| Mobile app and settings glossary | `CONTEXT.md` |
| Workflow orchestration and skills glossary | `lib/workflow/CONTEXT.md` |
| Memory glossary | `lib/memory/CONTEXT.md` |
| Decisions | `docs/content/docs/en/adr/` and its Chinese twin `docs/content/docs/zh/adr/` |
| Which ADR covers which subsystem | `docs/development/SUBSYSTEMS.md` |

Each glossary names its own scope at the top. The root file is not a glossary for
the whole product. If a term belongs to a subsystem without a glossary, ask the
user before creating one beside that subsystem.

## During the session

- **Challenge against the glossary.** When a term conflicts with `CONTEXT.md`, say
  so at once: "The glossary defines *paired* as X, but you seem to mean Y. Which
  is it?"
- **Sharpen vague words.** Propose one precise term: "By *workspace*, do you mean
  the project folder or the organization's workspace?"
- **Stress-test with scenarios.** Invent concrete cases that force the boundary
  between two concepts.
- **Check the code.** When the user says how something works, verify it. Surface a
  contradiction instead of choosing silently.
- **Write a settled term down immediately**, in the format of
  [CONTEXT-FORMAT.md](./CONTEXT-FORMAT.md).

## Offer an ADR sparingly

All three must hold:

1. **Hard to reverse.** Changing your mind later costs something real.
2. **Surprising without context.** A reader will wonder why it was done this way.
3. **A real trade-off.** There were alternatives and you chose for a reason.

Otherwise skip it. Before writing a new one, look for the ADR that already owns
the decision: an amendment there is usually better than a new number. Use
[ADR-FORMAT.md](./ADR-FORMAT.md).
