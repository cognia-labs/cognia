# Cognia Plugin Template Library

A reusable runtime library plugin for Cognia (ADR-0226).

It publishes:

- **Schema-checked RPC** (`library.rpc.formatText`) over `ctx.events.ipc.expose`
- **Direct JS module** (`library.modules.utils` → `dist/utils.cjs`) via `ctx.libraries.importModule`
- **Runtime service interface** (`providesServices`) so consumers can also call it through `ctx.services.call(...)` without hardcoding a plugin ID.

## Development

```bash
pnpm install
pnpm test
cognia plugin doctor
cognia plugin lint
cognia plugin build
```
