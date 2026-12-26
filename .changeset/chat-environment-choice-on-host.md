---
"cognia-next": patch
---

On an always-on Host, a chat now runs the way its own environment says, also when that is not the project's default environment.

- A phone, a web page or a connected desktop sends the Host every environment of a project that has a runtime setting. Before, it sent only the default one, and a chat with another environment could run as host processes when you had chosen a container, or the other way round.
- If the environment a chat names was deleted or switched off, the chat's commands run in a container. Before, another environment's setting was used.
- You can start a chat with any environment of the project. Before, the Host refused to create a chat with an environment it had not been sent.
- When one device sets up the project's environment, your other paired devices can still send messages in that project. Before, they could answer that the environment is unavailable.
- After a restart, the Host uses the project's default environment again right away.
- On a device connected to a Host, the environment you pick for a new chat applies to that chat only. To change the project's default, use the project's environment settings.
- The Host now answers an invalid environment setting with a clear error instead of an internal one.
- The button in the run panel that opens the trace shows its text again instead of an internal key.
