---
"cognia-next": minor
---

The built-in agent, the CLI and the desktop runner now run hooks the same way. All matching hooks run in parallel, and none stops the others; the first block in config order wins. A hook blocks only when it exits with code 2 or answers deny. Before this, the CLI also blocked on any other non-zero exit. Other failures (a timeout, a hook that can't start, another exit code, an HTTP error, an unreachable endpoint) are reported as warnings that say what went wrong, using the same wording on every runner. The CLI now runs `http` hooks too, with the same privacy redaction as the agent, and passes on the context and warnings its hooks return.
