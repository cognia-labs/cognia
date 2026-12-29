---
name: dexie-migration
description: Change Cognia's Dexie (IndexedDB) schema in lib/db/schema.ts safely. Use whenever a change needs a new table, index, dropped table, or schema version bump — covers CURRENT_SCHEMA, concurrent version claims, the data-governance catalog, consumers, and required tests.
---

# Dexie Schema Change

`lib/db/schema.ts` declares the whole store set once, as `CURRENT_SCHEMA` at
`CURRENT_SCHEMA_VERSION`, on top of a frozen `SCHEMA_V240` baseline.

## Workflow

1. **Read the current version** from `CURRENT_SCHEMA_VERSION` in
   `lib/db/schema.ts`. Docs and memory lag; the constant is the only source.
2. **Check for concurrent claims.** Other sessions and branches take the next
   number too. Before claiming, check `git status --short -- lib/db/schema.ts
   lib/db/schema.test.ts`, `git diff dev -- lib/db/schema.ts`, and any sibling
   branch you know is in flight; if a collision is plausible, claim N+1 and say
   why.
3. **Edit `CURRENT_SCHEMA` and bump `CURRENT_SCHEMA_VERSION`.** An edit without
   a bump is silently ignored on existing databases. Drop a table by setting
   it to `null`, never by deleting the key. Add a new table to
   `CORE_TABLE_NAMES` in `lib/data-governance/table-catalog.ts`, then run
   `pnpm db:governance:write`. It refuses a changed table at an unchanged
   version, a lower version, and a table that was left out.
4. **Data backfills:** ask the user before adding an `.upgrade()` step. Only the
   v240–v242, v298 and v304 versions carry one; the others declare stores alone, so
   rows written before the change must stay readable without the new field.
   Declare such a step with `.stores(CURRENT_SCHEMA)`: Dexie ends it by deleting
   every store the step does not declare. A
   database whose `storageLayout` marker does not match is never upgraded:
   `lib/db/boot.ts` sends the user to an explicit reset. Keep that path.
5. **Update `lib/db/schema.test.ts`** in the same change: open a database of the
   previous version, upgrade it and read its old rows. Don't assert
   `CURRENT_SCHEMA_VERSION >= N`; the gate in step 3 already refuses a lower one.
6. **Update consumers** (`lib/db/*.ts` table accessors, types) and their
   co-located tests.
7. **Verify**: `pnpm test -- lib/db` and `pnpm typecheck`.

## Notes

- Table accessor modules live in `lib/db/` (one file per domain). Reuse the
  existing patterns there; don't invent a new access layer.
- **Built-in rows** for a table come from the owning module's `builtinSeeds`
  manifest contribution (`docs/development/MODULES.md` §6), which the boot
  seeder (`lib/db/seed.ts`) runs; never import a module's catalog into the
  data layer. A seed's `revision()` is the content it ships and joins the boot
  seed fingerprint, so an edit reseeds every database once. A new schema version
  does not: an upgrade that clears a seeded table must also delete the marker
  (`invalidateBuiltInSeedState`).
- If the schema change updates a contract recorded in an ADR, update its
  English and Chinese copies (and mention the new version number in the ADR's
  schema column). Agent instruction files carry no schema version number:
  they tell the reader to read `CURRENT_SCHEMA_VERSION`.
