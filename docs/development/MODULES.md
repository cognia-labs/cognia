# Feature modules

How a subsystem declares itself to the kernel, the shells and the gates
([ADR-0250 §14](../content/docs/en/adr/0250-the-runtime-is-a-headless-kernel-the-desktop-embeds.md)).
Read this before you add a top-level directory or edit a manifest, a port
contract or a kernel loader.

This page holds the rules only. For field-level detail, read the sources of
truth:

- `lib/modules/manifest-types.ts`: the host and UI manifests, and what each
  lazy entry must export.
- `scripts/gates/check-modules.mjs`: gates G1–G8, described in its header.
- `lib/modules/ports.ts` with `types/modules/ports/`: ports.
- `lib/runtime/topics.ts`: topics.

## 1. Ownership and dependency direction

Every non-test file under `app/`, `components/`, `hooks/`, `lib/`, `stores/`
and `types/` has one owner. Each owner is classed as foundation, kernel, shell
or module.

A new top-level directory in those trees needs exactly one of two things:

- a host manifest `lib/<id>/module.ts`, built with `defineHostModule` from
  `@/lib/modules/define`. Its UI parts go in `components/<id>/module.ui.ts`,
  built with `defineUiModule`;
- a row in `scripts/gates/module-ownership.json`.

A plural directory aliased in `scripts/gates/lib/subsystems.mjs` holds its
subsystem's manifest: `lib/artifacts/module.ts` declares `artifact`.

Manifests are data. A manifest imports only its `define*` helper and contains
only literals and lazy `() => import("…")` entries.

- **G2, direction.**
  - Foundation imports nothing above it.
  - The kernel imports no module and no shell.
  - A module imports no shell.
  - A `types/**` file reads runtime values only from other `types/**` files
    and packages. Code that calls into `lib/`, `stores/`, `hooks/`,
    `components/` or `app/` belongs beside what it calls, not under `types/`.

  A shell's contribution kit (settings section parts, search provider helpers)
  is listed as that shell's `api` in the ownership table, so modules may import
  it. Foundation and the kernel may not: for them a kit file is a shell file
  like any other.

- **G3, public API.** An import into or out of a manifest module must reach
  a file the target lists as `api`, or `types/**` when the import is
  type-only. A value read from `types/<id>/` (a constant, a default, a
  function) is `<id>`'s code: the file goes in `<id>`'s `api` and `<id>` in
  `dependsOn` (G4). A list several modules share, such as every value of a
  contract union, belongs in the contract package beside the type. An `api`
  file is never a barrel: a file that re-exports two or more of the app's own
  files, whatever else it declares, because it would make every file it
  passes on public through one entry. Passing on a package (`@cognia/*`, npm)
  or a `types/**` file does not count. If you need another module's internal
  file, add it to the owner's `api`; do not baseline the import.
- **G4, declared = actual.**
  - `dependsOn` names exactly the modules the files import, and `requires`
    exactly the ports they ask for.
  - Each `tables` entry must be in `CORE_TABLE_NAMES`
    (`lib/data-governance/table-catalog.ts`), be used by the module, and be
    claimed by no other module.
  - A claimed table belongs to its claimant, and the data catalog's `owner`
    follows the claim. Another module that reads the table directly (`db.<t>`,
    `getDb().<t>`, `.table("<t>")`) needs a `tableAccess` baseline entry.
  - A `lib/db/` file used by only one manifest module goes in that module's
    `owns`.
- **Baselines only shrink.** The ownership table's row count and
  `scripts/gates/modules-baseline.json` are ratchets. Each of these needs a
  record under `scripts/gates/baseline-exceptions/<YYYY-MM-DD>-<slug>.json`,
  checked by `pnpm audit:baseline-growth`:
  - a new table row;
  - a new cycle member;
  - a new module;
  - a new vendor branch in a framework directory.

## 2. Where each contribution goes

Put a contribution in its manifest field, never in the central file that field
replaces.

