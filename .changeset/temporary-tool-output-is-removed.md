---
"cognia-next": patch
---

Long command output that Cognia saves in temporary files is now removed soon after its conversation ends, stays readable for as long as the conversation goes on, and folders left behind by a crash are cleaned up after a day. Stopping a turn or a hook while an MCP server is still connecting now ends that connection, and no further server process is started.
