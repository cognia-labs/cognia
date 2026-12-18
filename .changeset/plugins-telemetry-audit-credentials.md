---
"cognia-next": minor
---

Plugins: calls to each plugin's tools, commands and APIs are recorded as hourly rollups (kept 30 days) and every permission decision is kept in a persistent audit log (90 days, exportable as CSV or JSON), replacing the per-device analytics store nothing read. The Strict security posture now asks before each use of a permission a plugin declared instead of letting it run silently, unless you allowed it. On the desktop, settings marked secret move to the OS keychain and only a placeholder is saved; a setting can point at an environment variable with `$ENV:NAME`, plugins can declare a connection test that runs on unsaved values, agent tools can be switched off one by one, and a plugin's allowed domains can be extended or narrowed.