`scripts/build/gen-module-registry.mjs` writes the registries to
`lib/modules/generated/` and `components/modules/generated/ui.ts`. They are
gitignored, and every dev, build, Jest and typecheck run regenerates them.
The database catalog reads the generated `table-owners.ts` data so looking up
one table does not import the host manifests and their dynamic dependencies.
After changing `tables` during a running dev session, run
`node scripts/build/gen-module-registry.mjs` to refresh those claims.

Fields marked (UI) go in `module.ui.ts`; the rest go in `module.ts`. The three
agent loaders named by bare file name live in
`lib/ai/agent/execution/contributions/`.

| Contribution         | Field                     | Loaded by                                                   | Never in                                                                               |
| -------------------- | ------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Settings section     | `settingsSections` (UI)   | `components/settings/module-sections.ts`                    | `components/settings/settings-nav-config.ts`, `components/settings/settings-shell.tsx` |
| Search provider      | `searchProviders`         | `lib/global-search/providers/module-providers.ts`           | `lib/global-search/providers/index.ts`                                                 |
| Slash command        | `slashCommands`           | `lib/slash-commands/module-commands.ts`                     | `lib/slash-commands/builtin.ts`                                                        |
| Nav destination      | `nav`                     | `lib/shell/nav-catalog.ts`                                  | `SIDEBAR_NAV_META`, `GO_MENU_LAYOUT`, rail/phone icon tables, full-viewport list       |
| Slot component       | `slots` (UI)              | `components/modules/slots.tsx`                              | a direct import into the slot's host                                                   |
| React-side effect    | `effects` (UI)            | `components/providers/initializers/module-effects-host.tsx` | a hand-mounted initializer                                                             |
| Welcome notice       | `welcomeNotices` (UI)     | `components/chat/welcome/welcome-notice-sources.tsx`        | a module's source mounted by a shell, a module branch in `chat-view.tsx`               |
| Welcome starter      | `welcomeStarters` (UI)    | `components/chat/welcome/welcome-starters.ts`               | an entry in `CODING_STARTERS` / `GENERAL_STARTERS`                                     |
| Runtime              | `runtimes`                | §6                                                          | a provider initializer, `lib/headless/runtimes/`                                       |
| Port implementation  | `provides`                | `lib/modules/ports.ts`                                      | callers importing it                                                                   |
| Settings keys        | `settings`                | `stores/settings/view.ts`                                   | `SettingsState`, `SECTION_OWNED_KEYS`                                                  |
| Prompts              | `prompts`                 | `lib/prompts/catalog.ts`                                    | an import in that catalog                                                              |
| Agent tools          | `tools`                   | `tool-contributions.ts`                                     | see §5                                                                                 |
| System-prompt text   | `context`                 | `context-contributions.ts`                                  | a branch in `lib/claude/build-options.ts`                                              |
| Capability grants    | `capabilityContributions` | `capability-contributions.ts`                               | a branch in `lib/claude/build-options.ts`                                              |
| Built-in skills      | `builtinSkills`           | `lib/skills/built-in/module-skills.ts`                      | an import in `lib/skills/built-in/index.ts`                                            |
| Workflow nodes       | `workflowNodes`           | `lib/workflow/nodes/module-nodes.ts`                        | a workflow-engine import of module code                                                |
| Scheduled task types | `taskExecutors`           | `lib/scheduler/module-executors.ts`                         | `lib/scheduler/executors/index.ts`, `lib/scheduler/executor-owners.ts`                 |
| Companion sync table | `syncHandlers`            | `lib/sync/module-handlers.ts`                               | a handler import in `lib/sync/companion-sync.ts`                                       |
| Paired write command | `hostWriteCommands`       | `lib/companion/module-write-commands.ts`                    | an arm in `lib/companion/desktop-write-source.ts`                                      |
| Plugin host API      | `pluginApi`               | `lib/plugin/core/module-plugin-api.ts`                      | a `ctx.<namespace>` built from module internals                                        |
| Built-in seed rows   | `builtinSeeds`            | `lib/db/module-seeds.ts`                                    | an import in `lib/db/seed.ts`                                                          |

