---
"cognia-next": minor
---

You can now see why a hook did or did not run. Every configured hook entry has a stable id, and each time an event fires, every entry reports whether it matched, was skipped (and why), or ran, with what it decided and whether that decision took effect on the agent it ran for. These records appear under Logs → Traces for the built-in agent, external agents and the CLI alike. Settings → Hooks shows, for each event, what a hook can change on each agent, and the CLI's `/hooks` panel now lists exactly the hooks the CLI runs (managed, project, local and plugin hooks included) with the same ids. Fleet installs Codex hooks for every event the local Codex supports, including the ones its newer schema names in camelCase, and shows OpenCode controls only for servers that are still connected.
