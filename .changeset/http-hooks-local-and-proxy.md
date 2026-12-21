---
"cognia-next": patch
---

HTTP hooks can reach a hook server on this machine (`localhost` or a loopback address, over http or https) and always dial it directly; public hooks still need HTTPS, now go through the configured proxy, and hook URLs that can never run are reported when settings load. A user `allowedHttpHookUrls` entry inside a managed wildcard now narrows it instead of being dropped.
