---
"cognia-next": minor
---

Workspace trust now lives in one Host trust file that the desktop, the CLI and every agent run read, so Restricted Mode also applies on headless Hosts and in the CLI. Revoking a folder takes effect at the next tool call, even mid-turn. The Settings → Workspace Trust switch now turns enforcement on or off for the whole Host, and "Ask when switching workspaces" now actually asks. Workspace config and environment approvals are kept apart from trust, so trusting a folder again keeps them. A paired owner device can read and grant the Host's trust. A browser with no Host, or a device without owner access, treats every folder as restricted. After updating, you trust your folders again once.
