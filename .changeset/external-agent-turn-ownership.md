---
"cognia-next": patch
---

External agents: Continue, Crush, Rovo Dev and Codebuff start again when no MCP server is configured, and OpenClaude accepts its instructions on every turn and follows changed ones in the same conversation. A turn that Pi or OpenCode reports as failed is shown as failed and keeps the text it had, OpenCode no longer repeats your question in its answer or lists one tool call twice, and stopping a turn no longer interrupts the next one or lets the stopped one start after all. Instructions are sent once per conversation instead of up to four times per turn, and Rovo Dev no longer fails when several large updates arrive together. Aider and DeepSeek Harness no longer receive the same instructions twice. An OpenCode turn that fails before it starts is shown as failed within seconds instead of at the timeout, and a turn that Aider, DeepSeek Harness or OpenCode may have run although it failed is no longer sent again on its own.
