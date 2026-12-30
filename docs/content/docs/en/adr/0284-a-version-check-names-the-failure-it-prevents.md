---
title: "0284 — A version check names the failure it prevents"
description: "A version check stays only when someone can say what breaks without it. Product versions come from one source, protocols negotiate, and strict checks are kept for data, execution and recovery. Until the first stable release only real data is protected: databases, saved settings and synced data must upgrade, everything else is replaced outright."
---

# ADR 0284 — A version check names the failure it prevents

**Status:** Accepted (2026-12-29), built 2026-12-30. The status page (decision 12) still waits for its first published archive. `docs/plans/2026-12-29-version-governance.md` is the plan and records what is done.
**Date:** 2026-12-29
**Amends, each as its part is built:** [ADR-0164](./0164-templates-squads-and-commands-are-portable-and-iterable) (which version a template author may publish), [ADR-0175](./0175-the-rpc-face-has-one-grammar-one-error-and-one-version) (what the Host and brain compare), [ADR-0211](./0211-public-status-measures-the-relay-it-names) (how the status page reaches its Worker), [ADR-0215](./0215-one-person-one-encrypted-sync-space-many-writable-hosts) (which version an operation carries), [ADR-0242](./0242-the-browser-companion-names-the-capabilities-it-adds) (what the extension check freezes), [ADR-0272](./0272-multi-user-host-and-cloud-desktop-isolation) §4.1 (the rollback floor)
**Related:** [ADR-0142](./0142-agent-sdk-two-layer-product) (Agent SDK and Host packages), [ADR-0266](./0266-a-single-host-release-is-one-signed-stack-with-its-recovery-point) (signed releases and recovery)

## Context

A review on 2026-12-26 covered seven repositories and listed 33 version rules. They were checked again on `dev` at `edc9189eaa`. The checks fail in both directions: they stop harmless changes and miss harmful ones.

| Where               | What happens                                                                                                                                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database gate       | It hashes a piece of `lib/db/schema.ts`. An index changed in a constant that piece refers to is missed, while a new comment is reported. One command rewrites the baseline either way                                                         |
| Saved settings      | 16 stores have a version of 2 or more and no conversion. Zustand then drops everything saved as soon as the number changes, including external agents and plugin permissions                                                                  |
| Account sync        | Every operation carries one global schema version. One new field on a preset makes a device that has not been updated hold back ordinary chat messages too                                                                                     |
| Browser extension   | The check freezes 283 Host files byte for byte. 174 of the 1,404 commits since 2026-12-01 touch one of them. The extension uses four sign-in routes, one socket and its own `browser_*` commands                                              |
| Templates           | A new required input is reported as optional. An author who wants a higher version than suggested is refused. The service always believes the Host is 0.1.0, because nothing sets the variable it reads                                        |
| Multi-tenant update | Rollback below 0.20.0 is refused and the app is at 0.1.0, so a failed update can never roll back by itself with the default settings                                                                                                          |

There is no stable release to stay compatible with. The repository has no GitHub Release and no release tag, and `@cognia/agent` and `@cognia/plugin-sdk` are not on npm. The only things an update can harm today are the databases, settings and synced data on devices already in use.

## Decision

### The rule

1. **A version check stays only if it names its failure.** Whoever adds or keeps one says which reader would misread data, corrupt it or do something it may not. They can also show one change it lets through and one it stops. Without such an answer the value is derived from its source, or the check is removed. This is a rule for authors and reviewers. No gate counts version checks, because a count cannot tell a needed check from a useless one.
2. **Three layers have three defaults.**

   | Layer                                            | Default                                                                   |
   | ------------------------------------------------ | ------------------------------------------------------------------------- |
   | Product version and build information             | One source. Every other place derives it                                  |
   | SDKs, plugins and protocols between devices      | Negotiate abilities, and prefer staying compatible once decision 3 starts |
   | Data formats, execution contracts, release, recovery | Check strictly where a mismatch corrupts data or runs the wrong thing |

3. **Until the first stable release, only real data is protected.** The stage ends with the first GitHub Release that is not a prerelease. Before it, protocols, plugin formats and import formats are replaced outright, and nobody builds old versions only to test against them. The local database, saved settings and synced data must upgrade throughout. On the day of that release the database, sync, RPC and extension protocol versions are recorded as the baseline for compatibility.

### Data

4. **The database gate compares tables, not source text.** Its baseline lists the primary key and indexes of every table. A changed structure without a higher version is refused, also when the baseline is being rewritten. A lower version is refused too, so the repeated `>= N` assertions in the schema tests go. The tests that upgrade a real older database stay.
5. **A new version number does not erase saved settings.** Stores read what was saved, fill missing fields with defaults, and replace only a field of the wrong type. A store that has to start over says so explicitly. The conversions for old shapes that were deleted in November 2026 do not return.
6. **A sync operation carries the lowest version that can read it.** The sender derives it from every field the row has had, not only those the operation contains: a device that held back the operation which created a row would otherwise build a partial row from the next one. A snapshot carries the highest of its rows. Receivers keep the present rule and hold back what is newer than they are. An unrelated new field no longer delays chat messages.

### Protocols and packages

7. **The Host and its brain compare what gets executed.** The handshake digest covers commands, inputs, outputs, permissions, approval and idempotency. It leaves out titles, summaries and descriptions. The digest of the full catalog stays for checking a Host archive against the signed catalog, and for tracing.
8. **The browser extension check covers what the extension uses.** That is the shared client code and the page overlay byte for byte, plus the routes, commands and declared abilities the extension calls. Other Host source is no longer frozen, and unrelated Rust changes no longer build the extension. Its own repository keeps the full record of the Host revision it adopted.
9. **A package gets a new version when it changes.** `@cognia/agent` is released apart from its Host packages and names one exact Host version. The three Host packages share a version. A release is refused when the RPC contract changed and the Host version did not. Once a Host is on npm, every new SDK is tested against it before release. The private documentation package no longer follows the app version.
10. **A template author may choose a larger step, never a smaller one.** The computed step is the minimum. A new required input without a default, and a dependency that becomes required, both count as breaking.

### Release and deployment

11. **The rollback floor is the first stable release with tenant isolation.** The deploy agent is the only place that defines it, and the environment variable can raise it. A version that cannot be read is still refused.
12. **The status page is an artifact.** This repository builds it and publishes it under its SHA-256 on a branch of its own, as the plugin authoring kits already are. The services repository pins that digest and no longer builds the app.

## Consequences

- Changes that cannot break a reader stop blocking other work. The strict checks that remain protect data, execution, tenant isolation, signed releases and recovery, and they are unchanged.
- The database baseline grows from one hash to a list of about 400 tables. Two sessions that change different tables no longer collide on the same line, apart from the version number.
- The extension check can miss a Host change that breaks the extension without touching a route, command or ability it uses. The extension's own browser tests run against a fixed stand-in for the Host, so they would not notice either.
- The Host and brain carry two digests. A reader has to know which one answers which question.
- Separate SDK releases cannot be proven until the first Host is on npm.
- After the first stable release decision 3 changes sides, and replacing a protocol outright is no longer allowed. That release needs an entry in this ADR with the recorded baseline.
