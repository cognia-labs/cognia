---
"cognia-next": patch
---

Hardened standalone Host service lifecycle and readiness reporting: Linux and macOS uninstall now refuse to remove a service definition when the service manager cannot confirm the service is stopped, failed service reinstalls roll back `install/current` and restore the previous service definition and running process, and safe-boot mode with held replays is surfaced in `cognia-server service status` and the Devices Host installer instead of flattening to plain "ready".
