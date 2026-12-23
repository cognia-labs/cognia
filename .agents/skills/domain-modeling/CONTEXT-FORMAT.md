# CONTEXT.md format

## Structure

```md
# CONTEXT — {Area}

{One or two sentences: which subsystem this covers and which paths it owns.}

## Glossary

### {Term}

{What it is, in one or two sentences. Name what it is easily confused with.}
```

## Rules

- **Pick one word.** When several words exist for a concept, choose the best and
  say which ones to avoid.
- **Keep definitions tight.** Define what the thing is, not how the code does it.
- **Only terms specific to the area.** General programming concepts don't belong,
  however often the code uses them.
- **Group terms** under a heading when clusters emerge.

## Which file

There are several glossaries: the root `CONTEXT.md` (mobile app and settings),
`lib/workflow/CONTEXT.md` and `lib/memory/CONTEXT.md`. Add a term to the one whose
scope covers it. If none does, ask before creating a file beside the subsystem.

Some of these files also carry load-bearing decisions with the date they were
verified. When you touch one, recheck it against the code and update the date. Put
a new decision in an ADR and link it.
