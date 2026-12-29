---
"cognia-next": patch
---

The installed web app no longer opens on the "Outdated app version" page about once in a hundred loads. Chrome up to version 160 could drop a script the service worker had already served from its cache; the worker now reads cached scripts in a way that avoids this and stays just as fast.
