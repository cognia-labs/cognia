---
"cognia-next": minor
---

An always-on Host no longer restarts a crashing Brain forever. After two failed starts in ten minutes it skips the plugin that was loading when the Brain died, or starts in safe boot without user plugins and with interrupted work paused. If safe boot fails too, it stops and says why. A Brain that stops answering heartbeats, or whose required runtimes do not come up within two minutes, is restarted. `cognia-server recovery` shows what the next start holds and can turn safe boot on or off, quarantine or release a plugin, resume paused work and restart the Brain, whether the server is running or not. `/readyz` reports safe boot as ready, with what it holds, and a `cognia_host_safe_boot` metric is available for alerts. The systemd and launchd service files now limit how fast the service restarts.