- **Settings sections.** A section that needs a paired host's operation off
  the desktop names it in `hostOperation` (for example the pet's `pet_get`)
  instead of narrowing `profiles`.
- **Nav labels** are full i18n keys.
- **Slots and effects.** `PluginExtensionSlot` draws module slots before
  plugin slots. Every slot and effect renders inside a `ModuleBoundary`.
- **Welcome notices** (ADR-0270 amendment A1) are sources, not UI: a
  module's component renders nothing and reports its notice as data through
  `useWelcomeNotice` (`hooks/chat/use-welcome-notice.ts`), and the welcome
  draws the winner on its composer. Only a condition that stops or degrades
  the next send is a notice. Priority is `1..899`; the two built-in sources
  rank above every module's — the missing-model source is mounted by the
  shells (because `onboarding` is a shell), and the quota notice is computed
  per pane in `chat-view.tsx` (`useWelcomeQuotaNotice`, weighed against the
  queue by `useCurrentWelcomeNotice`) because each split pane has its own
  route and model picker.
- **Welcome starters** (ADR-0270 amendment A4) are data: an id, a Lucide
  icon name, full i18n keys for the title and the prompt (the gate checks
  both have a message in every locale), a context (`workspace`, `general` or
  `any`), an order and, optionally, `setting`: an on-by-default boolean
  setting (a dotted path into `AppSettings`) the prompt depends on, which
  hides the starter while it reads `false`. The built-in starters hold 10, 20,
  30 and 40 and win a tie. The welcome shows the first four for the context
  and the rest behind More suggestions; a click fills the composer and never
  sends.
- **Single owner.** Every table, command, namespace, bridge, task type and
  tool name has one owner.

## 3. Ports and topics

**Ports.**

- A port's contract lives in `types/modules/ports/<id>.ts` and merges into
  `PortMap`. That directory is the list of ports.
- The contract states the port in its own terms. It imports packages,
  `types/**`, the foundation and the kernel, never a module's or a shell's
  code, so reading it never means loading the implementation (G5).
- One active module `provides` it as `{ port, load }`.
- Callers use `loadPort`, `readPort` or `usePort`
  (`hooks/modules/use-port.ts`), never the implementation. They get `null`
  when no module provides the port.
- A module that uses a port lists it in `requires`. Write `"x?"` when the port
  is optional.
- A collection port has one member per provider, merges into
  `PortCollectionMap`, and is read with `loadPortCollection` /
  `readPortCollection`. Examples: `docs-provider`, `conversation-channel`,
  `identity-principal-links`, `retrieval-domain`.

**Topics.** State that other modules read is published as a topic, never
reached by an import.

- Declare the topic in `types/<id>/**` by merging into `TopicMap`.
- The owner publishes it with `publishTopic` / `clearTopic`. The publisher can
  be an effect (`components/pet/pet-status-publisher.tsx`) or the owner's own
  code (`lib/connectors/bus.ts`).
- Readers use `useTopic` (`hooks/use-topic.ts`), `readTopic` or
  `subscribeTopic`.

## 4. Settings keys

`settings: { keys, section? }` claims flat `AppSettings` keys for a section.
The section defaults to the module id, and its reset and changed-settings
review read the keys from the manifest. Never add the keys to
`SECTION_OWNED_KEYS`, and never add a module-only setter to `SettingsState`.

- **Views.** Read and write the keys through one
  `defineSettingsView(module.settings.keys)` (`stores/settings/view.ts`), and
  list that view in the module's `api`. Examples: `lib/speech/settings.ts`,
  `lib/pet/settings.ts`, `lib/eval/settings.ts`.
- **G4 checks:**
  - only the claimant defines a view over its keys;
  - a view writes only its own keys;
  - any other file that names a claimed key through the settings store, a
    view or `lib/db/settings.ts` is a `settingsAccess` violation. That
    baseline only shrinks, so use the owner's `api` instead.
- **Known deviation.** `ocr` claims `ocrSettings` but uses `getSettings` /
  `saveSettings` (`lib/ocr/user-settings.ts`). Do not copy this.

## 5. Agent-facing contributions

### `tools`

`declare` gives each tool:

- `consent`: `allow`, `ask`, `per-call`, or `default` for no rule.
- `effect`: `read`, `write` or `outbound`.
- Optional flags:
  - `secrets: true`;
  - `cancellable: false`, so live voice skips the tool;
  - `precedence: "fallback"`, so it runs after a plugin tool with the same name;
  - `network: true`, when the call reaches another machine (an SSH host, a
    collaboration server), so what it is given leaves this desktop. A
    personal-egress-fenced turn (ADR-0243) denies such a tool even when it
    only reads: `lib/claude/build-options.ts` keeps it off the turn's read
    list. A `read` tool that goes over the network must set it.

`when` (`ToolSurfaceConditions`) decides whether the family is imported at
all.

`load` exports a `toolFamily` with two methods:

- `surface(ctx)` returns the offered tools, or `null`. It may add
  session-stable `instructions`, and each tool may set `timeoutMs`,
  `pathParams` and `access`.
- `run(name, args, call)` handles a call.

`lib/modules/tool-declarations.ts` derives the rest from the declaration: the
permission tier, `requiresApproval`, and the name lists in
`lib/policy/risk/outbound-tools.ts`, `lib/harness/runtime/probe-policy.ts`
and `lib/voice/live/runtime-bindings.ts`. Do not do any of these by hand:

- write a tier in
  `packages/plugin-contract/src/lib/claude/permissions/ruleset.ts`;
- branch in `lib/claude/build-options.ts` or
  `lib/plugin/bridge/agent-tool-dispatch.ts`;
- add a name to those lists.

A `per-call` tool must also be on `PER_CALL_PLUGIN_TOOL_NAMES`
(`sidecar/src/policy/permission/ladder.ts`).

### `context`

`context` exports `contributions` of
`{ id, cache, slot?, pii?, deadlineMs?, after?, produce }`.

- **Placement.** `session` text names a `slot`. `turn` text goes to the
  dynamic tail.
- **PII.** `pii` is `"gate"` by default, which drops a leaking section. The
  alternative is `"redacted-at-source"`.
- **Ordering.** `after` waits for one contribution of the same module, one
  level deep, and reads its handoff as `ctx.prior`.
- **Identity slot.** Only one module uses it: the twin, in
  `lib/twin/context.ts`. It replaces the base prompt, runs first and may use
  `cacheSplit`. Other contributions read what it retrieved as
  `ctx.kernelRetrieval.identityTexts`.
- **Sources** land in `SendOptions.contextSources["<module>.<id>"]`. Type them
  via `ContextSourcesMap` and read them with `contextSourcesOf`.
- **Session state.** `sessionState` reaches the module's tools
  (`ToolCallContext.sessionState`, `ToolSurfaceContext.sessionState`) until
  `forgetContextSessionState`. Example: retrieval's `reader`
  (`lib/retrieval/context.ts`) feeds `lib/retrieval/agent-tools.ts`.
- **Host deps** arrive in `ctx.hostDeps` (`ContextHostDepsMap`).
- **Never** add a `SendOptions.*Context` field or a per-session registry.

### Other agent contributions

- **`capabilityContributions`** exports `{ id, failure, produce }` grants
  (ADR-0198).
  - A `"skip"` grant may only add.
  - Anything that narrows must use `"refuse-turn"`.
  - No grant may set `model`, `provider`, `effort`, `maxTurns` or
    `permissionProfile`.
- **`prompts`** is `() => import("./prompts")`. Code that reads the catalog
  must first await `loadPromptCatalog()`. G4 fails a module that calls
  `definePrompt` without declaring `prompts`.
- **`builtinSkills.load`** registers skill families on import, plus a
  `register()` when needed.
  - It exports `builtInSkillFamilies`, and optionally `availability`.
  - Code that reads the registry must first await
    `whenBuiltInSkillsRegistered()`.

## 6. Runtimes, executors, sync, write commands, plugin API

- **`runtimes`** gives one adapter per host:
  - brain: `{ module, hosts }`, whose `start` is `HeadlessRuntime.start`;
  - desktop and mobile: module specifiers.

  `absent` explains a host with no adapter, and `boot` names the deferred
  group the runtime waits for. Runtimes are started by
  `lib/headless/runtimes/modules.ts` and
  `components/providers/initializers/module-runtime-host.tsx`.

- **`taskExecutors: { types, load }`** exports `taskExecutors` (type →
  executor). It loads when one of those tasks comes due.
- **`syncHandlers: { tables, load }`** exports `{ pull, serve? }` for each
  table. Stage and order stay in `DEFAULT_HANDLERS`.
- **`hostWriteCommands: { commands, load }`** maps each command to
  `(payload, { partition })`.
- **`pluginApi: { namespaces, bridges?, load }`** exports `pluginApi`
  (`types/plugin/module-plugin-api.ts`) under the catalog's `apiNamespaces` /
  `capabilities` ids. The plugin manager awaits `preloadModulePluginApis()`
  before it builds a context, so a test that builds one must preload first.
- **`workflowNodes.load`** registers executors on import and exports
  `workflowNodeKinds`.
- **`builtinSeeds: { load }`** exports `builtInSeeds`, the built-in rows the
  module writes into the local database at boot. Each seed is
  `{ id, phase, revision?, run(db) }`:
  - `phase` places it in one seeding pass: every `catalog` seed runs
    concurrently, then the `references` seeds (rows that point at another
    seed's rows), then the `reconcile` seeds (derived state, such as workflow
    publications).
  - `revision()` names what the build seeds (ids, versions, counts). The data
    layer fingerprints every revision and the schema version, and skips the
    whole pass on a restart where none changed. A seed without one never
    triggers a pass.
  - `run(db)` is idempotent and keeps what the person changed. It gets the
    database the pass opened, so a kernel member can seed without importing
    the data layer at run time.

  `lib/db/seed.ts` runs the data layer's own seeds (characters, teams) beside
  them. A contribution that fails to load, or a seed that throws, fails the
  pass before the fingerprint is recorded, so the next open retries it.

## 7. Lifecycle fields

- **`stage`**: `stable`, `beta`, `experimental` or `deprecated`.
  - An `experimental` module contributes nothing (`isActiveModule` in
    `lib/modules/registry.ts`).
  - This is how a whole module is dormant under Working Rule 7.
- **`kind`**: `module`. `kernel` is a closed list. A kernel member that
  contributes declares a manifest with `kind: "kernel"` and `stage: "kernel"`
  in place of its table row (`lib/presets/module.ts`, `lib/skills/module.ts`).
  Its UI module then joins G3 and G4 like any manifest module's.
- **`acceptance.realSmoke`**: `"pending"` or `"passed:<YYYY-MM-DD>"`. The gate
  warns while a `stable` module is still `pending`. Evidence goes in
  `docs/evidence/`.
- **`owner`**: a handle from `.github/CODEOWNERS`.
- **Dormant fields**: `flags`, `messages` and `settings.load` are
  shape-checked, but nothing reads them.

## 8. Gates (`pnpm audit:modules`)

- **G1 ownership.** Every file has one owner, manifests are data only, and
  owners are CODEOWNERS handles.
- **G2, G3, G4.** See §1, §4 and §5.
- **G5 generation.**
  - Lazy entries resolve, and the registries match the generator.
  - Each tool name has one declarer, and `per-call` tools are on the sidecar
    list.
  - At most one `identity` slot exists.
  - Every required port has a provider, and a port contract imports no module
    or shell code (§3).
- **G6 cycles.** `dependsOn` is acyclic. The owner graph of value imports
  among `lib/`, `stores/` and `types/` (everything that runs without a UI)
  has a largest cycle that only shrinks (`cycles.largestLibComponent`), and no
  owner joins a cycle: `cycleMembers` in the baseline lists every member of
  every cycle, so a new cycle fails even when it is smaller than the largest.
- **G7 size.** These counts only shrink:
  - modules and experimental modules;
  - Dexie tables and unclaimed tables;
  - single-user data files;
  - `SettingsState` members and settings-store importers;
  - eagerly loaded registry files: what the manifests import statically, plus
    any `import()` or `require()` that runs as a module is evaluated (top
    level, an IIFE, a static initializer). A `() => import("…")` entry stays
    lazy.
- **G8 vendors.** Framework directories (IM connectors, cloud documents, issue
  sync, backup, scheduling) neither name nor import a vendor.
