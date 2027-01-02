# cognia-services repository ownership

The cloud and self-hosted services are maintained in [cognia-labs/cognia-services](https://github.com/cognia-labs/cognia-services): signaling, share, status, identity, sync, update, diagnostics and the Logto mail Worker. Install, develop, test, build images and deploy them from that checkout. The history of every moved path was preserved. `services/workspace-runtime/` and `services/devtunnel-helper/` stay in this repository because they run on the user's machines and ship with the app.

## Contracts the services repository owns

The services repository owns the wire contracts that both sides consume, and this repository installs them at one pinned revision:

| Contract                   | Services path                    | Consumed here as                                               |
| -------------------------- | -------------------------------- | -------------------------------------------------------------- |
| Signaling envelope crate   | `services/signaling-server/core` | Cargo `cognia-signaling-core` (`[workspace.dependencies]` git) |
| Account sync rules/vectors | `packages/sync-protocol`         | pnpm `@cognia/sync-protocol` (root and `cli/`)                 |
| Public status v1 contract  | `packages/status-contract`       | pnpm `@cognia/status-contract`, re-exported by `lib/status/`   |

Both TypeScript packages ship source. `tsconfig` paths, the Jest mapper and `transpilePackages` resolve them from `node_modules`. `lib/status/*.ts` and `lib/signaling/relay-health.ts` stay as one-line re-exports so existing imports keep working; the contract tests live with the contract.

Smaller contracts are kept as byte-identical copies beside the code that reads them: the grant wire vector (`crates/cognia-tenant-auth/fixtures/`), the diagnostic OpenAPI document and the share constants (`protocol/cognia-services/`). The JCS vectors are compared by content.

## The pin

`integrations/cognia-services.json` names the revision. The Cargo dependency, both `package.json` entries and both lockfiles must name the same one; `pnpm cognia-services:check` fails otherwise. `pnpm cognia-services:pin <commit>` moves all of them and lists the contract copies the new revision changed. The `cognia-services` lane in `test.yml` checks the pinned revision out under `.cache/cognia-services` and:

1. runs `scripts/gates/check-cognia-services.mjs --services-root .cache/cognia-services`, which also compares every copy above against that checkout, and fails when the account sync client (`lib/account-sync/sync-api.ts`) calls a route the pinned sync Worker does not serve;
2. runs the signaling room-id vector of the pinned crate;
3. runs the suites that read service sources with `COGNIA_SERVICES_ROOT` set: tenant RLS against the diagnostic server migrations, diagnostic audit actions, and the status-site headers against the status Worker. Without the variable those suites skip, so a plain local run stays green.

The compose and server benchmark lanes build the signaling and share images from the same checkout. Compose defaults pull `ghcr.io/cognia-labs/cognia-{signaling,share}`, which the services repository publishes; `scripts/gates/check-deploy-suite.mjs` holds that owner.

For local runs, fetch the pinned revision and point the suites at it:

```sh
pnpm cognia-services:fetch
COGNIA_SERVICES_ROOT=$PWD/.cache/cognia-services pnpm test -- lib/diagnostic-service/types.test.ts
node scripts/gates/check-cognia-services.mjs --services-root .cache/cognia-services
```

## Changing a contract

Land the change in cognia-services first, with its own tests. Then bump the pin here in one change: update `integrations/cognia-services.json`, the `rev` in `Cargo.toml`, the three package URLs, run `cargo update -p cognia-signaling-core` and `pnpm install`, refresh any copied file, and run the check with `--services-root`. A pin left behind in a lockfile installs the old contract silently, which is why the check reads both lockfiles.

A breaking contract change needs the services and the app out together, because the hosted services serve one form only. The revision pinned on 2026-12-22 is one: the relay admits rooms by a new id, and the sync Worker has no `/v1` routes. Release it in this order:

1. deploy the signaling, status and sync Workers from the pinned revision (the share Worker is compatible and can go first);
2. publish the app builds;
3. tell users to pair their devices again and to set account sync up again. Until step 1 is done, a new build reaches paired devices on the local network only; after it, older builds do.

The revision pinned on 2026-12-27 adds the snapshot routes of ADR-0215 phase 3b and changes no contract. It is the oldest sync Worker that keeps an account's log from growing without end. The client also works against the one before: a sync Worker that answers `not_found` for `GET /snapshots` has never dropped an op, so a new device replays its whole log. Deploying the snapshot routes needs the Worker's R2 bucket first (`docs/runbooks/sync-worker.md` in cognia-services).

The revision pinned on 2027-01-02 changes how a public share is made and read. The app reserves a private draft, uploads, then publishes, and refuses to publish or extend a link on a share service without `/v1/share-capabilities`. Links made before still open, and can be checked and revoked. Release it in this order:

1. back up the share database and its whole blob directory: the native store's upgrade is one-way;
2. deploy the share server or the share Worker from the pinned revision, with a persistent `SHARE_TICKET_KEY`, together with the reader built for the same address;
3. publish the app builds.

A self-hosted suite pulls `cognia-share:latest`, which moves only when cognia-services is tagged `v*`. Until then, set `SHARE_IMAGE` to the `sha-` image of the pinned revision.

The revision pinned after it, `c908b8c`, adds fields to the relay's refusals: `scope`, `lane`, `retryAfterMs` and `frameId`. The app reads them when they are there and still works with a relay that does not send them, so neither side has to go first. The compose and Kubernetes files set `SIGNALING_TRUST_PROXY_HEADERS=xff`, which an older relay image ignores: it then counts every client behind the proxy as one address. `cognia-signaling:latest` also moves only with a `v*` tag, so until then set `SIGNALING_IMAGE` (or the Kubernetes image) to the `sha-` image of this revision. The relay no longer reads `SIGNALING_MAX_PEERS_PER_ROOM` and `SIGNALING_MAX_DESKTOPS`, and it must run as one process: on Fly.io that is one Machine.

## The status page

This repository builds the public status page and cognia-services serves it (ADR-0211). When the page changes, run the `Status site` workflow by hand. It builds the page, adds the archive to the `status-site` branch in a folder named by its SHA-256, and prints a pin. Commit that pin in cognia-services as `integrations/status-site.json` and deploy from there. To go back, commit the previous pin: a published archive is never replaced.

The first archive is not published yet. Until cognia-services pins one, its deploy builds the page from the app commit in its `integrations/cognia-next.json`; bump that pin when the page changes.

## Documentation

Service documentation lives with the services. cognia-services keeps a README per service and package, [contracts](https://github.com/cognia-labs/cognia-services/blob/main/docs/contracts.md) and [releasing](https://github.com/cognia-labs/cognia-services/blob/main/docs/releasing.md) guides, and its own `CONTRIBUTING.md`, `SECURITY.md` and `AGENTS.md`. These moved there from this repository and are maintained there:

- the account sync protocol specification (`docs/protocols/account-sync-protocol{,.zh}.md`); the docs site keeps a short page that links to it;
- the sync and identity Worker runbooks (`docs/runbooks/`);
- the public status implementation plan (`docs/plans/2026-10-02-signaling-public-status-implementation.md`).

The decision records stay here. cognia-services keeps English and Chinese copies of the ones its services follow (ADR-0021, 0037, 0102, 0135, 0149, 0170, 0211, 0215, 0224) under `docs/adr/`; amend a record here first, then refresh its copy there.

## Deployments and secrets

Service deployments (Workers, Fly.io) and image publishing run in cognia-services, gated by its own `DEPLOY_ENABLED` variable and the `staging` / `production` environments described in its README. `deploy.yml` here deploys only the docs and marketing sites.
