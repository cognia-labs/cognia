---
"cognia-next": patch
---

Traces respect content consent everywhere. With content capture off, streamed replies, tool input and error details no longer reach the local trace store, exports or the CLI trace stream, and Agent Trace spans are no longer copied into ordinary logs or a remote log endpoint. Changing a Langfuse or remote-log destination, or turning one off, discards what was queued for the old one instead of sending it on. An endpoint that answers with a web page counts as failing, logs the egress policy keeps on the device are shown as withheld, and a repeated log id no longer stalls the local log store. The observability dashboard counts only agent turns, attributes cost over whole traces and opens exactly the failed turns; online evaluation waits until a trace is stored and finished; and trace retention has a single setting under Settings → Data (30 days by default).
