---
"cognia-next": patch
---

Host Installer: inspecting a machine now reads the installed Host service, so a custom data dir, port, public URL or account is kept by a repair, and a broken install (missing binary or version) is offered a repair instead of a fresh install. A repair reinstalls exactly the installed version and says so, refusing when that version is no longer published. Readiness counts only the Host this data dir runs, at the version just installed. Pairing without the relay now needs a LAN or Dev Tunnels address that keeps working after the installer closes (the temporary SSH-tunnel option is gone), and a connection that dropped while reading the machine offers to reconnect instead of a retry that did nothing.
