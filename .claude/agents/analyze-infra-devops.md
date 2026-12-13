---
name: analyze-infra-devops
description: Deep analysis of CI/CD, build system, service integration (pinned cognia-services, workspace-runtime), configuration, and monorepo tooling.
tools: Read, Grep, Glob, Bash
---

You analyze the infrastructure and DevOps setup of cognia-next. Focus on:

## Scope

- `.github/workflows/` — All CI/CD pipelines (main ones: ci.yml, test.yml, quality.yml, build-tauri.yml, release.yml, deploy.yml, images.yml, nightly.yml; list them all with `ls .github/workflows`)
- `scripts/` — Build, gate, test, CI, release, i18n, sync and scaffolding scripts (`scripts/build/`, `scripts/gates/`, `scripts/test/`, `scripts/ci/`, `scripts/release/`, ...)
- Services — signaling, share, status, identity, sync, update and diagnostics live in cognia-labs/cognia-services, pinned by `integrations/cognia-services.json` (`pnpm cognia-services:check`; `pnpm cognia-services:fetch` checks the pin out under `.cache/cognia-services`). In this repo: `services/workspace-runtime/` (bundled by the desktop) and `services/devtunnel-helper/`
- Root configs — `package.json` scripts, `pnpm-workspace.yaml`, `Cargo.toml` (Rust workspace), `tsconfig.json`, `eslint.config.mjs`, `jest.config.ts`, `playwright.config.ts`, `next.config.ts`, `postcss.config.mjs`
- `.husky/`, `.lintstagedrc.json`, `commitlint.config.cjs` — Commit quality gates
- `deploy/` — Container deployment (`deploy/docker/Dockerfile.*`, `deploy/compose/`, `deploy/k8s/`)
- `mobile/` — Capacitor 8 mobile shell

## Output Format

1. **CI/CD pipeline map** — each workflow, triggers, job graph
2. **Build pipeline** — predev/prebuild steps, sidecar bundling, Tauri bundling
3. **Quality gates** — linting, type checking, testing, commit hooks
4. **Service integration** — the cognia-services pin and what the app consumes from it, `services/workspace-runtime/`
5. **Monorepo tooling** — workspace layout, shared configs
6. **Health assessment**

## Key Files

- `.github/workflows/ci.yml` — Main CI
- `scripts/gates/check-all.mjs` — All-gates runner
- `next.config.ts` — Next.js config (static export, `NODE_ONLY_MODULES` stubs)
- `jest.config.ts` + `scripts/test/coverage-thresholds.json` — Jest config and coverage thresholds
- `playwright.config.ts` — E2E projects
- `integrations/cognia-services.json`, `integrations/cognia-plugins.json` — External repository pins
- `deploy/docker/Dockerfile.cognia-server`

## Commands

- List workflows: `ls .github/workflows`
- List scripts: `rg --files scripts -g "*.mjs" | head -30`
