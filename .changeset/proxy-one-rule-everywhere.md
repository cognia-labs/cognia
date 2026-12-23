---
"cognia-next": patch
---

The network proxy now follows one bypass rule everywhere: a bare domain matches only itself and `.example.com` also covers its subdomains, in the desktop app, the agent engine, site cloning and the headless CLI. Background jobs and plugin processes show whether they still run on an earlier proxy setting. Downloads that are limited to public addresses work behind a proxy, cancelling a request stops it even when the cancel arrives first, a server's Retry-After is respected, and large uploads no longer freeze the window.
