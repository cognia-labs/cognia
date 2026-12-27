---
"cognia-next": patch
---

Network settings and connections hold up in more situations.

- **Proxy settings:** a change is saved and applied as one step, so quick edits, a failed save or a failed keychain write no longer leave the app and the page disagreeing. Bypass lists accept `*.example.com` and `host:port`, and an import says which entries it could not use.
- **Model gateway:** a changed bypass list applies to the next request, and connections are reused between requests. A remote task that cannot connect says that it does not use this device's proxy.
- **Agent engine:** a restart waits until the old process has gone and tells you when it could not. A provider switch still updates the coding agents' files when that happens, and shows that Cognia itself did not switch.
- **Headless Host, CLI, HTTP hooks and site cloning:** `ALL_PROXY`, SOCKS5 and upper-case or lower-case names are read the same way everywhere. The CLI under Bun no longer sends local addresses through the proxy. `cognia-agent x` uses the chosen proxy for its own requests too, and prints it.
- **Streaming:** agent connections over A2A recover from an interrupted stream without asking the agent too often, the last event of a stream is no longer lost, and cancelling a WebSocket that is still connecting takes effect at once.
- **Diagnostics:** the connection test names the step that failed: the proxy, its sign-in, the address lookup, the target or the certificate. One silent server no longer costs every other server its open connections.
