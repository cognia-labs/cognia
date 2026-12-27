---
"cognia-next": patch
---

A provider's key is only used at that provider's own address. Codex uses the address you set for its account, knowledge search sends embeddings with the provider's own address and headers, and an OpenCode or Anthropic account's key never goes to an address typed elsewhere. The CLI receives a key together with its address and headers, never sends your own key to an address that a project sets, and hides synced headers in `config get`. Moving a provider to another server drops its old keys, headers and sign-in. "Local" follows the address, so an Ollama entry that points at a remote server no longer counts as local, and image, edit and video requests that name no provider respect Local providers only and your excluded providers. Update the CLI together with the app: an older CLI cannot read keys synced by this version.
