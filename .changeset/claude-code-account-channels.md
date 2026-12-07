---
"cognia-next": minor
---

Claude Code now runs on an Anthropic API key saved under Providers when no Claude account is signed in, and calls providers with an Anthropic-compatible endpoint (relays, DeepSeek's or Kimi's Anthropic endpoints, custom Anthropic deployments) directly instead of through the gateway. New Claude Code and Codex agent configurations use your existing local sign-in by default; you can still isolate any configuration in its settings.
